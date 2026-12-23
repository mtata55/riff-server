import { describe, it, expect, beforeAll } from 'vitest';
import { sendDm, getInbox, readMessage, replyToDm, deleteDm, noteDm, getInboxTriage } from '../../src/core/dm.js';
import { readInbox } from '../../src/store/dm-store.js';
import { getUser, upsertUser } from '../../src/store/user-registry.js';
import { ensureDataDir } from '../../src/store/spec-store.js';

// Use unique emails per test to avoid interference
let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('sendDm', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('sends message to recipient inbox with isSender=false', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({
      senderEmail: alice, to: bob, body: 'Hello Bob', intent: 'fyi',
    });
    expect(message.isSender).toBe(false);
    expect(message.readAt).toBeNull();
    expect(message.from).toBe(alice);
    expect(message.to).toBe(bob);

    const inbox = await readInbox(bob);
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0].id).toBe(message.id);
  });

  it('creates sender copy with isSender=true and readAt set', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({
      senderEmail: alice, to: bob, body: 'Hi', intent: 'fyi',
    });

    const senderInbox = await readInbox(alice);
    const senderCopy = senderInbox.messages.find(m => m.id === message.id);
    expect(senderCopy).toBeTruthy();
    expect(senderCopy!.isSender).toBe(true);
    expect(senderCopy!.readAt).toBeTruthy();
  });

  it('new conversation sets threadId equal to message id', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({
      senderEmail: alice, to: bob, body: 'New thread', intent: 'fyi',
    });
    expect(message.threadId).toBe(message.id);
  });

  it('rejects self-riff', async () => {
    const alice = email('alice');
    await expect(sendDm({
      senderEmail: alice, to: alice, body: 'Hello me', intent: 'fyi',
    })).rejects.toThrow('Cannot send a riff to yourself');
  });

  it('upserts sender in registry, skips unauthenticated recipient', async () => {
    const alice = email('alice');
    const bob = email('bob');
    await sendDm({
      senderEmail: alice, senderDisplayName: 'Alice', to: bob, body: 'Hi', intent: 'fyi',
    });

    const aliceUser = await getUser(alice);
    const bobUser = await getUser(bob);
    expect(aliceUser).not.toBeNull();
    expect(aliceUser!.displayName).toBe('Alice');
    // Bob is a new recipient who hasn't authenticated — not upserted
    expect(bobUser).toBeNull();
  });

  it('upserts both users when recipient is known', async () => {
    const alice = email('alice');
    const bob = email('bob');
    // Pre-register Bob (simulates prior authentication)
    await upsertUser(bob, 'Bob');
    await sendDm({
      senderEmail: alice, senderDisplayName: 'Alice', to: bob, body: 'Hi', intent: 'fyi',
    });

    const aliceUser = await getUser(alice);
    const bobUser = await getUser(bob);
    expect(aliceUser).not.toBeNull();
    expect(bobUser).not.toBeNull();
  });
});

describe('getInbox', () => {
  it('returns messages newest first', async () => {
    const bob = email('bob');
    const alice = email('alice');
    await sendDm({ senderEmail: alice, to: bob, body: 'First', intent: 'fyi' });
    await sendDm({ senderEmail: alice, to: bob, body: 'Second', intent: 'fyi' });

    const { messages } = await getInbox({ email: bob });
    expect(messages[0].body).toBe('Second');
    expect(messages[1].body).toBe('First');
  });

  it('unreadOnly filters to unread received only', async () => {
    const bob = email('bob');
    const alice = email('alice');
    const { message: m1 } = await sendDm({ senderEmail: alice, to: bob, body: 'Msg 1', intent: 'fyi' });
    await sendDm({ senderEmail: alice, to: bob, body: 'Msg 2', intent: 'fyi' });
    // Mark first as read
    await readMessage({ email: bob, messageId: m1.id });

    const { messages } = await getInbox({ email: bob, unreadOnly: true });
    expect(messages).toHaveLength(1);
    expect(messages[0].body).toBe('Msg 2');
  });

  it('respects limit', async () => {
    const bob = email('bob');
    const alice = email('alice');
    await sendDm({ senderEmail: alice, to: bob, body: 'A', intent: 'fyi' });
    await sendDm({ senderEmail: alice, to: bob, body: 'B', intent: 'fyi' });
    await sendDm({ senderEmail: alice, to: bob, body: 'C', intent: 'fyi' });

    const { messages } = await getInbox({ email: bob, limit: 2 });
    expect(messages).toHaveLength(2);
  });

  it('totalUnread excludes sent messages', async () => {
    const bob = email('bob');
    const alice = email('alice');
    await sendDm({ senderEmail: alice, to: bob, body: 'From Alice', intent: 'fyi' });
    // Bob sends one back — his sent copy is readAt=sentAt, should not count as unread
    await sendDm({ senderEmail: bob, to: alice, body: 'From Bob', intent: 'fyi' });

    const { totalUnread } = await getInbox({ email: bob });
    expect(totalUnread).toBe(1); // Only Alice's message is unread
  });
});

