/**
 * OAuth 2.0 Dynamic Client Registration store (RFC 7591).
 *
 * Persists one record per DCR registration: client_id, client_name, the
 * `redirect_uris` the client committed to, and metadata needed to audit
 * later. DCR is unauthenticated per §3.1 — we don't know who owns a
 * registration at DCR time. The userId binding happens at /oauth/authorize,
 * when the user federates and the consent step ties (user, client_id)
 * together through the minted auth code → device chain.
 *
 * Durability: file-backed under getDataDir()/oauth-clients.json, locked via
 * withSpecLock for every mutation. Durable across restarts — a Cowork client
 * registered last week must still redeem at /authorize after a server
 * bounce.
 *
 * Global cap: MAX_CLIENTS bounds total memory/storage footprint even if the
 * rate limiter is bypassed. At cap, oldest-unused is evicted before a new
 * registration is accepted.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { withSpecLock } from '../utils/file-lock.js';
import { getDataDir } from './spec-store.js';

const MAX_CLIENTS = 10_000;

/**
 * Never-authorized registrations (lastUsedAt === createdAt, i.e. no
 * successful /authorize or /token ever touched them) are litter: DCR is
 * unauthenticated, so probing tools, aborted connector setups, and
 * verification curls all leave one behind. Purged once older than this TTL.
 * 7 days comfortably exceeds any legitimate register→authorize gap, which
 * is normally seconds.
 */
const NEVER_AUTHORIZED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: 'none';
  grantTypes: string[];
  responseTypes: string[];
  createdAt: string;
  createdIp?: string;
  /**
   * Updated every time the client_id is used in a successful /authorize or
   * /token exchange. Drives the oldest-unused-first eviction when we hit
   * MAX_CLIENTS.
   */
  lastUsedAt: string;
}

interface OAuthClientStoreFile {
  clients: OAuthClientRecord[];
}

function getClientsDir(): string {
  return path.join(getDataDir(), 'oauth-clients');
}

function getStorePath(): string {
  return path.join(getClientsDir(), 'clients.json');
}

async function readFile(): Promise<OAuthClientStoreFile> {
  try {
    const data = await fs.readFile(getStorePath(), 'utf-8');
    return JSON.parse(data) as OAuthClientStoreFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { clients: [] };
    throw err;
  }
}

async function writeFile(file: OAuthClientStoreFile): Promise<void> {
  await fs.mkdir(getClientsDir(), { recursive: true });
  await fs.writeFile(getStorePath(), JSON.stringify(file, null, 2));
}

function generateClientId(): string {
  return `cli_${randomBytes(24).toString('base64url')}`;
}

/**
 * Drop never-authorized registrations past the TTL. Mutates `file` in place
 * and returns how many were removed. Callers must hold the store lock.
 */
function dropExpiredNeverAuthorized(file: OAuthClientStoreFile, nowMs: number, ttlMs: number): number {
  const before = file.clients.length;
  file.clients = file.clients.filter(c => {
    const neverAuthorized = c.lastUsedAt === c.createdAt;
    if (!neverAuthorized) return true;
    return nowMs - new Date(c.createdAt).getTime() < ttlMs;
  });
  return before - file.clients.length;
}

/**
 * Standalone sweep (used at server startup). Registration also sweeps
 * inline, so this mainly clears backlog after a deploy that adds the TTL
 * or a long quiet period with no new registrations.
 */
export async function purgeNeverAuthorizedClients(ttlMs: number = NEVER_AUTHORIZED_TTL_MS): Promise<number> {
  return withSpecLock(getClientsDir(), async () => {
    const file = await readFile();
    const purged = dropExpiredNeverAuthorized(file, Date.now(), ttlMs);
    if (purged > 0) {
      await writeFile(file);
      console.log(`[oauth-clients] purged ${purged} never-authorized registration(s) older than ${Math.round(ttlMs / 86_400_000)}d`);
    }
    return purged;
  });
}

export async function registerClient(input: {
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  createdIp?: string;
}): Promise<OAuthClientRecord> {
  return withSpecLock(getClientsDir(), async () => {
    const file = await readFile();
    // Sweep expired never-authorized litter on every registration — the
    // same event that creates it. Runs before the cap check so stale
    // registrations can't crowd out live ones via eviction.
    const purged = dropExpiredNeverAuthorized(file, Date.now(), NEVER_AUTHORIZED_TTL_MS);
    if (purged > 0) {
      console.log(`[oauth-clients] purged ${purged} never-authorized registration(s) older than 7d`);
    }
    if (file.clients.length >= MAX_CLIENTS) {
      // Evict oldest-unused. Defense-in-depth against unbounded DCR growth.
      file.clients.sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
      file.clients.shift();
    }
    const now = new Date().toISOString();
    const record: OAuthClientRecord = {
      clientId: generateClientId(),
      clientName: input.clientName,
      redirectUris: input.redirectUris,
      tokenEndpointAuthMethod: 'none',
      grantTypes: input.grantTypes,
      responseTypes: input.responseTypes,
      createdAt: now,
      createdIp: input.createdIp,
      lastUsedAt: now,
    };
    file.clients.push(record);
    await writeFile(file);
    return record;
  });
}

export async function findClient(clientId: string): Promise<OAuthClientRecord | null> {
  const file = await readFile();
  return file.clients.find(c => c.clientId === clientId) ?? null;
}

/**
 * Bump lastUsedAt — called on successful /authorize or /token exchange so
 * that popular clients sort to the top of the list and inactive ones are
 * first in line for eviction.
 */
export async function touchClient(clientId: string): Promise<void> {
  return withSpecLock(getClientsDir(), async () => {
    const file = await readFile();
    const client = file.clients.find(c => c.clientId === clientId);
    if (!client) return;
    client.lastUsedAt = new Date().toISOString();
    await writeFile(file);
  });
}

export async function _resetClientsForTests(): Promise<void> {
  try {
    await fs.rm(getStorePath(), { force: true });
  } catch { /* noop */ }
}

export const _internals = { MAX_CLIENTS, NEVER_AUTHORIZED_TTL_MS };
