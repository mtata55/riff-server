import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { SpecMeta, DiscussionsData } from '../models/types.js';

const OLD_DATA_DIR = path.join(os.homedir(), '.spec-collab');
const NEW_DATA_DIR = path.join(os.homedir(), '.riff');

// Accept RIFF_DATA_DIR first, then legacy SPEC_COLLAB_DATA_DIR, then new default
const dataDir = process.env.RIFF_DATA_DIR || process.env.SPEC_COLLAB_DATA_DIR || NEW_DATA_DIR;

export function getDataDir(): string {
  return dataDir;
}

/**
 * Reject specIds that contain anything other than [A-Za-z0-9_-]. This is the
 * defense-in-depth layer for security audit finding #2 — every REST route that
 * takes :specId eventually calls a store function that calls getSpecDir, so
 * validating here catches any caller that forgot to validate at the schema
 * level (the schemas in models/schemas.ts also enforce this, but not every
 * route uses a schema — some pull the param directly from req.params and
 * pass it straight through).
 *
 * The allowed character set is the union of what src/utils/id.ts generateSpecId
 * can emit: lowercase alphanumerics + hyphens from the slug, plus nanoid(4)'s
 * [A-Za-z0-9_-] alphabet. Cap at 100 chars as a small safety margin over the
 * ~45 char max a legit ID can reach.
 */
const SPEC_ID_RE = /^[A-Za-z0-9_-]+$/;

function assertValidSpecId(specId: string): void {
  if (typeof specId !== 'string' || specId.length === 0 || specId.length > 100 || !SPEC_ID_RE.test(specId)) {
    throw new Error(`Invalid spec ID: ${JSON.stringify(specId)}`);
  }
}

export function getSpecDir(specId: string): string {
  assertValidSpecId(specId);
  return path.join(dataDir, 'specs', specId);
}

/**
 * Migrate ~/.spec-collab → ~/.riff if the old dir exists and the new one doesn't.
 * Only runs when using the default data dir (not a custom env var override).
 */
async function migrateDataDir(): Promise<void> {
  // Only auto-migrate when using the default path
  if (dataDir !== NEW_DATA_DIR) return;

  try {
    const oldExists = fsSync.existsSync(OLD_DATA_DIR);
    const newExists = fsSync.existsSync(NEW_DATA_DIR);

    if (oldExists && !newExists) {
      await fs.rename(OLD_DATA_DIR, NEW_DATA_DIR);
      console.log(`Migrated data: ~/.spec-collab → ~/.riff`);
    }
  } catch (err) {
    // rename fails cross-device; fall back to symlink
    try {
      await fs.symlink(OLD_DATA_DIR, NEW_DATA_DIR);
      console.log(`Linked data: ~/.riff → ~/.spec-collab (cross-device)`);
    } catch {
      console.error(`Migration failed: could not move ~/.spec-collab to ~/.riff. Set RIFF_DATA_DIR to configure manually.`);
    }
  }
}

export async function ensureDataDir(): Promise<void> {
  await migrateDataDir();
  await fs.mkdir(path.join(dataDir, 'specs'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'dms'), { recursive: true });
  await fs.mkdir(path.join(dataDir, 'users'), { recursive: true });
  await migrateSpecAccessControl();
}

/**
 * Access-control migration (security audit finding #3): iterate all specs and
 * trigger the backfill path in readMeta. This runs once on startup — after
 * the first pass every spec has its participant emails and createdByEmail
 * materialized on disk, so subsequent reads are cheap.
 *
 * Specs where the lookup fails (no emails.json entry, or the entry doesn't
 * cover all participants) end up with `email: null`. The access-control
 * middleware will reject non-dev requests to those specs until an operator
 * edits meta.json manually to add the missing emails.
 */
async function migrateSpecAccessControl(): Promise<void> {
  let migrated = 0;
  let orphaned = 0;
  try {
    const specIds = await listSpecs();
    for (const specId of specIds) {
      try {
        const meta = await readMeta(specId);
        const hasAnyMissing =
          meta.createdByEmail === null ||
          meta.participants.some(p => p.email === null);
        if (hasAnyMissing) orphaned++;
        migrated++;
      } catch {
        // skip broken specs
      }
    }
    if (migrated > 0) {
      console.log(`[migrate] spec-access-control: ${migrated} specs scanned, ${orphaned} have participants without email (manual backfill required)`);
    }
  } catch (err) {
    console.warn(`[migrate] spec-access-control failed: ${(err as Error).message}`);
  }
}

export async function createSpecDir(specId: string): Promise<void> {
  const specDir = getSpecDir(specId);
  await fs.mkdir(path.join(specDir, 'versions'), { recursive: true });
  await fs.mkdir(path.join(specDir, 'finalized'), { recursive: true });
}

