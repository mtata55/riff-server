import { describe, it, expect, beforeAll } from 'vitest';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { sendDm } from '../../src/core/dm.js';
import { hasUser, upsertUser } from '../../src/store/user-registry.js';
import { findPendingInvite } from '../../src/store/invite-store.js';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('dm + invite integration', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('send to unknown user creates invite', async () => {
    const alice = email('alice');
    // Alice must exist in registry (she's authenticated)
    await upsertUser(alice, 'Alice');

    const bob = email('bob');
    const result = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'Hey Bob!',
      intent: 'fyi',
    });

    expect(result.recipientIsNew).toBe(true);
    expect(result.inviteSent).toBe(true);
    // No RESEND_API_KEY in tests
    expect(result.inviteEmailSent).toBe(false);

    // Invite should exist
    const invite = await findPendingInvite(bob);
    expect(invite).not.toBeNull();
    expect(invite!.invitedBy).toBe(alice.toLowerCase());
  });

  it('send to unknown user stores message in inbox', async () => {
    const alice = email('alice');
    await upsertUser(alice, 'Alice');
    const bob = email('bob');

    const result = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'Hello from Alice',
      intent: 'fyi',
    });

    expect(result.message.to).toBe(bob.toLowerCase());
    expect(result.message.body).toBe('Hello from Alice');
  });

  it('send to unknown user twice does not re-invite', async () => {
    const alice = email('alice');
    await upsertUser(alice, 'Alice');
    const bob = email('bob');

    const first = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'First',
      intent: 'fyi',
    });
    expect(first.inviteSent).toBe(true);

    const second = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'Second',
      intent: 'fyi',
    });
    expect(second.recipientIsNew).toBe(true);
    expect(second.inviteSent).toBe(false);
  });

  it('send to known user does not create invite', async () => {
    const alice = email('alice');
    const bob = email('bob');
    await upsertUser(alice, 'Alice');
    await upsertUser(bob, 'Bob');

    const result = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'Hey known Bob',
      intent: 'fyi',
    });

    expect(result.recipientIsNew).toBe(false);
    expect(result.inviteSent).toBe(false);
  });

  it('second sender to same unknown user does not create new invite', async () => {
    const alice = email('alice');
    const charlie = email('charlie');
    const bob = email('bob');
    await upsertUser(alice, 'Alice');
    await upsertUser(charlie, 'Charlie');

    const fromAlice = await sendDm({
      senderEmail: alice,
      senderDisplayName: 'Alice',
      to: bob,
      body: 'Alice here',
      intent: 'fyi',
    });
    expect(fromAlice.inviteSent).toBe(true);

    const fromCharlie = await sendDm({
      senderEmail: charlie,
      senderDisplayName: 'Charlie',
      to: bob,
      body: 'Charlie here',
      intent: 'fyi',
    });
    expect(fromCharlie.recipientIsNew).toBe(true);
    expect(fromCharlie.inviteSent).toBe(false);
  });

  it('hasUser returns correct results', async () => {
    const known = email('known');
    const unknown = email('unknown');
    await upsertUser(known, 'Known User');

    expect(await hasUser(known)).toBe(true);
    expect(await hasUser(unknown)).toBe(false);
  });
});
