/**
 * Token store — refresh-token + device records.
 *
 * This is the server-side counterpart to the client's keychain entry. Every
 * device authorisation produces one record here, keyed on a randomly
 * generated deviceId. The refresh token itself is hashed (sha256) before
 * storage; the plaintext value is shown to the client exactly once at
 * issuance and then discarded.
 *
 * Rotation policy (RFC 6749 §10.4): every successful refresh produces a NEW
 * refresh token, the old hash is overwritten. If a refresh request arrives
 * with a stale hash, that's a replay attempt — we revoke the entire device
 * record and the user has to re-auth. The token-store is also where audit
 * entries get the deviceId/userId binding from.
 *
 * Concurrency: the file is locked via withSpecLock for every mutation. The
 * client side will hold its own keychain lock during a refresh round-trip
 * (Phase 3) so two parallel proxy processes can't both rotate the same token
 * and cause family-revocation.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { withSpecLock } from '../utils/file-lock.js';
import { getDataDir } from './spec-store.js';
import type { Scope } from '../auth/scopes.js';

/**
 * Inactivity window, not an absolute lifetime. Each successful rotation
 * slides `expiresAt` forward, so an actively-used device stays signed in and
 * only a device idle for this many days expires. Rotation + replay-revocation
 * (below) remain the theft defence. Previously this was absolute-from-issuance,
 * which logged out daily users every 90 days with a misleading error.
 */
const REFRESH_TOKEN_TTL_DAYS = 90;

export interface DeviceRecord {
  deviceId: string;
  userId: string;
  /** sha256(refreshToken) hex. Plaintext is never stored. */
  refreshTokenHash: string;
  scopes: Scope[];
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** Free-form: machine name, user agent, etc. — set at issuance. */
  label?: string;
}

interface TokenStoreFile {
  devices: DeviceRecord[];
}

function getTokensDir(): string {
  return path.join(getDataDir(), 'tokens');
}

function getStorePath(): string {
  return path.join(getTokensDir(), 'devices.json');
}

async function readFile(): Promise<TokenStoreFile> {
  try {
    const data = await fs.readFile(getStorePath(), 'utf-8');
    return JSON.parse(data) as TokenStoreFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { devices: [] };
    throw err;
  }
}

async function writeFile(file: TokenStoreFile): Promise<void> {
  await fs.mkdir(getTokensDir(), { recursive: true });
  await fs.writeFile(getStorePath(), JSON.stringify(file, null, 2));
}

export function hashRefreshToken(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

export function generateRefreshToken(): string {
  // 32 bytes of entropy, base64url. Prefix is purely cosmetic so it's grep-able
  // in logs as something the operator should treat as sensitive.
  return `rrt_${randomBytes(32).toString('base64url')}`;
}

export interface IssueResult {
  device: DeviceRecord;
  /** The plaintext refresh token. Shown to the client exactly once. */
  refreshToken: string;
}

/**
 * Mint a fresh device record + refresh token for a user. Used by the device
 * authorization grant after the browser federation completes, and by the
 * loopback flow.
 */
export async function issueDevice(input: {
  userId: string;
  scopes: Scope[];
  label?: string;
}): Promise<IssueResult> {
  return withSpecLock(getTokensDir(), async () => {
    const file = await readFile();
    const refreshToken = generateRefreshToken();
    const now = new Date();
    const device: DeviceRecord = {
      deviceId: `dev_${randomUUID()}`,
      userId: input.userId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      scopes: input.scopes,
      createdAt: now.toISOString(),
      lastUsedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      revokedAt: null,
      ...(input.label ? { label: input.label } : {}),
    };
    file.devices.push(device);
    await writeFile(file);
    return { device, refreshToken };
  });
}

export type RotateOutcome =
  | { ok: true; device: DeviceRecord; refreshToken: string }
  | { ok: false; reason: 'unknown_device' | 'revoked' | 'expired' | 'replay' };

/**
 * Atomically validate the presented refresh token, mint a new one, and
 * overwrite the stored hash. Replay (the same refresh token presented twice)
 * triggers immediate revocation of the device.
 */
export async function rotateRefreshToken(deviceIdOrNull: string | null, presentedToken: string): Promise<RotateOutcome> {
  return withSpecLock(getTokensDir(), async () => {
    const file = await readFile();
    const presentedHash = hashRefreshToken(presentedToken);

    // deviceId is optional. The CLI proxy sends it (it retains the device_id
    // from the initial exchange); standards-compliant OAuth clients like
    // Claude.ai / Cowork's remote-MCP connector don't (RFC 6749 §6 only
    // requires grant_type + refresh_token). When deviceId is absent, locate
    // the device by refresh-token hash alone.
    //
    // Note: looking up by hash is safe because hashes are 32-byte sha256 and
    // each refresh-token rotation produces a new hash — finding a device
    // whose current hash matches the presented token is itself the proof
    // that the caller holds the correct refresh token.
    const device = deviceIdOrNull
      ? file.devices.find(d => d.deviceId === deviceIdOrNull)
      : file.devices.find(d => d.refreshTokenHash === presentedHash);

    if (!device) return { ok: false, reason: 'unknown_device' as const };
    if (device.revokedAt) return { ok: false, reason: 'revoked' as const };
    if (new Date(device.expiresAt).getTime() < Date.now()) {
      return { ok: false, reason: 'expired' as const };
    }
    if (presentedHash !== device.refreshTokenHash) {
      // Replay — the caller supplied a deviceId but the token doesn't match
      // the current hash. Revoke the device. Replay detection only fires on
      // the deviceId-supplied path because the hash-only lookup above
      // already guarantees match by construction.
      device.revokedAt = new Date().toISOString();
      await writeFile(file);
      return { ok: false, reason: 'replay' as const };
    }
    const newToken = generateRefreshToken();
    const now = new Date();
    device.refreshTokenHash = hashRefreshToken(newToken);
    device.lastUsedAt = now.toISOString();
    device.expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file);
    return { ok: true, device, refreshToken: newToken };
  });
}

export async function revokeDevice(deviceId: string): Promise<boolean> {
  return withSpecLock(getTokensDir(), async () => {
    const file = await readFile();
    const device = file.devices.find(d => d.deviceId === deviceId);
    if (!device || device.revokedAt) return false;
    device.revokedAt = new Date().toISOString();
    await writeFile(file);
    return true;
  });
}

export async function findDevice(deviceId: string): Promise<DeviceRecord | null> {
  const file = await readFile();
  return file.devices.find(d => d.deviceId === deviceId) ?? null;
}

export async function listUserDevices(userId: string): Promise<DeviceRecord[]> {
  const file = await readFile();
  return file.devices.filter(d => d.userId === userId);
}

/**
 * Cheap server-side check used by the auth middleware: is this device still
 * authorised? An access token can be valid (within its 15-min TTL) but the
 * device may have been revoked since issuance — we want the next request to
 * fail in that case. Skipping this check would mean a stolen access token
 * stays usable for up to 15 minutes after revocation. Acceptable trade-off
 * but worth knowing.
 */
export async function isDeviceActive(deviceId: string): Promise<boolean> {
  const device = await findDevice(deviceId);
  if (!device) return false;
  if (device.revokedAt) return false;
  if (new Date(device.expiresAt).getTime() < Date.now()) return false;
  return true;
}

export const REFRESH_TOKEN_TTL_DAYS_CONST = REFRESH_TOKEN_TTL_DAYS;
