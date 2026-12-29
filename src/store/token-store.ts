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
 * refresh token; the old hash moves to a bounded history. If a refresh
 * request presents a hash from that history (outside a short retry grace),
 * that's a replay — we revoke the device and the user has to re-auth. The token-store is also where audit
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

/**
 * Replay detection (gap G1). Each rotation keeps the replaced hash, so a token
 * presented after it was rotated out is recognised as a replay on BOTH paths:
 * with device_id (CLI proxy) and hash-only (claude.ai / ChatGPT, which follow
 * RFC 6749 §6 and send no device_id). 50 rotations ≈ 12 hours of 15-minute
 * refreshes; older stolen tokens are simply unknown.
 */
const MAX_PREVIOUS_HASHES = 50;
/**
 * Hash-only path only (claude.ai / ChatGPT): a vendor backend that lost the
 * response to a successful refresh may retry with the same token. Within this
 * window that is a benign retry: rejected, device not revoked. Cost: a thief
 * who refreshes first and is followed by the real client within this window
 * goes undetected that once.
 */
export const REPLAY_GRACE_MS = 30_000;

export interface DeviceRecord {
  authVersion?: number;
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
  /** Hashes this device's refresh token had before, newest last. */
  previousRefreshTokenHashes?: Array<{ hash: string; rotatedAt: string }>;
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
  const tmp = getStorePath() + '.' + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(file, null, 2), {mode:0o600});
  await fs.rename(tmp, getStorePath());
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
  authVersion?: number;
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
      authVersion: input.authVersion,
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
  | { ok: false; reason: 'unknown_device' | 'revoked' | 'expired' | 'stale_retry'; device?: DeviceRecord }
  | { ok: false; reason: 'replay'; device: DeviceRecord };

function findByPreviousHash(devices: DeviceRecord[], hash: string): { device: DeviceRecord; rotatedAt: string } | null {
  for (const d of devices) {
    const prev = d.previousRefreshTokenHashes?.find(p => p.hash === hash);
    if (prev) return { device: d, rotatedAt: prev.rotatedAt };
  }
  return null;
}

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
    let device = deviceIdOrNull
      ? file.devices.find(d => d.deviceId === deviceIdOrNull)
      : file.devices.find(d => d.refreshTokenHash === presentedHash);

    if (deviceIdOrNull && device && device.refreshTokenHash !== presentedHash) {
      // device_id given but the token isn't its current one. Only a token this
      // device actually had before counts as replay; anything else is just an
      // invalid token. (Revoking on any mismatch let anyone who knew a
      // deviceId, which access tokens carry, sign that device out.)
      const prev = device.previousRefreshTokenHashes?.find(p => p.hash === presentedHash);
      if (!prev) return { ok: false, reason: 'unknown_device' as const };
      // No grace here: the CLI holds a keychain lock across a refresh and
      // never retries with a spent token.
      return handleReplay(device, prev.rotatedAt, false);
    }

    if (!device) {
      // Hash-only path: not a current token. Was it one of a device's
      // earlier tokens? Then someone is replaying it (gap G1).
      const match = findByPreviousHash(file.devices, presentedHash);
      if (!match) return { ok: false, reason: 'unknown_device' as const };
      if (deviceIdOrNull && match.device.deviceId !== deviceIdOrNull) {
        return { ok: false, reason: 'unknown_device' as const };
      }
      device = match.device;
      return handleReplay(device, match.rotatedAt, true);
    }

    if (device.revokedAt) return { ok: false, reason: 'revoked' as const, device };
    if (new Date(device.expiresAt).getTime() < Date.now()) {
      return { ok: false, reason: 'expired' as const, device };
    }

    async function handleReplay(d: DeviceRecord, rotatedAt: string, allowGrace: boolean): Promise<RotateOutcome> {
      if (d.revokedAt) return { ok: false, reason: 'revoked', device: d };
      if (allowGrace && Date.now() - new Date(rotatedAt).getTime() < REPLAY_GRACE_MS) {
        return { ok: false, reason: 'stale_retry', device: d };
      }
      d.revokedAt = new Date().toISOString();
      await writeFile(file);
      return { ok: false, reason: 'replay', device: d };
    }

    const newToken = generateRefreshToken();
    const now = new Date();
    const previous = device.previousRefreshTokenHashes ?? [];
    previous.push({ hash: device.refreshTokenHash, rotatedAt: now.toISOString() });
    device.previousRefreshTokenHashes = previous.slice(-MAX_PREVIOUS_HASHES);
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
export async function isDeviceActive(deviceId: string, authVersion?:number): Promise<boolean> {
  const device = await findDevice(deviceId);
  if (!device) return false;
  if (device.revokedAt || device.authVersion !== authVersion) return false;
  if (new Date(device.expiresAt).getTime() < Date.now()) return false;
  return true;
}

export const REFRESH_TOKEN_TTL_DAYS_CONST = REFRESH_TOKEN_TTL_DAYS;

export async function assertUnusedRefreshHash(hash:string) {
  const {devices} = await readFile();
  if (devices.some(d=>d.refreshTokenHash === hash || d.previousRefreshTokenHashes?.some(h=>h.hash === hash))) {
    throw Error('Device already registered');
  }
}

// Serialize the current-hash check and signing with rotation and revocation.
export async function finishJoinDevice<T>(input: {
  deviceId:string; userId:string; refreshTokenHash:string; scopes:Scope[];
  createdAt:string; completed:boolean;
}, sign:(device:DeviceRecord)=>Promise<T>) {
  return withSpecLock(getTokensDir(), async () => {
    const file = await readFile();
    let device = file.devices.find(d => d.deviceId === input.deviceId);
    if (!device) {
      if (input.completed || file.devices.some(d => d.refreshTokenHash === input.refreshTokenHash ||
          d.previousRefreshTokenHashes?.some(h => h.hash === input.refreshTokenHash))) throw Error('Invalid device');
      const {completed, ...fields} = input;
      device = {...fields, lastUsedAt:input.createdAt, revokedAt:null, label:'CLI join',
        expiresAt:new Date(Date.parse(input.createdAt) + REFRESH_TOKEN_TTL_DAYS * 86400000).toISOString()};
      file.devices.push(device);
      await writeFile(file);
    }
    if (device.userId !== input.userId || device.refreshTokenHash !== input.refreshTokenHash ||
        device.revokedAt || !(Date.parse(device.expiresAt) > Date.now())) throw Error('Inactive device');
    return sign(device);
  });
}