export async function readMeta(specId: string): Promise<SpecMeta> {
  const filePath = path.join(getSpecDir(specId), 'meta.json');
  const data = await fs.readFile(filePath, 'utf-8');
  const meta = JSON.parse(data) as SpecMeta;
  // Backfill fields added after initial release
  if (!meta.updatedAt) {
    // Derive from most recent participant activity, falling back to createdAt
    const latest = meta.participants.reduce((max, p) => p.lastActiveAt > max ? p.lastActiveAt : max, meta.createdAt);
    meta.updatedAt = latest;
  }
  if (!meta.createdBy) meta.createdBy = meta.participants[0]?.name ?? 'unknown';

  // Access-control migration (security audit finding #3): backfill participant
  // emails and createdByEmail from the separate emails.json file on first
  // read after upgrade. After this runs, meta.json carries the data itself
  // and emails.json becomes redundant (but is kept for compatibility).
  //
  // An `undefined` value means the field has never been populated and we
  // should try to backfill. A `null` value means the migration has already
  // run and the lookup yielded nothing — don't keep trying.
  const needsBackfill =
    meta.createdByEmail === undefined ||
    meta.participants.some(p => p.email === undefined);
  if (needsBackfill) {
    const emailMap = await readEmails(specId);
    let changed = false;
    for (const p of meta.participants) {
      if (p.email === undefined) {
        p.email = emailMap[p.name] ?? null;
        changed = true;
      }
    }
    if (meta.createdByEmail === undefined) {
      meta.createdByEmail = emailMap[meta.createdBy] ?? null;
      changed = true;
    }
    if (changed) {
      try {
        // Preserve updatedAt — the migration is a metadata backfill, not a
        // real edit, so it should not bump the "last activity" timestamp.
        const preservedUpdatedAt = meta.updatedAt;
        await fs.writeFile(filePath, JSON.stringify(meta, null, 2));
        meta.updatedAt = preservedUpdatedAt;
      } catch (err) {
        // Non-fatal: the in-memory meta is still correct for this request,
        // and the next read will try again. Log for visibility.
        console.warn(`[migrate] spec ${specId}: could not write backfilled meta: ${(err as Error).message}`);
      }
    }
  }

  return meta;
}

export async function writeMeta(specId: string, meta: SpecMeta): Promise<void> {
  meta.updatedAt = new Date().toISOString();
  const filePath = path.join(getSpecDir(specId), 'meta.json');
  await fs.writeFile(filePath, JSON.stringify(meta, null, 2));
}

export async function readContent(specId: string): Promise<string> {
  const filePath = path.join(getSpecDir(specId), 'content.md');
  try {
    return await fs.readFile(filePath, 'utf-8');
  } catch {
    return '';
  }
}

export async function writeContent(specId: string, markdown: string): Promise<void> {
  const filePath = path.join(getSpecDir(specId), 'content.md');
  await fs.writeFile(filePath, markdown);
}

export async function readEmails(specId: string): Promise<Record<string, string>> {
  const filePath = path.join(getSpecDir(specId), 'emails.json');
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data) as Record<string, string>;
  } catch {
    return {};
  }
}

export async function writeEmails(specId: string, emails: Record<string, string>): Promise<void> {
  const filePath = path.join(getSpecDir(specId), 'emails.json');
  await fs.writeFile(filePath, JSON.stringify(emails, null, 2));
}

export async function readDiscussions(specId: string): Promise<DiscussionsData> {
  const filePath = path.join(getSpecDir(specId), 'discussions.json');
  try {
    const data = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(data) as DiscussionsData;
  } catch {
    return { discussions: [] };
  }
}

export async function writeDiscussions(specId: string, data: DiscussionsData): Promise<void> {
  const filePath = path.join(getSpecDir(specId), 'discussions.json');
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
}

export async function listSpecs(): Promise<string[]> {
  const specsDir = path.join(dataDir, 'specs');
  try {
    const entries = await fs.readdir(specsDir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name);
  } catch {
    return [];
  }
}

export async function specExists(specId: string): Promise<boolean> {
  try {
    await fs.access(path.join(getSpecDir(specId), 'meta.json'));
    return true;
  } catch {
    return false;
  }
}

export async function getDataDirSize(): Promise<number> {
  let totalSize = 0;

  async function walkDir(dir: string): Promise<void> {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walkDir(fullPath);
        } else if (entry.isFile()) {
          const stat = await fs.stat(fullPath);
          totalSize += stat.size;
        }
      }
    } catch {
      // Directory might not exist yet
    }
  }

  await walkDir(dataDir);
  return totalSize;
}
