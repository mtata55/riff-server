/**
 * Auth middleware — Bearer JWT only.
 *
 * Phase 2 of the auth rework: this middleware no longer accepts `sck_` API
 * keys, no longer accepts inline Google ID tokens, no longer accepts the
 * `X-API-Key` header. The single contract is:
 *
 *   Authorization: Bearer <jwt>
 *
 * Where the JWT is one we issued via the OAuth 2.0 device flow (see
 * src/auth/oauth-server.ts). Any other shape — missing header, malformed
 * token, expired, wrong audience, or a `sck_` value left over from the
 * legacy world — gets a standards-compliant RFC 6750 401 challenge with the
 * upgrade instruction in `error_description`.
 *
 * On every authorised request we additionally call `isDeviceActive()` to
 * close the 15-minute revocation gap: an access token can be cryptographically
 * valid but the device record may have been revoked since issuance, and we
 * want the next request to fail in that case rather than waiting up to 15
 * minutes for the JWT to expire naturally.
 *
 * v1.0.3 round-3 (PST-2026-018 final): the legacy dev-mode bypass that
 * used to skip auth entirely when GOOGLE_CLIENT_ID was unset has been removed.
 * Auth runs unconditionally on every protected route. A misconfigured
 * deployment with no Google federation set up cannot accept any
 * unauthenticated request — it just can't issue new tokens via Google
 * federation, but existing JWTs continue to verify against
 * RIFF_JWT_PUBLIC_KEY exactly as before. Tests mint JWTs directly via
 * mintTestJwt() in test/helpers.ts.
 */

import type { Request, Response, NextFunction } from 'express';
import { verifyAccessToken } from '../auth/jwt.js';
import { isDeviceActive } from '../store/token-store.js';
import { send401Challenge, send403InsufficientScope } from '../auth/challenge.js';
import { readSessionFromRequest } from '../auth/web-session.js';
import { SCOPES } from '../auth/scopes.js';
import { findUserById } from '../store/user-store.js';

/**
 * The user shape exposed to route handlers via `req.user`.
 *
 * `name` is preserved for backwards compatibility with existing route code
 * that reads `req.user.name`. It's populated from the `email`'s local-part
 * when we don't have a real display name (the JWT only carries email/scopes/
 * deviceId, not display name — that lives in user-store and is fetched
 * lazily by handlers that need it).
 */
export interface AuthUser {
  userId: string;
  name: string;
  email: string;
  scopes: string[];
  deviceId: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

function getAllowedDomain(): string | undefined {
  return process.env.RIFF_ALLOWED_DOMAIN || process.env.SPEC_COLLAB_ALLOWED_DOMAIN;
}

function checkDomain(email: string): boolean {
  const allowedDomain = getAllowedDomain();
  if (!allowedDomain) return true;
  const domain = email.split('@')[1];
  return domain === allowedDomain;
}

/** Exported for DM recipient validation. Unchanged from Phase 1. */
export function isAllowedDomain(email: string): boolean {
  return checkDomain(email);
}

/**
 * Express middleware for /api routes. Verifies the Bearer JWT, checks the
 * device is active, populates req.user. Rejects with RFC 6750 challenge on
 * any failure.
 */
export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers['authorization'];

  // Path 1: Bearer JWT (CLI agents, MCP proxy)
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const user = await authenticateToken(token);
    if (!user) {
      send401Challenge(res, {
        error: 'invalid_token',
        errorDescription: 'Session expired or invalid. Sign in again: getriff login (if not installed: npx getriff@latest login)',
      });
      return;
    }
    if (!checkDomain(user.email)) {
      res.status(403).json({ error: `Access restricted to @${getAllowedDomain()} accounts.` });
      return;
    }
    req.user = user;
    next();
    return;
  }

  // Path 2: riff_session cookie (web UI browser requests)
  const session = await readSessionFromRequest(req);
  if (session) {
    const dbUser = await findUserById(session.userId);
    if (dbUser) {
      if (!checkDomain(dbUser.email)) {
        res.status(403).json({ error: `Access restricted to @${getAllowedDomain()} accounts.` });
        return;
      }
      req.user = {
        userId: dbUser.userId,
        name: dbUser.displayName || dbUser.email.split('@')[0],
        email: dbUser.email,
        scopes: [SCOPES.SPECS_READ, SCOPES.SPECS_WRITE, SCOPES.DM_READ, SCOPES.DM_WRITE, SCOPES.GROUPS_READ, SCOPES.GROUPS_WRITE],
        deviceId: 'web-session',
      };
      next();
      return;
    }
  }

  // No valid credentials
  send401Challenge(res, {
    errorDescription: 'Authentication required. Sign in via OAuth 2.0 device flow.',
  });
  return;
}

/**
 * Authenticate a Bearer token. Returns the resolved user or null if invalid.
 * Used by SSE endpoints and the MCP transport, which need to do their own
 * Express response handling and can't use authMiddleware directly.
 *
 * The single accepted shape is a JWT we issued. Anything else — including
 * legacy `sck_...` values — returns null.
 */
export async function authenticateToken(token: string): Promise<AuthUser | null> {
  if (!token) return null;
  // Fast-path reject legacy sck_ tokens with the right error semantics. We
  // could just let jwtVerify fail, but explicit is friendlier.
  if (token.startsWith('sck_')) return null;

  let claims;
  try {
    claims = await verifyAccessToken(token);
  } catch {
    return null;
  }

  // Per-request device-active check. Closes the gap between revocation and
  // natural JWT expiry. Recommendation locked in 2026-04-09.
  const dbUser = await findUserById(claims.sub);
  const active = await isDeviceActive(claims.deviceId,dbUser?.authVersion);
  if (!active) return null;

  // Fetch real display name from user store instead of deriving from email.
  if (!dbUser && process.env.RIFF_INVITE_PASSKEYS === '1') return null;
  const displayName = dbUser?.displayName || claims.email.split('@')[0];

  return {
    userId: claims.sub,
    name: displayName,
    email: claims.email,
    scopes: claims.scopes,
    deviceId: claims.deviceId,
  };
}

/**
 * Re-export the scope-check 403 helper so route modules can compose
 * `requireScope(SCOPES.X)` middleware factories that call into the standard
 * RFC 6750 insufficient_scope response.
 */
export { send403InsufficientScope };
