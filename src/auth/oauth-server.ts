/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) + token endpoints.
 *
 * The device flow:
 *
 *   1. Client POSTs /oauth/device → server returns
 *      {device_code, user_code, verification_uri, expires_in, interval}.
 *      The user_code is short and human-readable (ABCD-1234).
 *   2. Server stores the device_code in an in-memory map. State starts at
 *      'pending'. Intentionally not persisted — these things live ~10 min.
 *   3. User visits verification_uri on any browser, enters the user_code,
 *      completes federation. The federation callback calls
 *      `linkUserCodeToUser(userCode, userId, scopes)` which flips the entry's
 *      state to 'authorized'.
 *   4. Client polls /oauth/token at the specified interval. Server returns
 *      one of: authorization_pending, slow_down, expired_token, access_denied,
 *      or {access_token, refresh_token, expires_in, token_type=Bearer}.
 *
 * The /oauth/token endpoint also handles the refresh_token grant: present a
 * refresh token + device_id, get a new access token (and a rotated refresh
 * token). Replay or unknown device → revoke + 400.
 *
 * /oauth/revoke takes a device_id and (admin or owner) authentication. Phase
 * 1 doesn't wire authentication on it yet — that lands in Phase 2 alongside
 * the new auth middleware.
 */

import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { signAccessToken, ACCESS_TOKEN_TTL } from './jwt.js';
import {
  issueDevice,
  rotateRefreshToken,
  revokeDevice,
  findDevice,
  listUserDevices,
} from '../store/token-store.js';
import { findUserById } from '../store/user-store.js';
import { logAudit } from './audit-log.js';
import { sendSecurityAlert } from '../notifications/security.js';
import { DEFAULT_CLI_SCOPES, parseScopes, type Scope } from './scopes.js';

const DEVICE_CODE_TTL_SECONDS = 10 * 60; // 10 min
const POLL_INTERVAL_SECONDS = 5;
/** RFC 6749 §4.1.2 / OAuth 2.1 §4.1.3: auth codes SHOULD live ≤60s. */
const AUTH_CODE_TTL_SECONDS = 60;
const MAX_AUTH_CODES = 10_000;
/** Cap on concurrent in-flight device codes. Defense-in-depth alongside
 *  the rate limiter — bounds memory growth even if the rate limiter is
 *  bypassed (e.g. in dev mode or behind a misconfigured proxy). */
const MAX_DEVICE_CODES = 10_000;

type DeviceCodeStatus = 'pending' | 'authorized' | 'denied' | 'consumed';

interface DeviceCodeEntry {
  deviceCode: string;
  userCode: string;
  status: DeviceCodeStatus;
  scopes: Scope[];
  userId: string | null;
  createdAt: number;
  expiresAt: number;
  /** Tracks the last poll timestamp for slow_down enforcement. */
  lastPolledAt: number;
  /** Set if the user explicitly denied. */
  deniedReason?: string;
}

// In-memory store. Cleared on restart, which is fine — clients retry.
const deviceCodes = new Map<string, DeviceCodeEntry>();
const userCodeIndex = new Map<string, string>(); // userCode → deviceCode

function pruneExpired() {
  const now = Date.now();
  for (const [code, entry] of deviceCodes) {
    if (entry.expiresAt < now) {
      deviceCodes.delete(code);
      userCodeIndex.delete(entry.userCode);
    }
  }
}
setInterval(pruneExpired, 60 * 1000).unref();

