import fs from 'node:fs/promises';
import path from 'node:path';
import { getDataDir } from './spec-store.js';
import { withSpecLock } from '../utils/file-lock.js';
import type { NotificationPreferences } from '../models/types.js';
import { DEFAULT_NOTIFICATION_PREFERENCES } from '../models/types.js';

function getUsersDir(): string {
  return path.join(getDataDir(), 'users');
}

function getPrefsPath(): string {
  return path.join(getUsersDir(), 'preferences.json');
}

type PrefsFile = Record<string, Partial<NotificationPreferences>>;

async function readPrefsFile(): Promise<PrefsFile> {
  try {
    const data = await fs.readFile(getPrefsPath(), 'utf-8');
    return JSON.parse(data) as PrefsFile;
  } catch {
    return {};
  }
}

async function writePrefsFile(prefs: PrefsFile): Promise<void> {
  await fs.mkdir(getUsersDir(), { recursive: true });
  await fs.writeFile(getPrefsPath(), JSON.stringify(prefs, null, 2));
}

/** Get merged preferences for a user (stored prefs + defaults for missing keys). */
export async function getPreferences(email: string): Promise<NotificationPreferences> {
  const canonical = email.toLowerCase().trim();
  const all = await readPrefsFile();
  const stored = all[canonical] || {};
  return { ...DEFAULT_NOTIFICATION_PREFERENCES, ...stored };
}

/** Partial update — only overwrites provided keys. Returns merged result. */
export async function updatePreferences(
  email: string,
  update: Partial<NotificationPreferences>,
): Promise<NotificationPreferences> {
  const canonical = email.toLowerCase().trim();
  let result: NotificationPreferences = DEFAULT_NOTIFICATION_PREFERENCES;

  await withSpecLock(getUsersDir(), async () => {
    const all = await readPrefsFile();
    const existing = all[canonical] || {};
    const merged = { ...existing, ...update };
    all[canonical] = merged;
    await writePrefsFile(all);
    result = { ...DEFAULT_NOTIFICATION_PREFERENCES, ...merged };
  });

  return result;
}
