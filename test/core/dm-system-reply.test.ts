import { describe, it, expect, beforeAll } from 'vitest';
import { sendDm } from '../../src/core/dm.js';
import { sendKnockKnock } from '../../src/core/system-responder.js';
import { readInbox } from '../../src/store/dm-store.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { upsertUser } from '../../src/store/user-registry.js';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('sendDm → riff@system intercept', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('routes messages to riff@system through autoresponder', async () => {
    const user = email('user');
    await upsertUser(user, 'Test User');

    // Start a joke so there's state to respond to
    await sendKnockKnock(user);

    // Send a reply via sendDm (the normal DM path)
    const result = await sendDm({
      senderEmail: user,
      to: 'riff@system',
      body: "Who's there?",
      intent: 'personal',
    });

    // Should get back a user message (not throw or try to deliver to riff@system)
    expect(result.message).toBeDefined();
    expect(result.message.isSender).toBe(true);
    expect(result.recipientIsNew).toBe(false);
    expect(result.inviteSent).toBe(false);

    // User's inbox should have: knock-knock + user reply + system response
    const inbox = await readInbox(user);
    expect(inbox.messages.length).toBeGreaterThanOrEqual(3);

    const systemReplies = inbox.messages.filter(
      (m) => m.from === 'riff@system' && m.body !== 'Knock knock.'
    );
    expect(systemReplies.length).toBeGreaterThanOrEqual(1);
  });

  it('does not create invite or send email for riff@system', async () => {
    const user = email('noinvite');
    await upsertUser(user, 'No Invite');

    const result = await sendDm({
      senderEmail: user,
      to: 'riff@system',
      body: 'hello',
      intent: 'personal',
    });

    expect(result.inviteSent).toBe(false);
    expect(result.inviteEmailSent).toBe(false);
  });
});
