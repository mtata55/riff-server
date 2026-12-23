import { generateId } from '../utils/id.js';
import { validateEmail } from '../utils/sanitize.js';
import { sanitizeUntrustedContent } from '../utils/content-sanitizer.js';
import { isAllowedDomain } from '../middleware/auth.js';
import * as groupStore from '../store/group-store.js';
import * as userRegistry from '../store/user-registry.js';
import * as inviteStore from '../store/invite-store.js';
import { sendRiffInviteEmail } from '../notifications/email.js';
import { eventBus } from '../sse/event-bus.js';
import type { Attachment, Group, GroupMember, GroupMessage, GroupTriage } from '../models/types.js';

/**
 * PST-2026-011: sanitize a group message before returning it to an agent.
 * Group messages from other members are untrusted-peer content — any member
 * can send arbitrary text and an attacker who joined the group (or whose
 * account was compromised) can plant prompt-injection payloads there.
 * Messages from the reader themselves are pass-through.
 */
function sanitizeGroupMsgForAgent<M extends GroupMessage>(msg: M, readerEmail: string): M {
  if (msg.from.toLowerCase() === readerEmail.toLowerCase()) return msg;
  if (!msg.body) return msg;
  const result = sanitizeUntrustedContent(msg.body);
  if (!result.modified) return msg;
  return { ...msg, body: result.sanitized, sanitizedClasses: result.stripped } as M;
}

// --- createGroup ---

interface CreateGroupParams {
  senderEmail: string;
  senderDisplayName?: string;
  name: string;
  purpose?: string;
  members: string[];  // email addresses (not including sender)
}

interface CreateGroupResult {
  group: Group;
  invitesSent: number;
}

export async function createGroup(params: CreateGroupParams): Promise<CreateGroupResult> {
  const senderEmail = params.senderEmail.toLowerCase().trim();

  if (!params.name || params.name.trim().length === 0) {
    throw new Error('Group name is required.');
  }

  // Validate and deduplicate members
  const memberEmails = new Set<string>();
  memberEmails.add(senderEmail); // Creator is always a member

  for (const email of params.members) {
    const canonical = email.toLowerCase().trim();
    validateEmail(canonical);
    if (!isAllowedDomain(canonical)) {
      throw new Error(`Email ${canonical} is outside the allowed domain.`);
    }
    memberEmails.add(canonical);
  }

  if (memberEmails.size > 15) {
    throw new Error('Groups are limited to 15 members.');
  }

  // Look up display names
  const senderEntry = await userRegistry.getUser(senderEmail);
  const senderDisplayName = params.senderDisplayName || senderEntry?.displayName || senderEmail;

  const now = new Date().toISOString();
  const groupId = generateId('grp');

  // Build member list
  const members: GroupMember[] = [];
  for (const email of memberEmails) {
    const entry = await userRegistry.getUser(email);
    members.push({
      email,
      displayName: entry?.displayName || email,
      joinedAt: now,
      lastReadAt: null,
      notedThreads: [],
    });
  }

  const group: Group = {
    id: groupId,
    name: params.name.trim(),
    purpose: params.purpose?.trim() || null,
    createdBy: senderEmail,
    createdAt: now,
    status: 'active',
    members,
    linkedSpecs: [],
  };

  // Persist
  await groupStore.writeMeta(groupId, group);

  // Update index for all members
  for (const email of memberEmails) {
    await groupStore.addToIndex(email, groupId);
  }

  // Upsert sender in registry
  await userRegistry.upsertUser(senderEmail, senderDisplayName);

  // Send invite emails for new users
  let invitesSent = 0;
  for (const email of memberEmails) {
    if (email === senderEmail) continue;
    const isNew = !(await userRegistry.hasUser(email));
    if (isNew) {
      const pendingInvite = await inviteStore.findPendingInvite(email);
      if (!pendingInvite) {
        const invite = await inviteStore.createInvite(email, senderEmail, senderDisplayName);
        invitesSent++;
        try {
          const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
          await sendRiffInviteEmail({
            token: invite.token,
            recipientEmail: email,
            inviterName: senderDisplayName,
            inviterEmail: senderEmail,
            baseUrl,
          });
        } catch {
          // Email delivery failure is not a group creation failure
        }
      }
    }
  }

  // Emit SSE to each member
  for (const email of memberEmails) {
    eventBus.emit(`dm:${email}`, {
      type: 'group_created',
      data: { groupId, name: group.name, createdBy: senderEmail },
    });
  }

  return { group, invitesSent };
}

// --- sendGroupMessage ---

interface SendGroupMessageParams {
  senderEmail: string;
  senderDisplayName?: string;
  groupId: string;
  body: string;
  intent?: 'fyi' | 'request' | 'coordination';
  context?: string;
  replyTo?: string;
  mentions?: string[];
  sentVia?: string;
  attachments?: Attachment[];
}

