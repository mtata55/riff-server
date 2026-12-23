import { describe, it, expect, beforeAll } from 'vitest';
import { sendKnockKnock, handleSystemReply } from '../../src/core/system-responder.js';
import { readInbox } from '../../src/store/dm-store.js';
import { ensureDataDir } from '../../src/store/spec-store.js';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('system-responder: knock-knock joke', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('sendKnockKnock delivers opening message to user inbox', async () => {
    const user = email('kk');
    const msg = await sendKnockKnock(user);

    expect(msg.from).toBe('riff@system');
    expect(msg.fromDisplayName).toBe('Riff');
    expect(msg.to).toBe(user);
    expect(msg.body).toBe('Knock knock.');
    expect(msg.intent).toBe('personal');
    expect(msg.isSender).toBe(false);

    const inbox = await readInbox(user);
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0].body).toBe('Knock knock.');
  });

  it('full joke flow: knock → who\'s there → setup who → punchline → nudge', async () => {
    const user = email('fullflow');
    const opening = await sendKnockKnock(user);
    const threadId = opening.threadId;

    // Step 1: User replies "who's there?"
    const reply1 = await handleSystemReply(user, "Who's there?", threadId);
    expect(reply1.userMessage.isSender).toBe(true);
    expect(reply1.userMessage.to).toBe('riff@system');
    expect(reply1.systemReply).toBeDefined();
    expect(reply1.systemReply!.body).toMatch(/who\?$/); // "{setup} who?"
    expect(reply1.systemReply!.from).toBe('riff@system');
    expect(reply1.systemReply!.threadId).toBe(threadId);

    // Step 2: User replies "{setup} who?"
    const reply2 = await handleSystemReply(user, 'whatever who?', threadId);
    expect(reply2.systemReply).toBeDefined();
    // This is the punchline — should not end with "who?"
    expect(reply2.systemReply!.body).not.toMatch(/who\?$/);
    expect(reply2.systemReply!.threadId).toBe(threadId);

    // Step 3: User replies after punchline — gets nudge to riff someone
    const reply3 = await handleSystemReply(user, 'haha', threadId);
    expect(reply3.systemReply).toBeDefined();
    expect(reply3.systemReply!.body).toContain('riff someone for real');

    // Step 4: No more joke state — reply gets no system response
    const reply4 = await handleSystemReply(user, 'hello again', threadId);
    expect(reply4.systemReply).toBeUndefined();
  });

  it('all messages land in user inbox in order', async () => {
    const user = email('ordering');
    await sendKnockKnock(user);

    await handleSystemReply(user, "Who's there?");
    await handleSystemReply(user, 'X who?');
    await handleSystemReply(user, 'lol');

    const inbox = await readInbox(user);
    // Opening + (user reply + system reply) × 3 = 1 + 6 = 7 messages
    expect(inbox.messages).toHaveLength(7);

    // First message is the knock knock
    expect(inbox.messages[0].body).toBe('Knock knock.');
    expect(inbox.messages[0].isSender).toBe(false);

    // Second is user's reply (isSender=true)
    expect(inbox.messages[1].isSender).toBe(true);

    // Third is system's "{setup} who?" response
    expect(inbox.messages[2].isSender).toBe(false);
    expect(inbox.messages[2].from).toBe('riff@system');
  });

  it('handles reply with no active joke state gracefully', async () => {
    const user = email('nostate');
    const result = await handleSystemReply(user, 'random message');

    expect(result.userMessage).toBeDefined();
    expect(result.userMessage.isSender).toBe(true);
    expect(result.systemReply).toBeUndefined();
  });

  it('uses same threadId throughout the conversation', async () => {
    const user = email('thread');
    const opening = await sendKnockKnock(user);
    const threadId = opening.threadId;

    const r1 = await handleSystemReply(user, "Who's there?", threadId);
    expect(r1.userMessage.threadId).toBe(threadId);
    expect(r1.systemReply!.threadId).toBe(threadId);

    const r2 = await handleSystemReply(user, 'X who?', threadId);
    expect(r2.systemReply!.threadId).toBe(threadId);
  });
});
