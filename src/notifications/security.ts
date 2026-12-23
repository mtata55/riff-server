/**
 * Security alerts to the account owner (gap G3 in the session-hijack review).
 *
 * If someone drives a user's account through a hijacked claude.ai / ChatGPT
 * session or a stolen token, the server cannot tell them apart from the user.
 * What it can do is tell the user, fast, when something high-signal happens:
 *
 *   - new_device:       a new sign-in or connected app (every token issuance)
 *   - token_replay:     an old refresh token came back; that login was signed out
 *   - bulk_read:        many different specs read in a short window
 *   - spec_finalized / spec_rolled_back: irreversible or history-rewriting actions
 *
 * Constraints:
 *   - Fire-and-forget. Callers `void` these; an alert must never block or fail
 *     the request that triggered it.
 *   - Every alert is written to the audit log, with or without email.
 *   - Email needs RESEND_API_KEY, honours the user's `security` preference
 *     (default on), and is deduplicated per user + kind + key.
 */

import { Resend } from 'resend';
import { filterDummyRecipients } from './email-filter.js';
import * as preferencesStore from '../store/preferences-store.js';
import * as specStore from '../store/spec-store.js';
import { logAudit } from '../auth/audit-log.js';

export type SecurityAlert =
  | { kind: 'new_device'; label?: string; ip?: string; via: 'cli' | 'browser' | 'connector' }
  | { kind: 'token_replay'; label?: string; ip?: string }
  | { kind: 'bulk_read'; count: number; windowSeconds: number }
  | { kind: 'spec_finalized' | 'spec_rolled_back'; specId: string; specTitle: string };

export interface SecurityMail {
  to: string;
  subject: string;
  text: string;
}

const DEDUP_MS: Record<SecurityAlert['kind'], number> = {
  new_device: 10 * 60 * 1000,
  token_replay: 10 * 60 * 1000,
  bulk_read: 60 * 60 * 1000,
  spec_finalized: 60 * 1000,
  spec_rolled_back: 60 * 1000,
};

const lastSent = new Map<string, number>();

/** Test hook: capture mail instead of sending via Resend. */
let mailer: ((mail: SecurityMail) => Promise<void>) | null = null;
export function _setSecurityMailer(fn: ((mail: SecurityMail) => Promise<void>) | null): void {
  mailer = fn;
}
export function _resetSecurityState(): void {
  lastSent.clear();
  specReads.clear();
  bulkAlertedAt.clear();
}

function dedupKey(email: string, alert: SecurityAlert): string {
  switch (alert.kind) {
    case 'new_device': return `${email}|new_device|${alert.label ?? ''}`;
    case 'token_replay': return `${email}|token_replay|${alert.label ?? ''}`;
    case 'bulk_read': return `${email}|bulk_read`;
    default: return `${email}|${alert.kind}|${alert.specId}`;
  }
}

function render(alert: SecurityAlert, baseUrl: string): { subject: string; lines: string[] } {
  const when = new Date().toUTCString();
  const devices = `${baseUrl}/#/devices`;
  const notYou = `If this wasn't you, revoke unfamiliar devices at ${devices} and sign in again.`;
  switch (alert.kind) {
    case 'new_device': {
      const what = alert.via === 'connector' ? 'An app was connected to your Riff account'
        : alert.via === 'browser' ? 'New sign-in to your Riff account' : 'New device signed in to your Riff account';
      return {
        subject: what,
        lines: [
          `${what}.`,
          '',
          `Device: ${alert.label || 'unnamed'}`,
          ...(alert.ip ? [`From: ${alert.ip}${alert.via === 'connector' ? " (the connecting app's servers)" : ''}`] : []),
          `When: ${when}`,
          '',
          notYou,
        ],
      };
    }
    case 'token_replay':
      return {
        subject: 'A Riff login was signed out after possible token theft',
        lines: [
          'A login token for your Riff account was used after it had already been replaced.',
          'That usually means a copy of it was taken. We signed that login out.',
          '',
          `Device: ${alert.label || 'unnamed'}`,
          ...(alert.ip ? [`Seen from: ${alert.ip}`] : []),
          `When: ${when}`,
          '',
          'If one of your apps (Claude, ChatGPT, getriff) stops working, reconnect it.',
          `Review your devices at ${devices}.`,
        ],
      };
    case 'bulk_read':
      return {
        subject: 'Many Riff specs were read from your account',
        lines: [
          `${alert.count} different specs were read from your Riff account within ${alert.windowSeconds} seconds.`,
          'That is normal if you asked an agent to go through your specs.',
          `When: ${when}`,
          '',
          notYou,
        ],
      };
    case 'spec_finalized':
    case 'spec_rolled_back': {
      const verb = alert.kind === 'spec_finalized' ? 'finalized' : 'rolled back';
      return {
        subject: `Your account ${verb} "${alert.specTitle}"`,
        lines: [
          `The spec "${alert.specTitle}" was ${verb} from your Riff account.`,
          `Spec: ${baseUrl}/#/spec/${alert.specId}`,
          `When: ${when}`,
          '',
          notYou,
        ],
      };
    }
  }
}

