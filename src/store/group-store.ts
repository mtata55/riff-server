import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './spec-store.js';
import { withSpecLock } from '../utils/file-lock.js';
import type { Group, GroupMessage } from '../models/types.js';

const MESSAGE_CAP = 1000;
const MESSAGE_CAP_WARN = 900;

function getGroupsRoot(): string {
  return path.join(getDataDir(), 'groups');
}

function getGroupDir(groupId: string): string {
  return path.join(getGroupsRoot(), groupId);
}

export async function ensureGroupDir(groupId: string): Promise<void> {
  const dir = getGroupDir(groupId);
  await fs.mkdir(dir, { recursive: true });
}

// --- Meta (Group + Members + Read Watermarks) ---

export async function readMeta(groupId: string): Promise<Group | null> {
  const metaPath = path.join(getGroupDir(groupId), 'meta.json');
  try {
    const data = await fs.readFile(metaPath, 'utf-8');
    return JSON.parse(data) as Group;
  } catch {
    return null;
  }
}

export async function writeMeta(groupId: string, group: Group): Promise<void> {
  await ensureGroupDir(groupId);
  const metaPath = path.join(getGroupDir(groupId), 'meta.json');
  await fs.writeFile(metaPath, JSON.stringify(group, null, 2));
}

export async function updateMeta(groupId: string, updater: (group: Group) => Group | Promise<Group>): Promise<Group> {
  const dir = getGroupDir(groupId);
  await ensureGroupDir(groupId);
  return withSpecLock(dir, async () => {
    const group = await readMeta(groupId);
    if (!group) throw new Error(`Group not found: ${groupId}`);
    const updated = await updater(group);
    await writeMeta(groupId, updated);
    return updated;
  });
}

// --- Messages (Shared Store, Ring Buffer) ---

export async function readMessages(groupId: string): Promise<GroupMessage[]> {
  const msgPath = path.join(getGroupDir(groupId), 'messages.json');
  try {
    const data = await fs.readFile(msgPath, 'utf-8');
    return JSON.parse(data) as GroupMessage[];
  } catch {
    return [];
  }
}

async function writeMessages(groupId: string, messages: GroupMessage[]): Promise<void> {
  await ensureGroupDir(groupId);
  const msgPath = path.join(getGroupDir(groupId), 'messages.json');
  await fs.writeFile(msgPath, JSON.stringify(messages, null, 2));
}

export async function appendMessage(groupId: string, message: GroupMessage): Promise<void> {
  const dir = getGroupDir(groupId);
  await ensureGroupDir(groupId);
  await withSpecLock(dir, async () => {
    const messages = await readMessages(groupId);
    messages.push(message);

    // Ring buffer: evict oldest when over cap
    if (messages.length > MESSAGE_CAP) {
      if (messages.length > MESSAGE_CAP_WARN) {
        // Log warning at 900 (informational, not blocking)
      }
      const overage = messages.length - MESSAGE_CAP;
      messages.splice(0, overage);
    }

    await writeMessages(groupId, messages);
  });
}

// --- Index (email → groupId[]) ---

function getIndexPath(): string {
  return path.join(getGroupsRoot(), 'index.json');
}

export async function readIndex(): Promise<Record<string, string[]>> {
  try {
    const data = await fs.readFile(getIndexPath(), 'utf-8');
    return JSON.parse(data) as Record<string, string[]>;
  } catch {
    return {};
  }
}

async function writeIndex(index: Record<string, string[]>): Promise<void> {
  const root = getGroupsRoot();
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(getIndexPath(), JSON.stringify(index, null, 2));
}

export async function addToIndex(email: string, groupId: string): Promise<void> {
  const root = getGroupsRoot();
  await fs.mkdir(root, { recursive: true });
  await withSpecLock(root, async () => {
    const index = await readIndex();
    const canonical = email.toLowerCase().trim();
    if (!index[canonical]) {
      index[canonical] = [];
    }
    if (!index[canonical].includes(groupId)) {
      index[canonical].push(groupId);
    }
    await writeIndex(index);
  });
}

export async function removeFromIndex(email: string, groupId: string): Promise<void> {
  const root = getGroupsRoot();
  await fs.mkdir(root, { recursive: true });
  await withSpecLock(root, async () => {
    const index = await readIndex();
    const canonical = email.toLowerCase().trim();
    if (index[canonical]) {
      index[canonical] = index[canonical].filter(id => id !== groupId);
      if (index[canonical].length === 0) {
        delete index[canonical];
      }
    }
    await writeIndex(index);
  });
}

export async function getGroupsForEmail(email: string): Promise<string[]> {
  const index = await readIndex();
  return index[email.toLowerCase().trim()] || [];
}
