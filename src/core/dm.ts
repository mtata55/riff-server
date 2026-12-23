import { generateId } from '../utils/id.js';
import { validateEmail } from '../utils/sanitize.js';
import { sanitizeUntrustedContent } from '../utils/content-sanitizer.js';
import { isAllowedDomain } from '../middleware/auth.js';
import * as dmStore from '../store/dm-store.js';
import * as userRegistry from '../store/user-registry.js';
import * as inviteStore from '../store/invite-store.js';
import { sendRiffInviteEmail } from '../notifications/email.js';
import { eventBus } from '../sse/event-bus.js';
import type { Attachment, DirectMessage, InboxTriage, GroupTriage, OnboardingContext } from '../models/types.js';
import { getGroupTriage } from './groups.js';

/**
 * PST-2026-011: sanitize a DM before exposing it to an agent context.
 * Inbound messages (`!isSender`) are from potentially-untrusted senders
 * and get the full prompt-injection filter on body text. Messages the
 * current user sent themselves (`isSender`) are pass-through — they
 * can't inject into their own agent.
 *
 * We deliberately clone the object rather than mutating in place so the
 * storage layer never sees the sanitized shape.
 */
function sanitizeDmForAgent<M extends DirectMessage>(msg: M): M {
  if (msg.isSender) return msg;
  if (!msg.body) return msg;
  const result = sanitizeUntrustedContent(msg.body);
  if (!result.modified) return msg;
  return { ...msg, body: result.sanitized, sanitizedClasses: result.stripped } as M;
}

// --- sendDm ---

interface SendDmParams {
  senderEmail: string;
  senderDisplayName?: string;
  to: string;
  body: string;
  intent: 'fyi' | 'request' | 'coordination' | 'personal';
  context?: string;
  specId?: string;
  threadId?: string;
  replyTo?: string;
  sentVia?: string;
  attachments?: Attachment[];
  onboardingContext?: OnboardingContext | null;
}

interface SendDmResult {
  message: DirectMessage;
  recipientIsNew: boolean;
  inviteSent: boolean;
  inviteEmailSent: boolean;
  senderGuidance?: string;
}