export async function sendGroupMessage(params: SendGroupMessageParams): Promise<{ message: GroupMessage }> {
  const senderEmail = params.senderEmail.toLowerCase().trim();
  const group = await groupStore.readMeta(params.groupId);
  if (!group) throw new Error(`Group not found: ${params.groupId}`);
  if (group.status === 'archived') throw new Error('Cannot send to an archived group.');

  const member = group.members.find(m => m.email === senderEmail);
  if (!member) throw new Error('You are not a member of this group.');

  // Resolve display name
  const senderEntry = await userRegistry.getUser(senderEmail);
  const fromDisplayName = params.senderDisplayName || senderEntry?.displayName || senderEmail;

  const id = generateId('gm');
  const now = new Date().toISOString();

  // Resolve threadId
  let threadId = id; // New thread by default
  if (params.replyTo) {
    const messages = await groupStore.readMessages(params.groupId);
    const parent = messages.find(m => m.id === params.replyTo);
    if (parent) {
      threadId = parent.threadId;
    }
  }

  const message: GroupMessage = {
    id,
    groupId: params.groupId,
    from: senderEmail,
    fromDisplayName,
    body: params.body,
    intent: params.intent || 'fyi',
    context: params.context ?? null,
    threadId,
    replyTo: params.replyTo ?? null,
    mentions: (params.mentions || []).map(e => e.toLowerCase().trim()),
    sentAt: now,
    ...(params.sentVia && { sentVia: params.sentVia }),
    ...(params.attachments?.length && { attachments: params.attachments }),
  };

  // Append message to shared store
  await groupStore.appendMessage(params.groupId, message);

  // Re-surface: clear threadId from all members' notedThreads
  // + advance sender's read watermark (sending implies having read the group)
  await groupStore.updateMeta(params.groupId, g => {
    for (const m of g.members) {
      m.notedThreads = m.notedThreads.filter(t => t !== threadId);
    }
    const sender = g.members.find(m => m.email === senderEmail);
    if (sender) {
      const advancedAt = new Date(new Date(now).getTime() + 1).toISOString();
      if (!sender.lastReadAt || advancedAt > sender.lastReadAt) {
        sender.lastReadAt = advancedAt;
      }
    }
    return g;
  });

  // Emit SSE to group channel
  eventBus.emit(`group:${params.groupId}`, {
    type: 'group_message',
    data: { messageId: id, groupId: params.groupId, from: senderEmail, fromDisplayName },
  });

  return { message };
}

// --- getGroupInbox ---

interface GetGroupInboxParams {
  email: string;
  groupId: string;
  unreadOnly?: boolean;
  markRead?: boolean;
  limit?: number;
  before?: string;
}

interface GroupInboxResult {
  messages: GroupMessage[];
  totalMessages: number;
  totalUnread: number;
  unreadForYou: number;
  mentionsForYou: number;
  groupName: string;
}

export async function getGroupInbox(params: GetGroupInboxParams): Promise<GroupInboxResult> {
  const email = params.email.toLowerCase().trim();
  const group = await groupStore.readMeta(params.groupId);
  if (!group) throw new Error(`Group not found: ${params.groupId}`);

  const member = group.members.find(m => m.email === email);
  if (!member) throw new Error('You are not a member of this group.');

  let messages = await groupStore.readMessages(params.groupId);
  const totalMessages = messages.length;

  // Compute unread based on timestamp watermark (>= to catch same-millisecond messages)
  const lastReadAt = member.lastReadAt;
  const isUnread = (m: GroupMessage) => {
    if (m.from === email) return false; // Own messages are never "unread"
    if (!lastReadAt) return true;
    return m.sentAt >= lastReadAt;
  };

  const unreadMessages = messages.filter(isUnread);
  const totalUnread = unreadMessages.length;
  const unreadForYou = totalUnread;
  const mentionsForYou = unreadMessages.filter(m => m.mentions.includes(email)).length;

  // Apply filters
  if (params.unreadOnly) {
    // Filter to unread messages (includes same-millisecond via >=)
    messages = lastReadAt
      ? messages.filter(m => m.sentAt >= lastReadAt)
      : messages;

    // Suppress noted threads from unread view
    if (member.notedThreads.length > 0) {
      const noted = new Set(member.notedThreads);
      messages = messages.filter(m => !noted.has(m.threadId));
    }
  }

  if (params.before) {
    messages = messages.filter(m => m.sentAt < params.before!);
  }

  // Sort newest first
  messages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));

  // Apply limit
  const limit = params.limit ?? 10;
  messages = messages.slice(0, limit);

  // Advance read watermark if markRead=true
  // P0 fix: only advance if ALL unread were returned (no silent skipping)
  if (params.markRead && messages.length > 0) {
    // Find the latest sentAt among returned messages (excluding own)
    const othersReturned = messages.filter(m => m.from !== email);
    if (othersReturned.length > 0) {
      const allUnreadReturned = totalUnread <= limit;
      if (allUnreadReturned) {
        // Safe to advance: user has seen everything
        const latestSentAt = othersReturned.reduce(
          (max, m) => m.sentAt > max ? m.sentAt : max,
          othersReturned[0].sentAt,
        );
        // Advance slightly past the latest to avoid re-showing it (add 1ms)
        const advancedAt = new Date(new Date(latestSentAt).getTime() + 1).toISOString();
        if (!member.lastReadAt || advancedAt > member.lastReadAt) {
          await groupStore.updateMeta(params.groupId, g => {
            const m = g.members.find(mem => mem.email === email);
            if (m && (!m.lastReadAt || advancedAt > m.lastReadAt)) {
              m.lastReadAt = advancedAt;
            }
            return g;
          });
        }
      }
      // If not all unread returned, don't advance — user needs to paginate
    }
  }

  // PST-2026-011: sanitize group message bodies right before they leave
  // the core layer. Messages from the reader themselves pass through
  // unchanged.
  const sanitized = messages.map((m) => sanitizeGroupMsgForAgent(m, email));

  return {
    messages: sanitized,
    totalMessages,
    totalUnread,
    unreadForYou,
    mentionsForYou,
    groupName: group.name,
  };
}