describe('readMessage', () => {
  it('marks message as read', async () => {
    const bob = email('bob');
    const alice = email('alice');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Read me', intent: 'fyi' });

    const { message: read } = await readMessage({ email: bob, messageId: message.id });
    expect(read.readAt).toBeTruthy();
  });

  it('returns full thread', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: m1 } = await sendDm({ senderEmail: alice, to: bob, body: 'Start', intent: 'fyi' });
    // Reply in the same thread
    await replyToDm({ senderEmail: bob, messageId: m1.id, body: 'Reply' });

    const { thread } = await readMessage({ email: bob, messageId: m1.id });
    expect(thread.length).toBeGreaterThanOrEqual(2);
    // Thread is chronological
    expect(thread[0].sentAt <= thread[thread.length - 1].sentAt).toBe(true);
  });

  it('throws for nonexistent messageId', async () => {
    const bob = email('bob');
    await expect(readMessage({ email: bob, messageId: 'dm-nonexistent' })).rejects.toThrow('Message not found');
  });
});

describe('replyToDm', () => {
  it('reply to received message goes to original sender', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: original } = await sendDm({ senderEmail: alice, to: bob, body: 'Hi', intent: 'fyi' });

    const { message: reply } = await replyToDm({ senderEmail: bob, messageId: original.id, body: 'Reply' });
    expect(reply.to).toBe(alice);
    expect(reply.from).toBe(bob);
  });

  it('reply to own sent message goes to message.to', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: original } = await sendDm({ senderEmail: alice, to: bob, body: 'Hi', intent: 'fyi' });

    // Alice replies to her own sent message
    const aliceInbox = await readInbox(alice);
    const sentCopy = aliceInbox.messages.find(m => m.id === original.id)!;
    expect(sentCopy.isSender).toBe(true);

    const { message: reply } = await replyToDm({ senderEmail: alice, messageId: sentCopy.id, body: 'Follow up' });
    expect(reply.to).toBe(bob);
  });

  it('inherits threadId from original', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: original } = await sendDm({ senderEmail: alice, to: bob, body: 'Thread start', intent: 'fyi' });

    const { message: reply } = await replyToDm({ senderEmail: bob, messageId: original.id, body: 'Reply' });
    expect(reply.threadId).toBe(original.threadId);
  });

  it('inherits intent when not specified', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: original } = await sendDm({ senderEmail: alice, to: bob, body: 'Request', intent: 'request' });

    const { message: reply } = await replyToDm({ senderEmail: bob, messageId: original.id, body: 'Ack' });
    expect(reply.intent).toBe('request');
  });

  it('explicit intent overrides inherited', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: original } = await sendDm({ senderEmail: alice, to: bob, body: 'Request', intent: 'request' });

    const { message: reply } = await replyToDm({ senderEmail: bob, messageId: original.id, body: 'Done', intent: 'fyi' });
    expect(reply.intent).toBe('fyi');
  });
});

describe('deleteDm', () => {
  it('removes message from your inbox', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Delete me', intent: 'fyi' });

    await deleteDm({ email: bob, messageId: message.id });
    const inbox = await readInbox(bob);
    expect(inbox.messages.find(m => m.id === message.id)).toBeUndefined();
  });

  it('does not affect other person\'s inbox', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Shared', intent: 'fyi' });

    await deleteDm({ email: bob, messageId: message.id });
    // Alice still has her copy
    const aliceInbox = await readInbox(alice);
    expect(aliceInbox.messages.find(m => m.id === message.id)).toBeTruthy();
  });

  it('throws for nonexistent messageId', async () => {
    const bob = email('bob');
    await expect(deleteDm({ email: bob, messageId: 'dm-nonexistent' })).rejects.toThrow('Message not found');
  });
});

