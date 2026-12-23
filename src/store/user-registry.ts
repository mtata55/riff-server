import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './spec-store.js';
import { withSpecLock } from '../utils/file-lock.js';
import type { UserRegistry, UserRegistryEntry } from '../models/types.js';

function getUsersDir(): string {
  return path.join(getDataDir(), 'users');
}

function getRegistryPath(): string {
  return path.join(getUsersDir(), 'registry.json');
}

export async function ensureUsersDir(): Promise<void> {
  await fs.mkdir(getUsersDir(), { recursive: true });
}

export async function readRegistry(): Promise<UserRegistry> {
  try {
    const data = await fs.readFile(getRegistryPath(), 'utf-8');
    return JSON.parse(data) as UserRegistry;
  } catch {
    return { users: [] };
  }
}

async function writeRegistry(registry: UserRegistry): Promise<void> {
  await ensureUsersDir();
  await fs.writeFile(getRegistryPath(), JSON.stringify(registry, null, 2));
}

export async function upsertUser(email: string, displayName?: string): Promise<void> {
  const canonical = email.toLowerCase().trim();
  await ensureUsersDir();
  await withSpecLock(getUsersDir(), async () => {
    const registry = await readRegistry();
    const existing = registry.users.find(u => u.email === canonical);
    if (existing) {
      existing.lastSeen = new Date().toISOString();
      if (displayName) existing.displayName = displayName;
    } else {
      registry.users.push({
        email: canonical,
        displayName: displayName || canonical,
        lastSeen: new Date().toISOString(),
      });
    }
    await writeRegistry(registry);
  });
}

export async function lookupUsers(query: string, limit: number = 5): Promise<UserRegistryEntry[]> {
  const registry = await readRegistry();
  const q = query.toLowerCase();
  return registry.users
    .filter(u => u.email.toLowerCase().startsWith(q) || u.displayName.toLowerCase().includes(q))
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
    .slice(0, limit);
}

export async function hasUser(email: string): Promise<boolean> {
  const canonical = email.toLowerCase().trim();
  const registry = await readRegistry();
  return registry.users.some(u => u.email === canonical);
}

export async function getUser(email: string): Promise<UserRegistryEntry | null> {
  const canonical = email.toLowerCase().trim();
  const registry = await readRegistry();
  return registry.users.find(u => u.email === canonical) || null;
}