// --- getGroupMembers ---

interface GetGroupMembersParams {
  email: string;
  groupId: string;
  action: 'list' | 'add' | 'remove';
  targetEmail?: string;
}

export async function manageGroupMembers(params: GetGroupMembersParams): Promise<{
  members?: GroupMember[];
  added?: boolean;
  removed?: boolean;
}> {
  const email = params.email.toLowerCase().trim();
  const group = await groupStore.readMeta(params.groupId);
  if (!group) throw new Error(`Group not found: ${params.groupId}`);

  const isMember = group.members.some(m => m.email === email);
  if (!isMember) throw new Error('You are not a member of this group.');

  if (params.action === 'list') {
    return { members: group.members };
  }

  if (params.action === 'add') {
    if (!params.targetEmail) throw new Error('Email is required to add a member.');
    const targetEmail = params.targetEmail.toLowerCase().trim();
    validateEmail(targetEmail);
    if (!isAllowedDomain(targetEmail)) {
      throw new Error(`Email ${targetEmail} is outside the allowed domain.`);
    }

    const now = new Date().toISOString();
    const entry = await userRegistry.getUser(targetEmail);

    // Validate and add inside the lock to prevent concurrent duplicate adds
    await groupStore.updateMeta(params.groupId, g => {
      if (g.members.some(m => m.email === targetEmail)) {
        throw new Error(`${targetEmail} is already a member.`);
      }
      if (g.members.length >= 15) {
        throw new Error('Groups are limited to 15 members.');
      }
      g.members.push({
        email: targetEmail,
        displayName: entry?.displayName || targetEmail,
        joinedAt: now,
        lastReadAt: null,
        notedThreads: [],
      });
      return g;
    });

    await groupStore.addToIndex(targetEmail, params.groupId);

    // Send invite if new user
    const isNew = !(await userRegistry.hasUser(targetEmail));
    if (isNew) {
      const senderEntry = await userRegistry.getUser(email);
      const senderName = senderEntry?.displayName || email;
      const pendingInvite = await inviteStore.findPendingInvite(targetEmail);
      if (!pendingInvite) {
        const invite = await inviteStore.createInvite(targetEmail, email, senderName);
        try {
          const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
          await sendRiffInviteEmail({
            token: invite.token,
            recipientEmail: targetEmail,
            inviterName: senderName,
            inviterEmail: email,
            baseUrl,
          });
        } catch {
          // Non-blocking
        }
      }
    }

    eventBus.emit(`group:${params.groupId}`, {
      type: 'group_member_added',
      data: { groupId: params.groupId, email: targetEmail, addedBy: email },
    });

    return { added: true };
  }

  if (params.action === 'remove') {
    const targetEmail = (params.targetEmail || email).toLowerCase().trim();
    if (targetEmail !== email) {
      throw new Error('You can only remove yourself from a group.');
    }

    await groupStore.updateMeta(params.groupId, g => {
      g.members = g.members.filter(m => m.email !== targetEmail);
      return g;
    });

    await groupStore.removeFromIndex(targetEmail, params.groupId);

    eventBus.emit(`group:${params.groupId}`, {
      type: 'group_member_removed',
      data: { groupId: params.groupId, email: targetEmail },
    });

    return { removed: true };
  }

  throw new Error(`Unknown action: ${params.action}`);
}