describe('pendingReply', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('inbound request shows as pending after read', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Can you review?', intent: 'request' });
    await readMessage({ email: bob, messageId: message.id });

    const { pendingReply } = await getInbox({ email: bob });
    expect(pendingReply).toBe(1);
  });

  it('replying clears pending', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Can you review?', intent: 'request' });
    await readMessage({ email: bob, messageId: message.id });
    await replyToDm({ senderEmail: bob, messageId: message.id, body: 'Done' });

    const { pendingReply } = await getInbox({ email: bob });
    expect(pendingReply).toBe(0);
  });

  it('unread inbound does not count as pending', async () => {
    const alice = email('alice');
    const bob = email('bob');
    await sendDm({ senderEmail: alice, to: bob, body: 'Can you review?', intent: 'request' });

    const { pendingReply } = await getInbox({ email: bob });
    expect(pendingReply).toBe(0);
  });

  it('fyi and personal intents do not count as pending', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: m1 } = await sendDm({ senderEmail: alice, to: bob, body: 'FYI info', intent: 'fyi' });
    const { message: m2 } = await sendDm({ senderEmail: alice, to: bob, body: 'Hey friend', intent: 'personal' });
    await readMessage({ email: bob, messageId: m1.id });
    await readMessage({ email: bob, messageId: m2.id });

    const { pendingReply } = await getInbox({ email: bob });
    expect(pendingReply).toBe(0);
  });

  it('outbound-only threads are not pending', async () => {
    const alice = email('alice');
    const bob = email('bob');
    await sendDm({ senderEmail: alice, to: bob, body: 'Hello', intent: 'request' });

    // Check alice's inbox — she only has her sent copy
    const { pendingReply } = await getInbox({ email: alice });
    expect(pendingReply).toBe(0);
  });

  it('pendingOnly returns the specific inbound message, not the whole thread', async () => {
    const alice = email('alice');
    const bob = email('bob');
    // Alice sends, Bob replies with request, Alice reads but doesn't reply
    await sendDm({ senderEmail: alice, to: bob, body: 'Start', intent: 'fyi' });
    const bobInbox = await getInbox({ email: bob });
    const fromAlice = bobInbox.messages[0];
    const { message: bobReply } = await replyToDm({ senderEmail: bob, messageId: fromAlice.id, body: 'What about X?', intent: 'request' });

    // Alice reads Bob's reply
    const aliceInbox = await readInbox(alice);
    const inboundMsg = aliceInbox.messages.find(m => m.from === bob && !m.isSender);
    await readMessage({ email: alice, messageId: inboundMsg!.id });

    // pendingOnly should return only Bob's inbound message
    const { messages } = await getInbox({ email: alice, pendingOnly: true });
    expect(messages).toHaveLength(1);
    expect(messages[0].isSender).toBe(false);
    expect(messages[0].from).toBe(bob);
  });

  it('triage statusLine shows waiting on you count', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Review this?', intent: 'request' });
    await readMessage({ email: bob, messageId: message.id });

    const triage = await getInboxTriage(bob);
    expect(triage.pendingReply).toBe(1);
    expect(triage.statusLine).toContain('waiting on you');
  });
});

describe('noteDm', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('noting a thread removes it from pending', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'Acked.', intent: 'coordination' });
    await readMessage({ email: bob, messageId: message.id });

    // Verify it's pending
    const before = await getInbox({ email: bob });
    expect(before.pendingReply).toBe(1);

    // Note it
    await noteDm({ email: bob, threadId: message.threadId });

    // Verify it's no longer pending
    const after = await getInbox({ email: bob });
    expect(after.pendingReply).toBe(0);
  });

  it('noting does not delete the message', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message } = await sendDm({ senderEmail: alice, to: bob, body: 'FYI done', intent: 'coordination' });
    await readMessage({ email: bob, messageId: message.id });
    await noteDm({ email: bob, threadId: message.threadId });

    const inbox = await readInbox(bob);
    expect(inbox.messages.find(m => m.id === message.id)).toBeTruthy();
  });

  it('new inbound after noting makes thread pending again', async () => {
    const alice = email('alice');
    const bob = email('bob');
    const { message: m1 } = await sendDm({ senderEmail: alice, to: bob, body: 'Check this', intent: 'request' });
    await readMessage({ email: bob, messageId: m1.id });
    await noteDm({ email: bob, threadId: m1.threadId });

    // Alice sends another message in the same thread
    await replyToDm({ senderEmail: alice, messageId: m1.id, body: 'Actually urgent', intent: 'request' });
    // Bob reads it
    const bobInbox = await readInbox(bob);
    const newMsg = bobInbox.messages.filter(m => !m.isSender && !m.readAt).pop();
    if (newMsg) await readMessage({ email: bob, messageId: newMsg.id });

    const { pendingReply } = await getInbox({ email: bob });
    expect(pendingReply).toBe(1);
  });

  it('throws for nonexistent thread', async () => {
    const bob = email('bob');
    await expect(noteDm({ email: bob, threadId: 'dm-nonexistent' })).rejects.toThrow('Thread not found');
  });
});
