import { describe, it, expect, beforeAll } from 'vitest';
import { hashEmail, readInbox, appendMessage, markRead, deleteMessage } from '../../src/store/dm-store.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import type { DirectMessage } from '../../src/models/types.js';

function makeDm(overrides: Partial<DirectMessage> = {}): DirectMessage {
  const id = `dm-test-${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    threadId: id,
    from: 'alice@test.com',
    fromDisplayName: 'Alice',
    to: 'bob@test.com',
    toDisplayName: 'Bob',
    body: 'Hello',
    intent: 'fyi',
    context: null,
    specId: null,
    replyTo: null,
    isSender: false,
    sentAt: new Date().toISOString(),
    readAt: null,
    ...overrides,
  };
}

describe('dm-store', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('hashEmail is deterministic and path-safe', () => {
    const h1 = hashEmail('Alice@Test.COM');
    const h2 = hashEmail('alice@test.com');
    expect(h1).toBe(h2); // case-insensitive
    expect(h1).not.toContain('/');
    expect(h1).not.toContain('.');
    expect(h1).not.toContain('@');
    expect(h1.length).toBe(32);
  });

  it('readInbox returns empty messages for new user', async () => {
    const inbox = await readInbox(`nobody-${Date.now()}@test.com`);
    expect(inbox.messages).toEqual([]);
  });

  it('appendMessage creates inbox and stores message', async () => {
    const email = `append-${Date.now()}@test.com`;
    const msg = makeDm({ to: email });
    await appendMessage(email, msg);
    const inbox = await readInbox(email);
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0].id).toBe(msg.id);
  });

  it('markRead sets readAt on correct message', async () => {
    const email = `markread-${Date.now()}@test.com`;
    const msg = makeDm({ to: email, readAt: null });
    await appendMessage(email, msg);

    const updated = await markRead(email, msg.id);
    expect(updated).not.toBeNull();
    expect(updated!.readAt).toBeTruthy();

    // Verify persisted
    const inbox = await readInbox(email);
    expect(inbox.messages[0].readAt).toBeTruthy();
  });

  it('inbox cap evicts oldest read messages when over 500', async () => {
    const email = `cap-${Date.now()}@test.com`;

    // Add 500 messages, mark first 10 as read
    for (let i = 0; i < 500; i++) {
      const msg = makeDm({
        to: email,
        sentAt: new Date(Date.now() + i).toISOString(),
        readAt: i < 10 ? new Date().toISOString() : null,
      });
      await appendMessage(email, msg);
    }

    let inbox = await readInbox(email);
    expect(inbox.messages.length).toBe(500);

    // Add one more — should evict one read message
    await appendMessage(email, makeDm({ to: email, sentAt: new Date(Date.now() + 1000).toISOString() }));
    inbox = await readInbox(email);
    expect(inbox.messages.length).toBe(500);
  });
});
