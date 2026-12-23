/**
 * Scope definitions and middleware factory.
 *
 * Scopes are a coarse-grained permission system layered on top of the JWT
 * access token. The CLI requests all non-admin scopes by default; the web UI
 * requests scopes per page. The `admin` scope is reserved for the bootstrap
 * operator and revocation endpoints.
 *
 * The middleware reads `req.user.scopes` (set by the auth middleware after
 * verifying the JWT) and rejects with 403 if the required scope is absent.
 */

import type { Request, Response, NextFunction } from 'express';
import { send403InsufficientScope } from './challenge.js';

export const SCOPES = {
  SPECS_READ: 'specs:read',
  SPECS_WRITE: 'specs:write',
  DM_READ: 'dm:read',
  DM_WRITE: 'dm:write',
  GROUPS_READ: 'groups:read',
  GROUPS_WRITE: 'groups:write',
  ADMIN: 'admin',
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** Default scopes granted to a CLI device token (everything except admin). */
export const DEFAULT_CLI_SCOPES: Scope[] = [
  SCOPES.SPECS_READ,
  SCOPES.SPECS_WRITE,
  SCOPES.DM_READ,
  SCOPES.DM_WRITE,
  SCOPES.GROUPS_READ,
  SCOPES.GROUPS_WRITE,
];

export const ALL_SCOPES: Scope[] = [...DEFAULT_CLI_SCOPES, SCOPES.ADMIN];

/** Validate that a string array contains only known scopes. */
export function parseScopes(input: unknown): Scope[] {
  if (!Array.isArray(input)) return [];
  const valid = new Set<string>(ALL_SCOPES);
  return input.filter((s): s is Scope => typeof s === 'string' && valid.has(s));
}

/**
 * Middleware factory: requires the authenticated user to hold a given scope.
 * Must be installed AFTER the auth middleware that populates req.user.
 */
export function requireScope(scope: Scope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    // v1.0.3 round-3 (PST-2026-018 final): no dev-mode bypass. Auth runs
    // unconditionally; the middleware ahead of this would already have
    // 401'd a tokenless request, so req.user is guaranteed populated.
    const scopes = (req.user as { scopes?: string[] } | undefined)?.scopes;
    if (!scopes || !scopes.includes(scope)) {
      send403InsufficientScope(res, scope);
      return;
    }
    next();
  };
}