function generateUserCode(): string {
  // 8 chars from an unambiguous alphabet, formatted ABCD-1234.
  const alphabet = 'BCDFGHJKLMNPQRSTVWXZ23456789';
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += alphabet[randomBytes(1)[0] % alphabet.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

// ---------- Public API: device authorization endpoint ----------

export interface DeviceAuthResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export function startDeviceAuthorization(input: {
  baseUrl: string;
  scopes?: Scope[];
}): DeviceAuthResponse {
  if (deviceCodes.size >= MAX_DEVICE_CODES) {
    pruneExpired();
    if (deviceCodes.size >= MAX_DEVICE_CODES) {
      throw new Error('device_code_capacity_exceeded');
    }
  }
  const deviceCode = `dvc_${randomBytes(32).toString('base64url')}`;
  let userCode: string;
  // Avoid collisions on user codes (extremely unlikely but cheap to check).
  do {
    userCode = generateUserCode();
  } while (userCodeIndex.has(userCode));

  const now = Date.now();
  const entry: DeviceCodeEntry = {
    deviceCode,
    userCode,
    status: 'pending',
    scopes: input.scopes && input.scopes.length > 0 ? input.scopes : DEFAULT_CLI_SCOPES,
    userId: null,
    createdAt: now,
    expiresAt: now + DEVICE_CODE_TTL_SECONDS * 1000,
    lastPolledAt: 0,
  };
  deviceCodes.set(deviceCode, entry);
  userCodeIndex.set(userCode, deviceCode);

  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: `${input.baseUrl}/device`,
    verification_uri_complete: `${input.baseUrl}/device?user_code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_CODE_TTL_SECONDS,
    interval: POLL_INTERVAL_SECONDS,
  };
}

// ---------- Linking: called by the federation callback ----------

export type LinkOutcome =
  | { ok: true }
  | { ok: false; reason: 'unknown_user_code' | 'expired' | 'already_authorized' };

export function linkUserCodeToUser(userCode: string, userId: string): LinkOutcome {
  const deviceCode = userCodeIndex.get(userCode);
  if (!deviceCode) return { ok: false, reason: 'unknown_user_code' };
  const entry = deviceCodes.get(deviceCode);
  if (!entry) return { ok: false, reason: 'unknown_user_code' };
  if (entry.expiresAt < Date.now()) return { ok: false, reason: 'expired' };
  if (entry.status === 'authorized' || entry.status === 'consumed') {
    return { ok: false, reason: 'already_authorized' };
  }
  entry.status = 'authorized';
  entry.userId = userId;
  return { ok: true };
}

export function findEntryByUserCode(userCode: string): DeviceCodeEntry | null {
  const deviceCode = userCodeIndex.get(userCode);
  if (!deviceCode) return null;
  return deviceCodes.get(deviceCode) ?? null;
}

// ---------- Token endpoint ----------

export type TokenError =
  | { error: 'authorization_pending' }
  | { error: 'slow_down' }
  | { error: 'expired_token' }
  | { error: 'access_denied'; error_description?: string }
  | { error: 'invalid_grant'; error_description?: string }
  | { error: 'invalid_request'; error_description?: string }
  | { error: 'unsupported_grant_type' };

export interface TokenSuccess {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  device_id: string;
  scope: string;
}

export type TokenResult = { ok: true; body: TokenSuccess } | { ok: false; status: number; body: TokenError };

/**
 * Handle the device_code grant. Polled by the CLI after it has shown the
 * user_code to the user.
 */
export async function tokenForDeviceCode(input: {
  deviceCode: string;
  ip?: string;
  label?: string;
}): Promise<TokenResult> {
  const entry = deviceCodes.get(input.deviceCode);
  if (!entry) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Unknown device code' } };
  }
  if (entry.expiresAt < Date.now()) {
    deviceCodes.delete(entry.deviceCode);
    userCodeIndex.delete(entry.userCode);
    return { ok: false, status: 400, body: { error: 'expired_token' } };
  }
  // Slow-down enforcement: clients must wait at least `interval` seconds.
  // RFC 8628 §3.5: clients must respect the advertised interval. We enforce
  // the full POLL_INTERVAL_SECONDS rather than (interval - 1).
  const now = Date.now();
  if (entry.lastPolledAt > 0 && now - entry.lastPolledAt < POLL_INTERVAL_SECONDS * 1000) {
    entry.lastPolledAt = now;
    return { ok: false, status: 400, body: { error: 'slow_down' } };
  }
  entry.lastPolledAt = now;

  if (entry.status === 'pending') {
    return { ok: false, status: 400, body: { error: 'authorization_pending' } };
  }
  if (entry.status === 'denied') {
    return { ok: false, status: 400, body: { error: 'access_denied', error_description: entry.deniedReason } };
  }
  if (entry.status === 'consumed') {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Device code already consumed' } };
  }
  // status === 'authorized'
  // Claim the device code synchronously before any async work. Two concurrent
  // polls both seeing 'authorized' is the race — this closes it because JS is
  // single-threaded between awaits, so only one caller reaches this assignment.
  entry.status = 'consumed';

  if (!entry.userId) {
    return { ok: false, status: 500, body: { error: 'invalid_grant', error_description: 'Authorized but no userId' } };
  }
  const user = await findUserById(entry.userId);
  if (!user || (user.resetAt && entry.createdAt <= user.resetAt)) {
    return { ok: false, status: 500, body: { error: 'invalid_grant', error_description: 'User not found' } };
  }

  // Mint the device record + tokens.
  const issued = await issueDevice({ userId: user.userId, authVersion:user.authVersion, scopes: entry.scopes, label: input.label });
  const accessToken = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes: issued.device.scopes,
    deviceId: issued.device.deviceId,
  });
  await logAudit({
    event: 'token_issued',
    userId: user.userId,
    email: user.email,
    deviceId: issued.device.deviceId,
    provider: user.providers[user.providers.length - 1]?.type,
    ip: input.ip,
    meta: { grant: 'device_code' },
  });
  void sendSecurityAlert(user.email, { kind: 'new_device', label: input.label, ip: input.ip, via: 'cli' });

  return {
    ok: true,
    body: {
      access_token: accessToken,
      refresh_token: issued.refreshToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL,
      device_id: issued.device.deviceId,
      scope: issued.device.scopes.join(' '),
    },
  };
}

/**
 * Handle the refresh_token grant. Always rotates — the old token is dead the
 * moment a successful refresh returns.
 */
export async function tokenForRefreshToken(input: {
  refreshToken: string;
  /** Optional. CLI proxy sends it; RFC 6749 §6 standard clients don't.
   *  When absent, the device is located by refresh-token hash alone. */
  deviceId?: string;
  ip?: string;
}): Promise<TokenResult> {
  const outcome = await rotateRefreshToken(input.deviceId ?? null, input.refreshToken);
  if (!outcome.ok) {
    await logAudit({
      event: 'token_rejected',
      deviceId: input.deviceId ?? outcome.device?.deviceId,
      userId: outcome.device?.userId,
      ip: input.ip,
      reason: outcome.reason,
      meta: { grant: 'refresh_token', path: input.deviceId ? 'device_id' : 'hash_only' },
    });
    if (outcome.reason === 'replay') {
      const owner = await findUserById(outcome.device.userId);
      void sendSecurityAlert(owner?.email, { kind: 'token_replay', label: outcome.device.label, ip: input.ip });
      return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token replay detected; device revoked.' } };
    }
    if (outcome.reason === 'stale_retry') {
      return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token already used; retry with the newest one.' } };
    }
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: outcome.reason } };
  }
  const user = await findUserById(outcome.device.userId);
  if (!user || user.authVersion !== outcome.device.authVersion) {
    return { ok: false, status: 500, body: { error: 'invalid_grant', error_description: 'User not found' } };
  }
  const accessToken = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes: outcome.device.scopes,
    deviceId: outcome.device.deviceId,
  });
  await logAudit({
    event: 'token_refreshed',
    userId: user.userId,
    email: user.email,
    deviceId: outcome.device.deviceId,
    ip: input.ip,
  });
  return {
    ok: true,
    body: {
      access_token: accessToken,
      refresh_token: outcome.refreshToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL,
      device_id: outcome.device.deviceId,
      scope: outcome.device.scopes.join(' '),
    },
  };
}

// ---------- Loopback / browser-session token issuance ----------

/**
 * Used by the desktop loopback flow (`getriff login`): the browser already
 * has a session cookie, so the server can mint a device token directly
 * without going through the device-code dance.
 */
export async function issueDeviceForBrowserSession(input: {
  userId: string;
  scopes?: Scope[];
  ip?: string;
  label?: string;
  /** For the security alert wording: CLI loopback login vs web sign-in. */
  via?: 'cli' | 'browser';
}): Promise<TokenSuccess> {
  const user = await findUserById(input.userId);
  if (!user) throw new Error(`User not found: ${input.userId}`);
  const scopes = input.scopes && input.scopes.length > 0 ? parseScopes(input.scopes) : DEFAULT_CLI_SCOPES;
  const issued = await issueDevice({ userId: user.userId, authVersion:user.authVersion, scopes, label: input.label });
  const accessToken = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes,
    deviceId: issued.device.deviceId,
  });
  await logAudit({
    event: 'token_issued',
    userId: user.userId,
    email: user.email,
    deviceId: issued.device.deviceId,
    ip: input.ip,
    meta: { grant: 'loopback' },
  });
  void sendSecurityAlert(user.email, { kind: 'new_device', label: input.label, ip: input.ip, via: input.via ?? 'cli' });
  return {
    access_token: accessToken,
    refresh_token: issued.refreshToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL,
    device_id: issued.device.deviceId,
    scope: scopes.join(' '),
  };
}

// ---------- Authorization Code grant (RFC 6749 §4.1 + PKCE RFC 7636) ----------
//
// Phase 2 of the Cowork integration. Flow:
//   1. Client (Anthropic's connector infra) sends the user to GET /oauth/authorize
//      with response_type=code, client_id, redirect_uri, code_challenge,
//      code_challenge_method=S256, scope, state.
//   2. User picks an IdP, federates through Google/GitHub, lands back in our
//      callback. The web-session OAuth state carries the `cowork_authz` kind
//      so dispatchByContext knows to render the consent screen.
//   3. User clicks Allow on the consent screen → mintAuthCode() stores the
//      authz params keyed by a freshly-generated code string and returns it.
//      Server redirects to redirect_uri with ?code=...&state=...
//   4. Client exchanges the code at POST /oauth/token with grant_type=
//      authorization_code + code_verifier. exchangeAuthCode() verifies TTL,
//      single-use, client_id + redirect_uri match, and PKCE before minting
//      device + tokens.
//
// Storage: in-memory Map. Codes are short-lived (≤60s), single-use, and survive
// restarts only by forcing the user to re-authorize — acceptable for the auth
// code flow's "something you just did" semantics.

interface AuthCodeEntry {
  code: string;
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scopes: Scope[];
  /** Human-readable device label, carried through from /authorize request (e.g. "Cowork — Claude"). */
  deviceLabel: string;
  /** `client_name` if Cowork provided one (Phase 3 wires this via DCR registration). */
  clientName?: string;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

const authCodes = new Map<string, AuthCodeEntry>();

function pruneExpiredAuthCodes() {
  const now = Date.now();
  for (const [code, entry] of authCodes) {
    if (entry.expiresAt < now || entry.consumed) {
      authCodes.delete(code);
    }
  }
}
setInterval(pruneExpiredAuthCodes, 30 * 1000).unref();

export function mintAuthCode(input: {
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scopes: Scope[];
  deviceLabel: string;
  clientName?: string;
}): string {
  if (authCodes.size >= MAX_AUTH_CODES) {
    pruneExpiredAuthCodes();
    if (authCodes.size >= MAX_AUTH_CODES) {
      throw new Error('auth_code_capacity_exceeded');
    }
  }
  const code = `atc_${randomBytes(32).toString('base64url')}`;
  const now = Date.now();
  authCodes.set(code, {
    code,
    userId: input.userId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: input.codeChallengeMethod,
    scopes: input.scopes,
    deviceLabel: input.deviceLabel,
    clientName: input.clientName,
    createdAt: now,
    expiresAt: now + AUTH_CODE_TTL_SECONDS * 1000,
    consumed: false,
  });
  return code;
}

function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  // PKCE S256: challenge = base64url(sha256(verifier)). Compare constant-time
  // to avoid leaking the challenge via timing. Same pattern as oauth-routes
  // CSRF check (line ~716) and the refresh-token hash compare.
  const computed = createHash('sha256').update(verifier).digest().toString('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(expectedChallenge, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function exchangeAuthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  ip?: string;
}): Promise<TokenResult> {
  const entry = authCodes.get(input.code);
  if (!entry) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Unknown authorization code' } };
  }
  // Always consume before any failure path that could tip an attacker to retry
  // with different params — single-use is the strictest possible discipline.
  if (entry.consumed) {
    // RFC 6749 §4.1.2: if the auth server observes code reuse, it SHOULD
    // revoke the tokens minted from the original exchange. We don't track
    // that linkage yet (Phase 2 ships without it); `consumed` already
    // prevents the second exchange from succeeding.
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Authorization code already used' } };
  }
  entry.consumed = true;

  if (entry.expiresAt < Date.now()) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'Authorization code expired' } };
  }
  if (entry.clientId !== input.clientId) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'client_id mismatch' } };
  }
  if (entry.redirectUri !== input.redirectUri) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'redirect_uri mismatch' } };
  }
  if (!verifyPkceS256(input.codeVerifier, entry.codeChallenge)) {
    return { ok: false, status: 400, body: { error: 'invalid_grant', error_description: 'PKCE verification failed' } };
  }

  const user = await findUserById(entry.userId);
  if (!user || (user.resetAt && entry.createdAt <= user.resetAt)) {
    return { ok: false, status: 500, body: { error: 'invalid_grant', error_description: 'User not found' } };
  }

  const issued = await issueDevice({
    userId: user.userId,
    authVersion:user.authVersion,
    scopes: entry.scopes,
    label: entry.deviceLabel,
  });
  const accessToken = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes: issued.device.scopes,
    deviceId: issued.device.deviceId,
  });

  // Reconnect semantics: revoke prior active devices for this user that
  // carry the same Cowork label. A user reconnecting from the same Cowork
  // instance should end up with exactly one active device, not an
  // accumulating pile. Skip the just-minted device. Only runs when the
  // auth-code carries a clientName (Cowork-originated flows).
  if (entry.clientName) {
    const label = entry.deviceLabel;
    const priorDevices = await listUserDevices(user.userId);
    for (const d of priorDevices) {
      if (d.deviceId === issued.device.deviceId) continue;
      if (d.revokedAt) continue;
      if (d.label !== label) continue;
      await revokeDevice(d.deviceId);
      await logAudit({
        event: 'token_revoked',
        userId: user.userId,
        deviceId: d.deviceId,
        ip: input.ip,
        meta: { source: 'cowork', reason: 'reconnect_replace', client_id: entry.clientId, client_name: entry.clientName },
      });
    }
  }

  await logAudit({
    event: 'token_issued',
    userId: user.userId,
    email: user.email,
    deviceId: issued.device.deviceId,
    provider: user.providers[user.providers.length - 1]?.type,
    ip: input.ip,
    meta: {
      grant: 'authorization_code',
      source: 'cowork',
      client_id: entry.clientId,
      ...(entry.clientName ? { client_name: entry.clientName } : {}),
    },
  });
  void sendSecurityAlert(user.email, { kind: 'new_device', label: entry.deviceLabel, ip: input.ip, via: 'connector' });

  return {
    ok: true,
    body: {
      access_token: accessToken,
      refresh_token: issued.refreshToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL,
      device_id: issued.device.deviceId,
      scope: issued.device.scopes.join(' '),
    },
  };
}

// ---------- Revocation ----------

export async function revokeDeviceById(deviceId: string, actor: { userId?: string; ip?: string }): Promise<boolean> {
  const device = await findDevice(deviceId);
  if (!device) return false;
  const ok = await revokeDevice(deviceId);
  if (ok) {
    await logAudit({
      event: 'token_revoked',
      userId: device.userId,
      deviceId,
      ip: actor.ip,
      meta: { revokedBy: actor.userId ?? 'unknown' },
    });
  }
  return ok;
}

// ---------- Test helpers ----------

export function _resetDeviceCodes(): void {
  deviceCodes.clear();
  userCodeIndex.clear();
}

export function _resetAuthCodes(): void {
  authCodes.clear();
}

export const _internals = { deviceCodes, userCodeIndex, authCodes, DEVICE_CODE_TTL_SECONDS, POLL_INTERVAL_SECONDS, AUTH_CODE_TTL_SECONDS };
