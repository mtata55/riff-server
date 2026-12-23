import { describe, it, expect, beforeAll } from 'vitest';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { upsertUser } from '../../src/store/user-registry.js';
import {
  createGroup,
  sendGroupMessage,
  getGroupInbox,
  getGroupMessage,
  manageGroupMembers,
  noteGroupThread,
  getGroupTriage,
  listGroups,
} from '../../src/core/groups.js';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('groups core', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  describe('createGroup', () => {
    it('creates a group with creator as member', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');

      const { group } = await createGroup({
        senderEmail: alice,
        name: 'Test Group',
        members: [],
      });

      expect(group.id).toMatch(/^grp-/);
      expect(group.name).toBe('Test Group');
      expect(group.createdBy).toBe(alice);
      expect(group.members).toHaveLength(1);
      expect(group.members[0].email).toBe(alice);
    });

    it('includes additional members', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const carol = email('carol');
      await upsertUser(alice, 'Alice');

      const { group } = await createGroup({
        senderEmail: alice,
        name: 'Team',
        members: [bob, carol],
      });

      expect(group.members).toHaveLength(3);
      const emails = group.members.map(m => m.email);
      expect(emails).toContain(alice);
      expect(emails).toContain(bob);
      expect(emails).toContain(carol);
    });

    it('deduplicates sender in member list', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');

      const { group } = await createGroup({
        senderEmail: alice,
        name: 'Dedup',
        members: [alice], // sender also in members list
      });

      expect(group.members).toHaveLength(1);
    });

    it('rejects empty name', async () => {
      const alice = email('alice');
      await expect(createGroup({
        senderEmail: alice,
        name: '',
        members: [],
      })).rejects.toThrow('Group name is required');
    });

    it('rejects more than 15 members', async () => {
      const alice = email('alice');
      const tooMany = Array.from({ length: 15 }, (_, i) => email(`m${i}`));
      await expect(createGroup({
        senderEmail: alice,
        name: 'Too Big',
        members: tooMany,
      })).rejects.toThrow('limited to 15 members');
    });

    it('group appears in listGroups', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');

      const { group } = await createGroup({
        senderEmail: alice,
        name: 'Listed',
        members: [],
      });

      const groups = await listGroups(alice);
      expect(groups.some(g => g.id === group.id)).toBe(true);
    });
  });

  describe('sendGroupMessage', () => {
    it('sends a message to the group', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Chat', members: [] });

      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Hello group!',
      });

      expect(message.id).toMatch(/^gm-/);
      expect(message.body).toBe('Hello group!');
      expect(message.from).toBe(alice);
      expect(message.threadId).toBe(message.id); // New thread
    });

    it('sets threadId from replyTo', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Thread', members: [] });

      const { message: m1 } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Start',
      });

      const { message: m2 } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Reply',
        replyTo: m1.id,
      });

      expect(m2.threadId).toBe(m1.threadId);
      expect(m2.replyTo).toBe(m1.id);
    });

    it('rejects non-member', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Private', members: [] });

      await expect(sendGroupMessage({
        senderEmail: bob,
        groupId: group.id,
        body: 'Intruder!',
      })).rejects.toThrow('not a member');
    });

    it('rejects archived group', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Archived', members: [] });

      // Manually archive
      const { updateMeta } = await import('../../src/store/group-store.js');
      await updateMeta(group.id, g => ({ ...g, status: 'archived' as const }));

      await expect(sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Too late',
      })).rejects.toThrow('archived');
    });

    it('re-surfaces noted thread on new message', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Noted', members: [bob] });

      const { message: m1 } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Thread start',
      });

      // Bob notes the thread
      await noteGroupThread({ email: bob, groupId: group.id, threadId: m1.threadId });

      // Verify noted
      const { readMeta } = await import('../../src/store/group-store.js');
      const meta1 = await readMeta(group.id);
      const bobMember1 = meta1!.members.find(m => m.email === bob);
      expect(bobMember1!.notedThreads).toContain(m1.threadId);

      // Alice sends new message to same thread
      await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Re-surface!',
        replyTo: m1.id,
      });

      // Bob's notedThreads should be cleared for this thread
      const meta2 = await readMeta(group.id);
      const bobMember2 = meta2!.members.find(m => m.email === bob);
      expect(bobMember2!.notedThreads).not.toContain(m1.threadId);
    });

    it('advances sender read watermark on send', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Watermark', members: [bob] });

      // Alice sends a message
      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'Hello!' });

      // Bob has 1 unread
      const inbox1 = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: false });
      expect(inbox1.unreadForYou).toBe(1);

      // Bob replies
      await sendGroupMessage({ senderEmail: bob, groupId: group.id, body: 'Got it!' });

      // Bob now has 0 unread (watermark advanced by sending)
      const inbox2 = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: false });
      expect(inbox2.unreadForYou).toBe(0);
    });
  });

  describe('getGroupInbox', () => {
    it('returns all messages when unreadOnly=false', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Inbox', members: [] });

      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'M1' });
      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'M2' });

      const result = await getGroupInbox({
        email: alice,
        groupId: group.id,
        unreadOnly: false,
      });

      expect(result.messages).toHaveLength(2);
      expect(result.totalMessages).toBe(2);
    });

    it('returns only unread by default', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Unread', members: [bob] });

      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'Before read' });

      // Bob marks as read
      await getGroupInbox({ email: bob, groupId: group.id, markRead: true, unreadOnly: false });

      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'After read' });

      const result = await getGroupInbox({
        email: bob,
        groupId: group.id,
        unreadOnly: true,
      });

      // Should only see the message after the watermark
      expect(result.messages.length).toBeGreaterThanOrEqual(1);
      expect(result.messages.some(m => m.body === 'After read')).toBe(true);
    });

    it('advances watermark when markRead=true', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Mark', members: [bob] });

      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'Read me' });

      // Read with markRead=true
      await getGroupInbox({ email: bob, groupId: group.id, markRead: true, unreadOnly: false });

      // Now unread should be 0 for bob
      const result = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: true });
      expect(result.unreadForYou).toBe(0);
    });

    it('does not advance watermark when markRead=false', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'NoMark', members: [bob] });

      await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: 'Peek' });

      // Read without marking
      await getGroupInbox({ email: bob, groupId: group.id, markRead: false, unreadOnly: false });

      // Unread should still be > 0
      const result = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: true });
      expect(result.unreadForYou).toBeGreaterThan(0);
    });

    it('respects limit', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Limit', members: [] });

      for (let i = 0; i < 5; i++) {
        await sendGroupMessage({ senderEmail: alice, groupId: group.id, body: `M${i}` });
      }

      const result = await getGroupInbox({
        email: alice,
        groupId: group.id,
        unreadOnly: false,
        limit: 3,
      });

      expect(result.messages).toHaveLength(3);
    });

    it('returns empty for new group', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Empty', members: [] });

      const result = await getGroupInbox({
        email: alice,
        groupId: group.id,
        unreadOnly: false,
      });

      expect(result.messages).toHaveLength(0);
      expect(result.totalUnread).toBe(0);
    });

    it('counts mentions', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Mentions', members: [bob] });

      await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Hey @bob!',
        mentions: [bob],
      });

      const result = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: true });
      expect(result.mentionsForYou).toBe(1);
    });
  });

  describe('getGroupMessage', () => {
    it('returns the full untruncated message body', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');

      const { group } = await createGroup({ senderEmail: alice, name: 'GR1', members: [bob] });
      const longBody = 'x'.repeat(2000);
      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: longBody,
      });

      const result = await getGroupMessage({
        email: bob,
        messageId: message.id,
        groupId: group.id,
      });

      expect(result.message.id).toBe(message.id);
      expect(result.message.body).toBe(longBody);
      expect(result.message.body.length).toBe(2000);
      expect(result.groupId).toBe(group.id);
      expect(result.groupName).toBe('GR1');
    });

    it('finds the message without an explicit groupId by scanning member groups', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');

      const { group: g1 } = await createGroup({ senderEmail: alice, name: 'Scan1', members: [bob] });
      const { group: g2 } = await createGroup({ senderEmail: alice, name: 'Scan2', members: [bob] });

      await sendGroupMessage({ senderEmail: alice, groupId: g1.id, body: 'in g1' });
      const { message: target } = await sendGroupMessage({
        senderEmail: alice,
        groupId: g2.id,
        body: 'find me',
      });

      const result = await getGroupMessage({ email: bob, messageId: target.id });
      expect(result.message.id).toBe(target.id);
      expect(result.groupId).toBe(g2.id);
      expect(result.message.body).toBe('find me');
    });

    it('throws when message ID does not exist', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Missing', members: [] });

      await expect(getGroupMessage({
        email: alice,
        messageId: 'gm-nonexistent',
        groupId: group.id,
      })).rejects.toThrow('Message not found');
    });

    it('throws when caller is not a member of the specified group', async () => {
      const alice = email('alice');
      const eve = email('eve');
      await upsertUser(alice, 'Alice');
      await upsertUser(eve, 'Eve');

      const { group } = await createGroup({ senderEmail: alice, name: 'Private', members: [] });
      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'secret',
      });

      await expect(getGroupMessage({
        email: eve,
        messageId: message.id,
        groupId: group.id,
      })).rejects.toThrow('not a member');
    });

    it('does not leak messages from non-member groups when groupId is omitted', async () => {
      const alice = email('alice');
      const eve = email('eve');
      await upsertUser(alice, 'Alice');
      await upsertUser(eve, 'Eve');

      const { group } = await createGroup({ senderEmail: alice, name: 'Closed', members: [] });
      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'secret',
      });

      await expect(getGroupMessage({
        email: eve,
        messageId: message.id,
      })).rejects.toThrow('Message not found');
    });

    it('does not advance the read watermark', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');

      const { group } = await createGroup({ senderEmail: alice, name: 'Watermark', members: [bob] });
      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'still unread',
      });

      await getGroupMessage({ email: bob, messageId: message.id, groupId: group.id });

      const inbox = await getGroupInbox({ email: bob, groupId: group.id, unreadOnly: true });
      expect(inbox.unreadForYou).toBe(1);
      expect(inbox.messages.some(m => m.id === message.id)).toBe(true);
    });
  });

  describe('manageGroupMembers', () => {
    it('lists members', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Members', members: [bob] });

      const result = await manageGroupMembers({
        email: alice,
        groupId: group.id,
        action: 'list',
      });

      expect(result.members).toHaveLength(2);
    });

    it('adds a member', async () => {
      const alice = email('alice');
      const carol = email('carol');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'AddMem', members: [] });

      const result = await manageGroupMembers({
        email: alice,
        groupId: group.id,
        action: 'add',
        targetEmail: carol,
      });

      expect(result.added).toBe(true);

      const list = await manageGroupMembers({
        email: alice,
        groupId: group.id,
        action: 'list',
      });
      expect(list.members).toHaveLength(2);
    });

    it('allows self-removal', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'Leave', members: [bob] });

      const result = await manageGroupMembers({
        email: bob,
        groupId: group.id,
        action: 'remove',
        targetEmail: bob,
      });

      expect(result.removed).toBe(true);
    });

    it('rejects removing another member', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');
      const { group } = await createGroup({ senderEmail: alice, name: 'NoRemove', members: [bob] });

      await expect(manageGroupMembers({
        email: alice,
        groupId: group.id,
        action: 'remove',
        targetEmail: bob,
      })).rejects.toThrow('only remove yourself');
    });

    it('rejects adding duplicate member', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'DupAdd', members: [bob] });

      await expect(manageGroupMembers({
        email: alice,
        groupId: group.id,
        action: 'add',
        targetEmail: bob,
      })).rejects.toThrow('already a member');
    });
  });

  describe('noteGroupThread', () => {
    it('marks thread as noted', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'Note', members: [] });

      const { message } = await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Note me',
      });

      const result = await noteGroupThread({
        email: alice,
        groupId: group.id,
        threadId: message.threadId,
      });

      expect(result.noted).toBe(true);
    });

    it('rejects nonexistent thread', async () => {
      const alice = email('alice');
      await upsertUser(alice, 'Alice');
      const { group } = await createGroup({ senderEmail: alice, name: 'NoThread', members: [] });

      await expect(noteGroupThread({
        email: alice,
        groupId: group.id,
        threadId: 'gm_nonexistent',
      })).rejects.toThrow('Thread not found');
    });
  });

  describe('getGroupTriage', () => {
    it('returns zeros for user with no groups', async () => {
      const nobody = email('nobody');
      const triage = await getGroupTriage(nobody);
      expect(triage).toEqual({ total: 0, withUnread: 0, mentions: 0, pendingReply: 0, groups: [] });
    });

    it('counts unread across groups', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');

      const { group: g1 } = await createGroup({ senderEmail: alice, name: 'T1', members: [bob] });
      const { group: g2 } = await createGroup({ senderEmail: alice, name: 'T2', members: [bob] });

      await sendGroupMessage({ senderEmail: alice, groupId: g1.id, body: 'G1 msg' });
      await sendGroupMessage({ senderEmail: alice, groupId: g2.id, body: 'G2 msg' });

      const triage = await getGroupTriage(bob);
      expect(triage.total).toBe(2);
      expect(triage.withUnread).toBe(2);
      expect(triage.groups).toHaveLength(2);
      const ids = triage.groups.map(g => g.groupId).sort();
      expect(ids).toEqual([g1.id, g2.id].sort());
      for (const g of triage.groups) {
        expect(g.name).toBeDefined();
        expect(g.unreadCount).toBe(1);
      }
    });

    it('counts mentions', async () => {
      const alice = email('alice');
      const bob = email('bob');
      await upsertUser(alice, 'Alice');
      await upsertUser(bob, 'Bob');

      const { group } = await createGroup({ senderEmail: alice, name: 'TM', members: [bob] });

      await sendGroupMessage({
        senderEmail: alice,
        groupId: group.id,
        body: 'Hey @bob',
        mentions: [bob],
      });

      const triage = await getGroupTriage(bob);
      expect(triage.mentions).toBeGreaterThanOrEqual(1);
    });
  });
});
