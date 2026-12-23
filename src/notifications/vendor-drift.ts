/**
 * Vendor-drift alerting for OAuth redirect_uri rejections.
 *
 * An allowlist 400 on `evil.example.com` is the system working. The same 400
 * on a host inside a vendor family we deliberately onboarded (claude.*,
 * chatgpt.*) is almost certainly the vendor moving their callback out from
 * under our exact-match allowlist — the claude.ai → claude.com migration
 * failed silently for months because that signal only ever landed in the
 * access log. This module turns it into an email.
 *
 * Design constraints:
 *   - Fire-and-forget: callers `void` the promise; an alert must never block
 *     or fail an OAuth response.
 *   - Deduped per rejected URI per ALERT_DEDUP_MS (in-memory; a restart
 *     re-arming the alert is acceptable — worst case one extra email).
 *   - No-op without RESEND_API_KEY + RIFF_ADMIN_EMAIL, same posture as the
 *     rest of the notification stack.
 */

import { Resend } from 'resend';

interface VendorFamily {
  readonly vendor: string;
  /** Registrable domains; a host matches on equality or as a subdomain. */
  readonly domains: readonly string[];
}

/**
 * Vendors whose connectors we intentionally support. Kept independent of
 * REDIRECT_URI_ALLOWLIST on purpose: the allowlist encodes the callbacks we
 * accept today, this encodes who the vendor *is* — so a URI we've never seen
 * (the drift case) still maps to its vendor.
 */
const VENDOR_FAMILIES: readonly VendorFamily[] = [
  { vendor: 'anthropic', domains: ['claude.ai', 'claude.com', 'anthropic.com'] },
  { vendor: 'openai', domains: ['chatgpt.com', 'openai.com'] },
];

const ALERT_DEDUP_MS = 24 * 60 * 60 * 1000;

/** rejected URI → epoch ms of last alert sent. */
const lastAlertAt = new Map<string, number>();

export type DriftDecision =
  | 'sent'
  | 'skipped:not-vendor'
  | 'skipped:deduped'
  | 'skipped:unconfigured'
  | 'skipped:send-failed';

/** Returns the vendor family a URI's host belongs to, or null. */
export function matchVendorFamily(uri: string): string | null {
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const family of VENDOR_FAMILIES) {
    for (const domain of family.domains) {
      if (host === domain || host.endsWith(`.${domain}`)) return family.vendor;
    }
  }
  return null;
}

/**
 * Alert on a redirect_uri rejection if it looks like vendor drift. Returns
 * the decision taken (for tests and logs); never throws.
 */
export async function alertVendorDrift(params: {
  /** The known-vendor redirect_uri carried by the rejected request. */
  rejectedUri: string;
  /** Which endpoint rejected it, e.g. "POST /oauth/register". */
  endpoint: string;
  /**
   * Why the request was rejected (e.g. "unknown-field:application_type").
   * The application_type incident proved drift isn't only URI drift — a
   * vendor adding a payload field breaks DCR just as silently, so the
   * alert keys on (uri, reason), not uri alone.
   */
  reason?: string;
}): Promise<DriftDecision> {
  const vendor = matchVendorFamily(params.rejectedUri);
  if (!vendor) return 'skipped:not-vendor';

  const now = Date.now();
  const dedupKey = `${params.rejectedUri}|${params.reason ?? ''}`;
  const last = lastAlertAt.get(dedupKey);
  if (last !== undefined && now - last < ALERT_DEDUP_MS) return 'skipped:deduped';
  // Mark before sending so a burst of rejections can't race N emails out.
  lastAlertAt.set(dedupKey, now);

  console.warn(
    `[vendor-drift] ${vendor} request rejected at ${params.endpoint}${params.reason ? ` (${params.reason})` : ''}: ${params.rejectedUri}`,
  );

  const apiKey = process.env.RESEND_API_KEY;
  const adminEmail = process.env.RIFF_ADMIN_EMAIL;
  if (!apiKey || !adminEmail) return 'skipped:unconfigured';

  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';
  const subject = `[riff] vendor drift: ${vendor} callback rejected by allowlist`;
  const text = [
    `An OAuth request carrying a known-vendor redirect_uri was rejected.`,
    ``,
    `Vendor:   ${vendor}`,
    `URI:      ${params.rejectedUri}`,
    `Endpoint: ${params.endpoint}`,
    ...(params.reason ? [`Reason:   ${params.reason}`] : []),
    `Time:     ${new Date(now).toISOString()}`,
    ``,
    `This usually means the vendor changed their OAuth client behavior — a`,
    `moved callback host or a new registration field (as with Claude web's`,
    `application_type, July 2026). Their connector is likely broken for all`,
    `users until src/auth/oauth-routes.ts is updated.`,
    ``,
    `Deduped: at most one alert per (URI, reason) per 24h.`,
  ].join('\n');

  try {
    const resend = new Resend(apiKey);
    await resend.emails.send({ from: fromEmail, to: [adminEmail], subject, text });
    return 'sent';
  } catch (err) {
    console.error('[vendor-drift] alert email failed:', (err as Error).message);
    return 'skipped:send-failed';
  }
}

export function _resetVendorDriftForTests(): void {
  lastAlertAt.clear();
}

export const _internals = { VENDOR_FAMILIES, ALERT_DEDUP_MS };