export async function sendDm(params: SendDmParams): Promise<SendDmResult> {
  const to = params.to.toLowerCase().trim();

  // Route messages to riff@system through the autoresponder
  if (to === 'riff@system') {
    const { handleSystemReply } = await import('./system-responder.js');
    const result = await handleSystemReply(params.senderEmail, params.body, params.threadId);
    return { message: result.userMessage, recipientIsNew: false, inviteSent: false, inviteEmailSent: false };
  }

  validateEmail(params.to);
  const senderEmail = params.senderEmail.toLowerCase().trim();

  if (senderEmail === to) {
    throw new Error('Cannot send a riff to yourself.');
  }

  // Enforce domain restriction if SPEC_COLLAB_ALLOWED_DOMAIN is configured
  if (!isAllowedDomain(to)) {
    throw new Error('Recipient email is outside the allowed domain.');
  }

  // Look up display names from registry (best-effort)
  const [senderEntry, recipientEntry] = await Promise.all([
    userRegistry.getUser(senderEmail),
    userRegistry.getUser(to),
  ]);

  const fromDisplayName = params.senderDisplayName || senderEntry?.displayName || senderEmail;
  const toDisplayName = recipientEntry?.displayName || to;

  const id = generateId('dm');
  const now = new Date().toISOString();

  const recipientCopy: DirectMessage = {
    id,
    threadId: params.threadId ?? id,
    from: senderEmail,
    fromDisplayName,
    to,
    toDisplayName,
    body: params.body,
    intent: params.intent,
    context: params.context ?? null,
    specId: params.specId ?? null,
    replyTo: params.replyTo ?? null,
    isSender: false,
    sentAt: now,
    readAt: null,
    ...(params.sentVia && { sentVia: params.sentVia }),
    ...(params.attachments?.length && { attachments: params.attachments }),
  };

  const senderCopy: DirectMessage = {
    ...recipientCopy,
    isSender: true,
    readAt: now, // Sender has implicitly read their own message
  };

  // Check if recipient is new BEFORE upserting (upsert would make hasUser always true)
  const recipientIsNew = !(await userRegistry.hasUser(to));

  // Write to both inboxes (each appendMessage locks independently)
  await dmStore.appendMessage(to, recipientCopy);
  await dmStore.appendMessage(senderEmail, senderCopy);

  // Upsert sender in registry (they're authenticated).
  // Only upsert recipient if they already exist (don't create registry entries for unauthenticated users).
  await userRegistry.upsertUser(senderEmail, fromDisplayName);
  if (!recipientIsNew) {
    await userRegistry.upsertUser(to, toDisplayName);
  }

  // New-user invite flow — must run BEFORE SSE emit so the notification listener
  // can see the pending invite and suppress the DM notification email
  let inviteSent = false;
  let inviteEmailSent = false;

  if (recipientIsNew) {
    const pendingInvite = await inviteStore.findPendingInvite(to);
    if (!pendingInvite) {
      const invite = await inviteStore.createInvite(to, senderEmail, fromDisplayName, params.onboardingContext);
      inviteSent = true;
      // Attempt to send invite email (non-blocking — failure doesn't affect DM)
      try {
        const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
        console.log(`[invite-email] Attempting invite email to ${to} (token: ${invite.token.slice(0, 12)}..., baseUrl: ${baseUrl})`);
        inviteEmailSent = await sendRiffInviteEmail({
          token: invite.token,
          recipientEmail: to,
          inviterName: fromDisplayName,
          inviterEmail: senderEmail,
          baseUrl,
          messagePreview: params.body,
        });
        console.log(`[invite-email] Result: ${inviteEmailSent ? 'sent' : 'not sent (returned false)'}`);
      } catch (err) {
        console.error(`[invite-email] Error:`, (err as Error).message);
      }
    }
  }

  // Emit SSE — metadata only for browser SSE, preview for email notifications
  eventBus.emit(`dm:${to}`, {
    type: 'dm_received',
    data: { messageId: id, from: senderEmail, fromDisplayName, preview: params.body.slice(0, 80) },
  });

  // Generate sender guidance when onboarding context is provided for a new user
  let senderGuidance: string | undefined;
  if (recipientIsNew && params.onboardingContext) {
    const ctx = params.onboardingContext;
    const recipientName = to.split('@')[0];
    if (ctx.tone === 'fun') {
      senderGuidance = `Your riff to ${recipientName} is live. When they reply, that's your opening to steer the conversation wherever you want. The ice is already broken.`;
    } else if (ctx.tone === 'thoughtful' || ctx.tone === 'provocation') {
      const decision = ctx.decision || 'the topic';
      const expertise = ctx.recipientExpertise || 'their domain';
      senderGuidance = `Your riff to ${recipientName} is live. You framed the question around ${decision} — that's where their ${expertise} background is most relevant. When they respond, pressure-test their take against your current thinking to get past surface-level agreement.`;
    }
  }

  return { message: recipientCopy, recipientIsNew, inviteSent, inviteEmailSent, ...(senderGuidance && { senderGuidance }) };
}

// --- Pending reply computation ---

function computePendingMessages(messages: DirectMessage[]): Map<string, string> {
  const threads = new Map<string, DirectMessage[]>();
  for (const m of messages) {
    let thread = threads.get(m.threadId);
    if (!thread) {
      thread = [];
      threads.set(m.threadId, thread);
    }
    thread.push(m);
  }

  // Maps threadId → messageId of the inbound message awaiting reply
  const pending = new Map<string, string>();
  for (const [threadId, msgs] of threads) {
    // Find latest inbound request/coordination message that has been read
    const inbound = msgs
      .filter(m => !m.isSender && (m.intent === 'request' || m.intent === 'coordination') && m.readAt !== null && !m.notedAt)
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt));
    if (inbound.length === 0) continue;

    const latestInbound = inbound[0];

    // Check if there's any outbound message after the latest inbound
    const hasReplyAfter = msgs.some(m => m.isSender && m.sentAt >= latestInbound.sentAt);
    if (!hasReplyAfter) {
      pending.set(threadId, latestInbound.id);
    }
  }
  return pending;
}

// --- getInbox ---

interface GetInboxParams {
  email: string;
  unreadOnly?: boolean;
  pendingOnly?: boolean;
  withEmail?: string;
  limit?: number;
}

