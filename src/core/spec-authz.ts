/**
 * Spec authorization: the one rule for who may read or write a spec.
 *
 * Both surfaces call this:
 *   - REST, via `middleware/spec-access.ts`
 *   - server-side MCP (`/mcp`, used by claude.ai / ChatGPT connectors), via
 *     `mcp/tools.ts`
 *
 * Before this module existed only REST enforced it, so any authenticated MCP
 * caller could enter, read, export, edit, roll back or finalize any spec by ID
 * (MCP pentest F02 / F03 / F04, May 2026).
 *
 * Rules:
 *   - Identity is the authenticated email. Never a name or email from tool args.
 *   - Non-demo specs: participants only, for reads and writes.
 *   - Demo specs: anyone authenticated may read; non-participants get
 *     DEMO_WRITE_CAP writes each.
 *   - Inviting is creator-only.
 *   - New participants arrive only by invite. Entering a spec never adds you.
 */

import type { SpecMeta, Participant } from '../models/types.js';
import * as specStore from '../store/spec-store.js';
import { recordSpecRead } from '../notifications/security.js';

export const DEMO_WRITE_CAP = 5;

export type SpecAccessMode = 'read' | 'write' | 'creator';

export class SpecAccessError extends Error {
  constructor(message: string, readonly status: 401 | 403 | 404) {
    super(message);
    this.name = 'SpecAccessError';
  }
}

export function findParticipantByEmail(meta: SpecMeta, email: string): Participant | undefined {
  const normalized = email.toLowerCase().trim();
  return meta.participants.find(
    p => p.email !== null && p.email.toLowerCase().trim() === normalized,
  );
}

export function isCreator(meta: SpecMeta, email: string): boolean {
  return meta.createdByEmail !== null &&
    meta.createdByEmail.toLowerCase().trim() === email.toLowerCase().trim();
}

// In-memory demo write quota: `${specId}:${email}` → count. Resets on restart,
// which is acceptable for short-lived demo specs.
const demoWriteCounts = new Map<string, number>();

/** Test hook. */
export function _resetDemoWriteCounts(): void {
  demoWriteCounts.clear();
}

/**
 * Decide access for an already-loaded spec. Throws SpecAccessError when denied.
 * A demo write by a non-participant consumes one unit of quota on success.
 * Returns the caller's participant record when they have one.
 */
export function assertSpecAccess(
  meta: SpecMeta,
  email: string | undefined,
  mode: SpecAccessMode,
): Participant | undefined {
  if (!email) throw new SpecAccessError('Authentication required', 401);

  const participant = findParticipantByEmail(meta, email);

  if (mode === 'creator') {
    if (!isCreator(meta, email)) {
      throw new SpecAccessError('Only the spec creator can invite participants', 403);
    }
    return participant;
  }

  if (participant) return participant;

  if (meta.demo) {
    if (mode === 'read') return undefined;
    const key = `${meta.specId}:${email.toLowerCase().trim()}`;
    const count = demoWriteCounts.get(key) ?? 0;
    if (count >= DEMO_WRITE_CAP) {
      throw new SpecAccessError(
        `Demo spec write limit reached (${DEMO_WRITE_CAP}). Join a real spec to collaborate without limits.`,
        403,
      );
    }
    demoWriteCounts.set(key, count + 1);
    return undefined;
  }

  throw new SpecAccessError('You are not a participant in this spec', 403);
}

/** Load the spec and decide access. Missing spec → 404. */
export async function checkSpecAccess(
  specId: string,
  email: string | undefined,
  mode: SpecAccessMode,
): Promise<{ meta: SpecMeta; participant: Participant | undefined }> {
  if (!email) throw new SpecAccessError('Authentication required', 401);
  let meta: SpecMeta;
  try {
    meta = await specStore.readMeta(specId);
  } catch {
    throw new SpecAccessError('Spec not found', 404);
  }
  const participant = assertSpecAccess(meta, email, mode);
  // Security alert G3: many distinct specs read in a short window.
  if (mode === 'read') void recordSpecRead(email, specId);
  return { meta, participant };
}
