import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from '../store/spec-store.js';
import { appendMessage } from '../store/dm-store.js';
import { generateId } from '../utils/id.js';
import { jokes, pickRandomJoke } from './system-jokes.js';
import type { DirectMessage } from '../models/types.js';

interface JokeState {
  jokeId: string;
  step: number; // 1 = knock sent, 2 = setup sent, 3 = punchline sent
  threadId: string;
}

async function getStatePath(email: string): Promise<string> {
  const dir = path.join(getDataDir(), 'system-chat');
  await fs.mkdir(dir, { recursive: true });
  return path.join(dir, `${email.toLowerCase().trim()}.json`);
}

async function readState(email: string): Promise<JokeState | null> {
  const statePath = await getStatePath(email);
  try {
    const data = await fs.readFile(statePath, 'utf-8');
    return JSON.parse(data) as JokeState;
  } catch {
    return null;
  }
}

async function writeState(email: string, state: JokeState): Promise<void> {
  const statePath = await getStatePath(email);
  await fs.writeFile(statePath, JSON.stringify(state, null, 2));
}

async function clearState(email: string): Promise<void> {
  const statePath = await getStatePath(email);
  try {
    await fs.unlink(statePath);
  } catch {
    // Already gone
  }
}

function makeSystemMessage(to: string, body: string, threadId: string): DirectMessage {
  const id = generateId('dm');
  return {
    id,
    threadId,
    from: 'riff@system',
    fromDisplayName: 'Riff',
    to,
    toDisplayName: to,
    body,
    intent: 'personal',
    context: null,
    specId: null,
    replyTo: null,
    isSender: false,
    sentAt: new Date().toISOString(),
    readAt: null,
  };
}

/**
 * Start a knock-knock joke with a user. Returns the opening "Knock knock." DM.
 */
export async function sendKnockKnock(email: string): Promise<DirectMessage> {
  const joke = pickRandomJoke();
  const threadId = generateId('dm');

  const msg = makeSystemMessage(email, 'Knock knock.', threadId);
  await appendMessage(email, msg);

  await writeState(email, { jokeId: joke.id, step: 1, threadId });

  return msg;
}

/**
 * Handle a reply to riff@system. Advances the joke state machine.
 * Returns the user's message and an optional system reply.
 */
export async function handleSystemReply(
  senderEmail: string,
  body: string,
  threadId?: string,
): Promise<{ userMessage: DirectMessage; systemReply?: DirectMessage }> {
  const email = senderEmail.toLowerCase().trim();

  // Store the user's message in their inbox as a sent message
  const userMsgId = generateId('dm');
  const now = new Date().toISOString();
  const userMessage: DirectMessage = {
    id: userMsgId,
    threadId: threadId ?? userMsgId,
    from: email,
    fromDisplayName: email,
    to: 'riff@system',
    toDisplayName: 'Riff',
    body,
    intent: 'personal',
    context: null,
    specId: null,
    replyTo: null,
    isSender: true,
    sentAt: now,
    readAt: now,
  };
  await appendMessage(email, userMessage);

  // Check joke state
  const state = await readState(email);
  if (!state) {
    // No active joke — just acknowledge
    return { userMessage };
  }

  // Use the joke's threadId for continuity
  userMessage.threadId = state.threadId;

  const joke = jokes.find(j => j.id === state.jokeId);
  if (!joke) {
    await clearState(email);
    return { userMessage };
  }

  let systemBody: string;

  if (state.step === 1) {
    // User replied to "Knock knock." — send setup (e.g., "Git who?")
    systemBody = `${joke.setup} who?`;
    await writeState(email, { ...state, step: 2 });
  } else if (state.step === 2) {
    // User replied to setup — send punchline
    systemBody = joke.punchline;
    await writeState(email, { ...state, step: 3 });
  } else if (state.step === 3) {
    // After punchline — send the nudge and clear state
    systemBody = 'Now go riff someone for real:\n  "riff friend@example.com — hey, check this out"';
    await clearState(email);
  } else {
    await clearState(email);
    return { userMessage };
  }

  const systemReply = makeSystemMessage(email, systemBody, state.threadId);
  await appendMessage(email, systemReply);

  return { userMessage, systemReply };
}