export async function getInbox(params: GetInboxParams): Promise<{
  messages: DirectMessage[];
  totalUnread: number;
  pendingReply: number;
}> {
  const inbox = await dmStore.readInbox(params.email);
  let messages = inbox.messages;

  const totalUnread = messages.filter(m => m.readAt === null && !m.isSender).length;
  const pendingMessages = computePendingMessages(messages);
  const pendingReply = pendingMessages.size;

  if (params.withEmail) {
    const target = params.withEmail.toLowerCase();
    messages = messages.filter(m => m.from.toLowerCase() === target || m.to.toLowerCase() === target);
  }

  if (params.unreadOnly) {
    messages = messages.filter(m => m.readAt === null && !m.isSender);
  }

  if (params.pendingOnly) {
    // Only return the specific inbound message awaiting reply, not the whole thread
    const pendingMessageIds = new Set(pendingMessages.values());
    messages = messages.filter(m => pendingMessageIds.has(m.id));
  }

  // Sort newest first
  messages.sort((a, b) => b.sentAt.localeCompare(a.sentAt));

  const limit = params.limit ?? 20;
  messages = messages.slice(0, limit);

  // PST-2026-011: sanitize inbound message bodies right before they leave
  // the core layer for the MCP tool response. Outbound (isSender) messages
  // pass through unchanged — you can't prompt-inject your own agent.
  messages = messages.map(sanitizeDmForAgent);

  return { messages, totalUnread, pendingReply };
}

// --- readMessage ---

interface ReadMessageParams {
  email: string;
  messageId: string;
}

export async function readMessage(params: ReadMessageParams): Promise<{
  message: DirectMessage;
  thread: DirectMessage[];
}> {
  const msg = await dmStore.markRead(params.email, params.messageId);
  if (!msg) {
    throw new Error(`Message not found: ${params.messageId}`);
  }

  // Mark all unread messages in the thread as read (you're seeing the full thread)
  const inbox = await dmStore.readInbox(params.email);
  const thread = inbox.messages
    .filter(m => m.threadId === msg.threadId)
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));

  const unreadInThread = thread.filter(m => !m.readAt && !m.isSender && m.id !== msg.id);
  for (const m of unreadInThread) {
    await dmStore.markRead(params.email, m.id);
  }

  // Re-read to get updated readAt timestamps
  const updated = await dmStore.readInbox(params.email);
  const updatedThread = updated.messages
    .filter(m => m.threadId === msg.threadId)
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt));

  // PST-2026-011: sanitize the returned message + thread before handing
  // back to the MCP layer. Both the focus message and every entry in
  // the full thread get the same treatment.
  return {
    message: sanitizeDmForAgent(msg),
    thread: updatedThread.map(sanitizeDmForAgent),
  };
}

// --- replyToDm ---

interface ReplyToDmParams {
  senderEmail: string;
  senderDisplayName?: string;
  messageId: string;
  body: string;
  intent?: 'fyi' | 'request' | 'coordination' | 'personal';
  context?: string;
  sentVia?: string;
  attachments?: Attachment[];
}

export async function replyToDm(params: ReplyToDmParams): Promise<{ message: DirectMessage }> {
  const inbox = await dmStore.readInbox(params.senderEmail);
  const original = inbox.messages.find(m => m.id === params.messageId);
  if (!original) {
    throw new Error(`Message not found in your inbox: ${params.messageId}`);
  }

  // Mark the original (and its thread) as read — you can't reply without reading
  if (!original.readAt && !original.isSender) {
    await dmStore.markRead(params.senderEmail, params.messageId);
  }
  const inbox2 = await dmStore.readInbox(params.senderEmail);
  const threadMsgs = inbox2.messages.filter(m => m.threadId === original.threadId && !m.readAt && !m.isSender);
  for (const m of threadMsgs) {
    await dmStore.markRead(params.senderEmail, m.id);
  }

  // Resolve recipient: if I sent it, reply goes to 'to'. If I received it, reply goes to 'from'.
  const recipient = original.isSender ? original.to : original.from;
  const intent = params.intent ?? original.intent;

  return sendDm({
    senderEmail: params.senderEmail,
    senderDisplayName: params.senderDisplayName,
    to: recipient,
    body: params.body,
    intent,
    context: params.context,
    specId: original.specId ?? undefined,
    threadId: original.threadId,
    replyTo: params.messageId,
    sentVia: params.sentVia,
    attachments: params.attachments,
  });
}

