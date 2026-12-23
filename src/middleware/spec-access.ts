/**
 * Spec access-control middleware (security audit finding #3).
 *
 * Enforces:
 *   - Private by default: non-participants cannot read or write a spec.
 *   - Demo specs are readable by anyone, but writes are capped at 5 per user.
 *   - Only the spec creator can invite new participants.
 *
 * v1.0.3 round-3 (PST-2026-018 final): the dev-mode bypass that used to
 * skip access control entirely when GOOGLE_CLIENT_ID was unset has been
 * removed. Auth runs unconditionally; if `req.user` is undefined (no
 * Bearer token, expired token, etc.) the auth middleware will already
 * have 401'd before this runs.
 *
 * Must run AFTER authMiddleware (needs req.user) and BEFORE route handlers.
 */

import type { Request, Response, NextFunction } from 'express';
import { checkSpecAccess, SpecAccessError } from '../core/spec-authz.js';

// The rule itself lives in core/spec-authz.ts so the MCP tools enforce the
// same one. This file only adapts it to Express.

function sendAccessError(res: Response, err: unknown): void {
  if (err instanceof SpecAccessError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: 'Access check failed' });
}

/**
 * General spec access check. Apply to all `/specs/:specId` and
 * `/specs/:specId/*` routes. `/specs/:specId/invite` additionally runs
 * `requireSpecCreator`.
 */
export async function requireSpecAccess(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const specId = getSpecIdFromParams(req);
  if (!specId) return next(); // collection routes (POST /specs, GET /specs) handled elsewhere

  try {
    await checkSpecAccess(specId, req.user?.email, isReadRequest(req) ? 'read' : 'write');
  } catch (err) {
    sendAccessError(res, err);
    return;
  }
  next();
}

/**
 * Creator-only check for invite routes. Apply to `POST /specs/:specId/invite`.
 */
export async function requireSpecCreator(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const specId = getSpecIdFromParams(req);
  if (!specId || !req.user?.email) {
    res.status(400).json({ error: 'Missing spec ID or authentication' });
    return;
  }

  try {
    await checkSpecAccess(specId, req.user.email, 'creator');
  } catch (err) {
    sendAccessError(res, err);
    return;
  }
  next();
}

// --- Helpers ---

function getSpecIdFromParams(req: Request): string | undefined {
  const v = req.params.specId;
  return Array.isArray(v) ? v[0] : v;
}

function isReadRequest(req: Request): boolean {
  return req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
}