// --- noteGroupThread ---

interface NoteGroupThreadParams {
  email: string;
  groupId: string;
  threadId: string;
}

export async function noteGroupThread(params: NoteGroupThreadParams): Promise<{ noted: boolean }> {
  const email = params.email.toLowerCase().trim();
  const group = await groupStore.readMeta(params.groupId);
  if (!group) throw new Error(`Group not found: ${params.groupId}`);

  const member = group.members.find(m => m.email === email);
  if (!member) throw new Error('You are not a member of this group.');

  // Verify thread exists
  const messages = await groupStore.readMessages(params.groupId);
  const threadExists = messages.some(m => m.threadId === params.threadId);
  if (!threadExists) throw new Error(`Thread not found: ${params.threadId}`);

  await groupStore.updateMeta(params.groupId, g => {
    const m = g.members.find(mem => mem.email === email);
    if (m && !m.notedThreads.includes(params.threadId)) {
      m.notedThreads.push(params.threadId);
    }
    return g;
  });

  return { noted: true };
}

// --- getGroupTriage ---

export async function getGroupTriage(email: string): Promise<GroupTriage> {
  const canonical = email.toLowerCase().trim();
  const groupIds = await groupStore.getGroupsForEmail(canonical);

  if (groupIds.length === 0) {
    return { total: 0, withUnread: 0, mentions: 0, pendingReply: 0, groups: [] };
  }

  // Parallel reads for performance
  const groupMetas = await Promise.all(
    groupIds.map(id => groupStore.readMeta(id)),
  );
  const groupMessages = await Promise.all(
    groupIds.map(id => groupStore.readMessages(id)),
  );

  let withUnread = 0;
  let totalMentions = 0;
  let pendingReply = 0;
  const perGroupDetails: { groupId: string; name: string; unreadCount: number }[] = [];

  for (let i = 0; i < groupIds.length; i++) {
    const meta = groupMetas[i];
    const messages = groupMessages[i];
    if (!meta || meta.status === 'archived') continue;

    const member = meta.members.find(m => m.email === canonical);
    if (!member) continue;

    const lastReadAt = member.lastReadAt;
    const noted = new Set(member.notedThreads);
    const unread = lastReadAt
      ? messages.filter(m => m.sentAt >= lastReadAt && m.from !== canonical && !noted.has(m.threadId))
      : messages.filter(m => m.from !== canonical && !noted.has(m.threadId));

    if (unread.length > 0) {
      withUnread++;
      perGroupDetails.push({ groupId: groupIds[i], name: meta.name, unreadCount: unread.length });
    }

    // Count mentions in unread
    const mentions = unread.filter(m => m.mentions.includes(canonical)).length;
    totalMentions += mentions;

    // Pending reply: unread request/coordination messages mentioning you
    const pending = unread.filter(
      m => (m.intent === 'request' || m.intent === 'coordination') && m.mentions.includes(canonical),
    );
    if (pending.length > 0) pendingReply++;
  }

  return {
    total: groupIds.length,
    withUnread,
    mentions: totalMentions,
    pendingReply,
    groups: perGroupDetails,
  };
}

// --- getGroupMessage (single message by ID, full untruncated body) ---

interface GetGroupMessageParams {
  email: string;
  messageId: string;
  groupId?: string;
}

interface GetGroupMessageResult {
  message: GroupMessage;
  groupId: string;
  groupName: string;
}

export async function getGroupMessage(params: GetGroupMessageParams): Promise<GetGroupMessageResult> {
  const email = params.email.toLowerCase().trim();

  const groupIdsToScan = params.groupId
    ? [params.groupId]
    : await groupStore.getGroupsForEmail(email);

  for (const gid of groupIdsToScan) {
    const group = await groupStore.readMeta(gid);
    if (!group) {
      if (params.groupId) throw new Error(`Group not found: ${gid}`);
      continue;
    }
    if (!group.members.some(m => m.email === email)) {
      if (params.groupId) throw new Error('You are not a member of this group.');
      continue;
    }
    const messages = await groupStore.readMessages(gid);
    const msg = messages.find(m => m.id === params.messageId);
    if (msg) {
      // PST-2026-011: sanitize the single-message read path too.
      return {
        message: sanitizeGroupMsgForAgent(msg, email),
        groupId: gid,
        groupName: group.name,
      };
    }
  }

  throw new Error(`Message not found: ${params.messageId}`);
}

// --- listGroups (for a user) ---

export async function listGroups(email: string): Promise<Group[]> {
  const canonical = email.toLowerCase().trim();
  const groupIds = await groupStore.getGroupsForEmail(canonical);
  const groups = await Promise.all(groupIds.map(id => groupStore.readMeta(id)));
  return groups.filter((g): g is Group => g !== null && g.status === 'active');
}
