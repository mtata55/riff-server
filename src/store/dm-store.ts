import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './spec-store.js';
import { withSpecLock } from '../utils/file-lock.js';
import type { DirectMessage, DmInbox } from '../models/types.js';

const INBOX_CAP = 500;

export function hashEmail(email: string): string {
  const canonical = email.toLowerCase().trim();
  return createHash('sha256').update(canonical).digest('base64url').slice(0, 32);
}

function getDmDir(email: string): string {
  return path.join(getDataDir(), 'dms', hashEmail(email));
}

export async function ensureDmDir(email: string): Promise<void> {
  const dir = getDmDir(email);
  await fs.mkdir(dir, { recursive: true });
  // Write marker file for debugging (identifies whose inbox this hash dir belongs to)
  const markerPath = path.join(dir, '.email');
  try {
    await fs.writeFile(markerPath, email.toLowerCase().trim(), { flag: 'wx' });
  } catch {
    // Already exists
  }
}

export async function readInbox(email: string): Promise<DmInbox> {
  const inboxPath = path.join(getDmDir(email), 'inbox.json');
  try {
    const data = await fs.readFile(inboxPath, 'utf-8');
    return JSON.parse(data) as DmInbox;
  } catch {
    return { owner: email.toLowerCase().trim(), messages: [] };
  }
}

async function writeInbox(email: string, inbox: DmInbox): Promise<void> {
  await ensureDmDir(email);
  const inboxPath = path.join(getDmDir(email), 'inbox.json');
  await fs.writeFile(inboxPath, JSON.stringify(inbox, null, 2));
}

export async function appendMessage(email: string, message: DirectMessage): Promise<void> {
  const dir = getDmDir(email);
  await ensureDmDir(email);
  await withSpecLock(dir, async () => {
    const inbox = await readInbox(email);
    inbox.messages.push(message);

    // Enforce inbox cap: evict oldest read messages first, then oldest overall
    if (inbox.messages.length > INBOX_CAP) {
      const readMessages = inbox.messages
        .map((m, i) => ({ m, i }))
        .filter(({ m }) => m.readAt !== null)
        .sort((a, b) => a.m.sentAt.localeCompare(b.m.sentAt));

      const toRemove = inbox.messages.length - INBOX_CAP;
      const removeIndices = new Set(
        readMessages.slice(0, toRemove).map(({ i }) => i),
      );

      if (removeIndices.size < toRemove) {
        // Not enough read messages to evict — also evict oldest unread
        const unread = inbox.messages
          .map((m, i) => ({ m, i }))
          .filter(({ i }) => !removeIndices.has(i))
          .sort((a, b) => a.m.sentAt.localeCompare(b.m.sentAt));
        for (const { i } of unread) {
          if (removeIndices.size >= toRemove) break;
          removeIndices.add(i);
        }
      }

      inbox.messages = inbox.messages.filter((_, i) => !removeIndices.has(i));
    }

    await writeInbox(email, inbox);
  });
}

export async function findMessage(email: string, messageId: string): Promise<DirectMessage | null> {
  const inbox = await readInbox(email);
  return inbox.messages.find(m => m.id === messageId) || null;
}

export async function markRead(email: string, messageId: string): Promise<DirectMessage | null> {
  const dir = getDmDir(email);
  await ensureDmDir(email);
  return withSpecLock(dir, async () => {
    const inbox = await readInbox(email);
    const msg = inbox.messages.find(m => m.id === messageId);
    if (!msg) return null;
    if (!msg.readAt) {
      msg.readAt = new Date().toISOString();
      await writeInbox(email, inbox);
    }
    return msg;
  });
}

export async function noteThread(email: string, threadId: string): Promise<boolean> {
  const dir = getDmDir(email);
  await ensureDmDir(email);
  return withSpecLock(dir, async () => {
    const inbox = await readInbox(email);
    let found = false;
    for (const m of inbox.messages) {
      if (m.threadId === threadId && !m.isSender) {
        const now = new Date().toISOString();
        m.notedAt = now;
        if (!m.readAt) m.readAt = now;
        found = true;
      }
    }
    if (found) await writeInbox(email, inbox);
    return found;
  });
}

export async function deleteMessage(email: string, messageId: string): Promise<boolean> {
  const dir = getDmDir(email);
  await ensureDmDir(email);
  return withSpecLock(dir, async () => {
    const inbox = await readInbox(email);
    const idx = inbox.messages.findIndex(m => m.id === messageId);
    if (idx === -1) return false;
    inbox.messages.splice(idx, 1);
    await writeInbox(email, inbox);
    return true;
  });
}