// --- deleteDm ---

interface DeleteDmParams {
  email: string;
  messageId: string;
}

export async function noteDm(params: { email: string; threadId: string }): Promise<{ noted: boolean }> {
  const found = await dmStore.noteThread(params.email, params.threadId);
  if (!found) {
    throw new Error(`Thread not found: ${params.threadId}`);
  }
  return { noted: true };
}

export async function deleteDm(params: DeleteDmParams): Promise<{ deleted: boolean }> {
  const found = await dmStore.deleteMessage(params.email, params.messageId);
  if (!found) {
    throw new Error(`Message not found: ${params.messageId}`);
  }
  return { deleted: true };
}

// --- getInboxTriage ---

export async function getInboxTriage(email: string): Promise<InboxTriage> {
  const inbox = await dmStore.readInbox(email);
  const messages = inbox.messages;

  const intents = ['request', 'coordination', 'fyi', 'personal'] as const;
  const byIntent = {} as InboxTriage['byIntent'];
  for (const intent of intents) {
    const intentMsgs = messages.filter(m => m.intent === intent);
    byIntent[intent] = {
      total: intentMsgs.length,
      unread: intentMsgs.filter(m => m.readAt === null && !m.isSender).length,
    };
  }

  const total = messages.length;
  const unread = messages.filter(m => m.readAt === null && !m.isSender).length;
  const pendingReply = computePendingMessages(messages).size;
  const actionNeeded = byIntent.request.unread + byIntent.coordination.unread + pendingReply;

  // Latest unread message preview (no body leak — just sender + truncated subject hint)
  let latestPreview: string | null = null;
  const latestUnread = messages
    .filter(m => m.readAt === null && !m.isSender)
    .sort((a, b) => b.sentAt.localeCompare(a.sentAt))[0];
  if (latestUnread) {
    const bodyHint = latestUnread.body.slice(0, 30).replace(/\n/g, ' ');
    latestPreview = `${latestUnread.fromDisplayName}: ${bodyHint}${latestUnread.body.length > 30 ? '…' : ''}`;
  }

  // Fetch group triage (parallel-safe, returns zeros if no groups)
  let groupTriage: GroupTriage | undefined;
  try {
    groupTriage = await getGroupTriage(email);
    if (groupTriage.total === 0) groupTriage = undefined;
  } catch {
    // Group triage failure should not break DM triage
  }

  // Pre-formatted status line with intent breakdown
  let statusLine: string;
  const allClear = unread === 0 && pendingReply === 0 && (!groupTriage || (groupTriage.withUnread === 0 && groupTriage.pendingReply === 0));
  if (allClear) {
    statusLine = 'riff: clear';
  } else {
    const parts: string[] = [];
    if (byIntent.request.unread > 0) parts.push(`${byIntent.request.unread} request`);
    if (byIntent.coordination.unread > 0) parts.push(`${byIntent.coordination.unread} coord`);
    if (byIntent.fyi.unread > 0) parts.push(`${byIntent.fyi.unread} fyi`);
    if (byIntent.personal.unread > 0) parts.push(`${byIntent.personal.unread} personal`);
    const unreadPart = unread > 0 ? `${unread} unread` : '0 unread';

    // Group section
    let groupPart = '';
    if (groupTriage && groupTriage.withUnread > 0) {
      const mentionNote = groupTriage.mentions > 0 ? ` (${groupTriage.mentions} @you)` : '';
      groupPart = `${groupTriage.withUnread} groups${mentionNote}`;
    }

    const pendingPart = pendingReply > 0 ? `${pendingReply} waiting on you` : '';
    const detail = [
      parts.length > 0 ? parts.join(', ') : null,
      groupPart || null,
      pendingPart || null,
    ].filter(Boolean).join(' | ');
    statusLine = detail ? `riff: ${unreadPart} — ${detail}` : `riff: ${unreadPart}`;
  }

  return { total, unread, byIntent, actionNeeded, pendingReply, latestPreview, statusLine, groups: groupTriage };
}
