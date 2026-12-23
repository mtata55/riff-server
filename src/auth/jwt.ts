/**
 * JWT signing and verification for Riff OAuth access tokens.
 *
 * Algorithm: ES256 (asymmetric, P-256). The server holds the private key in
 * RIFF_JWT_PRIVATE_KEY; the public key (RIFF_JWT_PUBLIC_KEY) is what verifiers
 * use. Rotation is deferred to v2 — for now both keys are loaded at boot.
 *
 * Tokens are bound to a deviceId so revoking a device invalidates all of its
 * future refreshes (rejecting the rotated refresh chain at the token-store
 * layer; the access token itself remains valid until expiry — that is the
 * trade-off of stateless JWTs and is acceptable given the 15-min TTL).
 */

import { SignJWT, jwtVerify, importPKCS8, importSPKI } from 'jose';

// jose v6 returns CryptoKey from importPKCS8/SPKI; derive the type so we
// don't depend on a (now-removed) named export.
type KeyLike = Awaited<ReturnType<typeof importPKCS8>>;

const ALG = 'ES256';
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
const CLOCK_TOLERANCE_SECONDS = 10; // accommodate ±10s clock skew on client laptops

let _privateKey: KeyLike | null = null;
let _publicKey: KeyLike | null = null;

function getIssuer(): string {
  return process.env.RIFF_JWT_ISSUER || 'https://app.getriff.org';
}

function getAudience(): string {
  return process.env.RIFF_JWT_AUDIENCE || 'riff-api';
}

async function getPrivateKey(): Promise<KeyLike> {
  if (_privateKey) return _privateKey;
  const pem = process.env.RIFF_JWT_PRIVATE_KEY;
  if (!pem) {
    throw new Error('RIFF_JWT_PRIVATE_KEY is not set. Run scripts/gen-jwt-keypair.mjs.');
  }
  // Support both literal newlines and \n-escaped single-line .env values.
  const normalized = pem.replace(/\\n/g, '\n');
  _privateKey = await importPKCS8(normalized, ALG);
  return _privateKey;
}

async function getPublicKey(): Promise<KeyLike> {
  if (_publicKey) return _publicKey;
  const pem = process.env.RIFF_JWT_PUBLIC_KEY;
  if (!pem) {
    throw new Error('RIFF_JWT_PUBLIC_KEY is not set. Run scripts/gen-jwt-keypair.mjs.');
  }
  const normalized = pem.replace(/\\n/g, '\n');
  _publicKey = await importSPKI(normalized, ALG);
  return _publicKey;
}

/** Reset cached keys. Test-only — production code never calls this. */
export function _resetKeyCache(): void {
  _privateKey = null;
  _publicKey = null;
}

export interface AccessTokenClaims {
  sub: string; // userId
  email: string;
  scopes: string[];
  deviceId: string;
}

export interface VerifiedAccessToken extends AccessTokenClaims {
  iat: number;
  exp: number;
  iss: string;
  aud: string;
}

export async function signAccessToken(claims: AccessTokenClaims): Promise<string> {
  const key = await getPrivateKey();
  return new SignJWT({
    email: claims.email,
    scopes: claims.scopes,
    deviceId: claims.deviceId,
  })
    .setProtectedHeader({ alg: ALG })
    .setSubject(claims.sub)
    .setIssuer(getIssuer())
    .setAudience(getAudience())
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(key);
}

export async function verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
  const key = await getPublicKey();
  const { payload } = await jwtVerify(token, key, {
    issuer: getIssuer(),
    audience: getAudience(),
    algorithms: [ALG],
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  });
  if (typeof payload.sub !== 'string') throw new Error('JWT missing sub');
  if (typeof payload.email !== 'string') throw new Error('JWT missing email');
  if (!Array.isArray(payload.scopes)) throw new Error('JWT missing scopes');
  if (typeof payload.deviceId !== 'string') throw new Error('JWT missing deviceId');
  return {
    sub: payload.sub,
    email: payload.email,
    scopes: payload.scopes as string[],
    deviceId: payload.deviceId,
    iat: payload.iat as number,
    exp: payload.exp as number,
    iss: payload.iss as string,
    aud: payload.aud as string,
  };
}

export const ACCESS_TOKEN_TTL = ACCESS_TOKEN_TTL_SECONDS;
