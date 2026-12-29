/**
 * Append-only audit log for the OAuth/token subsystem.
 *
 * Promoted to Phase 1 because it is load-bearing for the "recourse if leaked"
 * requirement the auditor called out — without an audit trail, "your token was
 * stolen" has no investigation path. The log lives at
 * `{dataDir}/tokens/audit.log`, is never garbage-collected, and is appended
 * under a file lock so concurrent writes from multiple requests don't
 * interleave.
 *
 * Format: one JSON object per line (NDJSON). Each entry is keyed by event
 * type so it stays grep-friendly even years from now.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { withSpecLock } from '../utils/file-lock.js';
import { getDataDir } from '../store/spec-store.js';

export type AuditEvent =
  | 'token_issued'
  | 'token_refreshed'
  | 'token_rotated'
  | 'token_revoked'
  | 'token_rejected'
  | 'device_authorized'
  | 'federation_success'
  | 'federation_mismatch'
  | 'signup_denied'
  | 'cli_web_issued' | 'cli_web_used' | 'cli_join_retry' | 'invite_joined' | 'passkey_added' | 'passkey_login'
  | 'recovery_issued' | 'recovery_used' | 'user_removed' | 'provider_approved'
  | 'bootstrap_used'
  | 'dcr_register'
  | 'security_alert';

export interface AuditEntry {
  event: AuditEvent;
  at: string; // ISO timestamp
  userId?: string;
  email?: string;
  deviceId?: string;
  ip?: string;
  reason?: string;
  provider?: string; // 'google' | 'github' | 'email-otp' | 'bootstrap'
  // Free-form extra context. Keep small — this file lives forever.
  meta?: Record<string, string | number | boolean>;
}

function getTokensDir(): string {
  return path.join(getDataDir(), 'tokens');
}

function getAuditPath(): string {
  return path.join(getTokensDir(), 'audit.log');
}

export async function logAudit(entry: Omit<AuditEntry, 'at'>): Promise<void> {
  const full: AuditEntry = { ...entry, at: new Date().toISOString() };
  const line = JSON.stringify(full) + '\n';
  await withSpecLock(getTokensDir(), async () => {
    await fs.appendFile(getAuditPath(), line, 'utf-8');
  });
}

/**
 * Read the entire audit log. Intended for diagnostics and tests, not for
 * hot-path queries — the log is append-only and unbounded.
 */
export async function readAuditLog(): Promise<AuditEntry[]> {
  try {
    const content = await fs.readFile(getAuditPath(), 'utf-8');
    return content
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as AuditEntry);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}
