/**
 * Browser-session helpers for the OAuth flows.
 *
 * Two pieces:
 *
 *   1. A short-lived signed cookie that says "this browser is currently
 *      signed in as user X". Used by the loopback flow so that an invitee
 *      who just completed federation can run `getriff login` and have it
 *      mint a device token without a second IdP roundtrip.
 *
 *   2. An in-memory state map for CSRF protection on the OAuth redirect
 *      dance. Each /oauth/{provider}/start call creates a state entry, the
 *      callback validates it. Entries are TTL'd and pruned.
 *
 * The session JWT reuses the same ES256 keypair as access tokens but with a
 * different audience claim, so a session cookie can never be presented as an
 * access token and vice versa.
 */

import { findUserById } from '../store/user-store.js';
import { randomBytes } from 'node:crypto';
import { SignJWT, jwtVerify, importPKCS8, importSPKI } from 'jose';

type KeyLike = Awaited<ReturnType<typeof importPKCS8>>;
import type { Request, Response } from 'express';

const SESSION_COOKIE_NAME = 'riff_session';
const SESSION_TTL_SECONDS = 60 * 60; // 1 hour
const SESSION_AUDIENCE = 'riff-session';
const ALG = 'ES256';

let _privateKey: KeyLike | null = null;
let _publicKey: KeyLike | null = null;

async function getPrivateKey(): Promise<KeyLike> {
  if (_privateKey) return _privateKey;
  const pem = process.env.RIFF_JWT_PRIVATE_KEY;
  if (!pem) throw new Error('RIFF_JWT_PRIVATE_KEY is not set');
  _privateKey = await importPKCS8(pem.replace(/\\n/g, '\n'), ALG);
  return _privateKey;
}

async function getPublicKey(): Promise<KeyLike> {
  if (_publicKey) return _publicKey;
  const pem = process.env.RIFF_JWT_PUBLIC_KEY;
  if (!pem) throw new Error('RIFF_JWT_PUBLIC_KEY is not set');
  _publicKey = await importSPKI(pem.replace(/\\n/g, '\n'), ALG);
  return _publicKey;
}

function getIssuer(): string {
  return process.env.RIFF_JWT_ISSUER || 'https://app.getriff.org';
}

export interface SessionClaims {
  authVersion?: number;
  userId: string;
  email: string;
}

export async function signSession(claims: SessionClaims): Promise<string> {
  const key = await getPrivateKey();
  return new SignJWT({ email: claims.email, authVersion:claims.authVersion })
    .setProtectedHeader({ alg: ALG })
    .setSubject(claims.userId)
    .setIssuer(getIssuer())
    .setAudience(SESSION_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(key);
}

export async function verifySession(token: string): Promise<SessionClaims | null> {
  try {
    const key = await getPublicKey();
    const { payload } = await jwtVerify(token, key, {
      issuer: getIssuer(),
      audience: SESSION_AUDIENCE,
      algorithms: [ALG],
    });
    if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') return null;
    return { userId: payload.sub, email: payload.email,
      ...(typeof payload.authVersion === 'number' ? {authVersion:payload.authVersion} : {}) };
  } catch {
    return null;
  }
}

// ---------- Cookie helpers (no dependency on cookie-parser) ----------

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function setSessionCookie(res: Response, value: string, secure: boolean): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

export async function readSessionFromRequest(req: Request): Promise<SessionClaims | null> {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  const claims = await verifySession(token);
  if (!claims) return null;
  const user = await findUserById(claims.userId);
  if (!user || user.authVersion !== claims.authVersion) return null;
  return claims;
}

// ---------- OAuth state (CSRF protection + flow context) ----------

export type OAuthFlowContext =
  | { kind: 'invite'; inviteToken: string }
  | { kind: 'cli_loopback'; redirectUri: string; clientState: string }
  | { kind: 'cli_device'; userCode: string }
  | { kind: 'signup' }
  | { kind: 'plain' }
  | {
      /** Cowork (RFC 6749 §4.1) authz flow: carries the authz-request params
       *  through federation so the callback can render consent + mint a code. */
      kind: 'cowork_authz';
      clientId: string;
      clientName: string;
      redirectUri: string;
      codeChallenge: string;
      codeChallengeMethod: 'S256';
      scopes: string[];
      clientState: string;
    };

interface StateEntry {
  state: string;
  context: OAuthFlowContext;
  provider: 'google' | 'github';
  createdAt: number;
  expiresAt: number;
}

const STATE_TTL_SECONDS = 10 * 60;
const states = new Map<string, StateEntry>();

function pruneStates() {
  const now = Date.now();
  for (const [k, v] of states) if (v.expiresAt < now) states.delete(k);
}
setInterval(pruneStates, 60 * 1000).unref();

export function createOAuthState(provider: 'google' | 'github', context: OAuthFlowContext): string {
  const state = randomBytes(24).toString('base64url');
  const now = Date.now();
  states.set(state, {
    state,
    context,
    provider,
    createdAt: now,
    expiresAt: now + STATE_TTL_SECONDS * 1000,
  });
  return state;
}

export function consumeOAuthState(state: string, provider: 'google' | 'github'): OAuthFlowContext | null {
  const entry = states.get(state);
  if (!entry) return null;
  if (entry.provider !== provider) return null;
  if (entry.expiresAt < Date.now()) {
    states.delete(state);
    return null;
  }
  states.delete(state);
  return entry.context;
}

export function _resetWebSessionState(): void {
  states.clear();
  _privateKey = null;
  _publicKey = null;
}