async function deliver(email: string, alert: SecurityAlert): Promise<void> {
  await logAudit({
    event: 'security_alert',
    email,
    reason: alert.kind,
    ...('ip' in alert && alert.ip ? { ip: alert.ip } : {}),
    meta: {
      ...('label' in alert && alert.label ? { label: alert.label } : {}),
      ...('specId' in alert ? { specId: alert.specId } : {}),
      ...('count' in alert ? { count: alert.count } : {}),
    },
  });

  const key = dedupKey(email, alert);
  const now = Date.now();
  const prev = lastSent.get(key);
  if (prev !== undefined && now - prev < DEDUP_MS[alert.kind]) return;

  const prefs = await preferencesStore.getPreferences(email);
  if (!prefs.security) return;

  const [to] = filterDummyRecipients([email]);
  if (!to) return;

  const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';
  const { subject, lines } = render(alert, baseUrl);
  const text = lines.join('\n');

  lastSent.set(key, now);
  if (mailer) {
    await mailer({ to, subject, text });
    return;
  }
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return;
  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';
  await new Resend(apiKey).emails.send({ from: fromEmail, to, subject, text });
}

const inFlight = new Set<Promise<void>>();

/** Wait for alerts still being written/sent (tests, graceful shutdown). */
export async function flushSecurityAlerts(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** Fire-and-forget. Never throws, never blocks the caller. */
export function sendSecurityAlert(email: string | undefined | null, alert: SecurityAlert): Promise<void> {
  if (!email) return Promise.resolve();
  const canonical = email.toLowerCase().trim();
  const p: Promise<void> = deliver(canonical, alert)
    .catch(err => {
      console.error(`[security-alert] ${alert.kind} failed:`, (err as Error).message);
    })
    .finally(() => { inFlight.delete(p); });
  inFlight.add(p);
  return p;
}

/** Look up the spec's title, then alert. For finalize / rollback call sites. */
export function alertSpecAction(
  email: string | undefined | null,
  specId: string,
  kind: 'spec_finalized' | 'spec_rolled_back',
): Promise<void> {
  if (!email) return Promise.resolve();
  return specStore.readMeta(specId)
    .then(meta => sendSecurityAlert(email, { kind, specId, specTitle: meta.title }))
    .catch(() => sendSecurityAlert(email, { kind, specId, specTitle: specId }));
}

// --- Bulk-read detection ----------------------------------------------------

export const BULK_READ_THRESHOLD = 8;
export const BULK_READ_WINDOW_MS = 60 * 1000;

/** email → (specId → last read ms) */
const specReads = new Map<string, Map<string, number>>();
const bulkAlertedAt = new Map<string, number>();

/**
 * Called on every authorized spec read (REST and MCP both pass through
 * core/spec-authz). Counts distinct specs per user in a sliding window.
 */
export function recordSpecRead(email: string, specId: string): Promise<void> {
  const canonical = email.toLowerCase().trim();
  const now = Date.now();
  let reads = specReads.get(canonical);
  if (!reads) {
    reads = new Map();
    specReads.set(canonical, reads);
  }
  reads.set(specId, now);
  for (const [id, at] of reads) {
    if (now - at > BULK_READ_WINDOW_MS) reads.delete(id);
  }
  if (reads.size < BULK_READ_THRESHOLD) return Promise.resolve();

  const last = bulkAlertedAt.get(canonical);
  if (last !== undefined && now - last < DEDUP_MS.bulk_read) return Promise.resolve();
  bulkAlertedAt.set(canonical, now);
  return sendSecurityAlert(canonical, {
    kind: 'bulk_read',
    count: reads.size,
    windowSeconds: BULK_READ_WINDOW_MS / 1000,
  });
}

// Bound memory: drop idle users every 10 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [email, reads] of specReads) {
    for (const [id, at] of reads) if (now - at > BULK_READ_WINDOW_MS) reads.delete(id);
    if (reads.size === 0) specReads.delete(email);
  }
  for (const [k, at] of lastSent) if (now - at > 60 * 60 * 1000) lastSent.delete(k);
}, 10 * 60 * 1000).unref();
