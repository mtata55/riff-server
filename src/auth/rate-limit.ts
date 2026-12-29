import { createHash } from 'node:crypto';
/**
 * Rate limiters for the unauthenticated OAuth and OTP surface.
 *
 * These endpoints sit outside authMiddleware (they have to be reachable
 * without credentials to bootstrap auth), so a misbehaving or malicious client
 * can hammer them without an account. Each limiter is per-IP except the OTP
 * request limiter, which is per-email + per-IP layered.
 *
 * Numbers chosen to leave plenty of headroom for legitimate use:
 *   - device flow: a CLI session creates one device code and polls a token
 *     endpoint every 5s for up to 10 minutes (~120 polls).
 *   - revoke: rare action, ~once per session.
 *   - OTP request: 3/email/hour (matches the email-otp.ts:13 docstring promise)
 *     and 10/IP/hour (cap shared workstations from being abused).
 *   - OTP verify: 10/email/10min (the 5-attempt limit per code is already
 *     enforced inside verifyCode; this caps cross-code attempts).
 */

import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';

// req.ip honours X-Forwarded-For only from proxies trusted via the app's
// 'trust proxy' setting (see index.ts). Reading the header directly let any
// caller pick their own IP and so their own rate-limit bucket.
function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/**
 * Test-mode bypass. The limiter instances are module-level and keyed by IP,
 * so state persists across test files and burns through budgets. Setting
 * RIFF_DISABLE_RATE_LIMIT=true short-circuits every limiter; tests that
 * specifically verify rate-limit behavior must clear/restore the env var
 * themselves around the assertion.
 */
function isRateLimitDisabled(): boolean {
  return process.env.RIFF_DISABLE_RATE_LIMIT === 'true';
}

/** Common config: standard headers, no legacy, 429 JSON. */
const common = {
  standardHeaders: 'draft-7' as const,
  legacyHeaders: false,
  message: { error: 'rate_limited', error_description: 'Too many requests. Slow down.' },
  keyGenerator: (req: Request) => clientIp(req),
  skip: isRateLimitDisabled,
};

export const deviceFlowLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 30,
});

export const tokenEndpointLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 60, // ~12 polls/min legit, 5x headroom
});

export const revokeEndpointLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 10,
});

export const deviceSubmitLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 20,
});

/**
 * OTP request: layered limiters. The IP one runs first to cap shared
 * workstations / NAT egress; the email one runs second to enforce the
 * per-mailbox guarantee from the docstring.
 */
export const otpRequestIpLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: 10,
});

export const otpRequestEmailLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: 3,
  keyGenerator: (req: Request) => {
    const email = (req.body?.email as string | undefined)?.toLowerCase().trim();
    // Fall back to IP if no email provided so the limiter still degrades safely.
    // express-rate-limit v8+ requires IPv6-safe keys when keying on IP.
    return email && email.length > 0 ? `email:${email}` : ipKeyGenerator(clientIp(req));
  },
});

export const otpVerifyLimiter = rateLimit({
  ...common,
  windowMs: 10 * 60 * 1000,
  limit: 10,
  keyGenerator: (req: Request) => {
    const email = (req.body?.email as string | undefined)?.toLowerCase().trim();
    return email && email.length > 0 ? `email:${email}` : ipKeyGenerator(clientIp(req));
  },
});

/**
 * /oauth/authorize throttle. Legitimate traffic is one request per Cowork
 * connect attempt — a burst of 30/min/IP covers retries and accidental
 * double-clicks without exposing the endpoint as an amplifier for abuse.
 */
export const authorizeEndpointLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 30,
});

/**
 * /oauth/consent throttle. The consent POST is a single click per flow; cap
 * at 20/min/IP to stop automated allow-spam if a session cookie leaks.
 */
export const consentEndpointLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 20,
});

/**
 * /oauth/register throttle. DCR is unauthenticated per RFC 7591 §3.1, so a
 * flood attacker can hammer it without an account. Legitimate Cowork usage
 * is one registration per tenant per connect — 10/hour/IP leaves plenty of
 * headroom while making a spam pattern expensive.
 */
export const registerEndpointLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: 10,
});

export const passkeyLimiter = rateLimit({
  ...common, windowMs:60_000, limit:40,
  keyGenerator: (req: Request) => ipKeyGenerator(clientIp(req)),
});

// Bound attempts across IPs without keeping bearer credentials in limiter keys.
export const cliAttemptLimiter = rateLimit({
  ...common, windowMs:60_000, limit:15,
  keyGenerator: (req:Request) => {
    const key = req.params.hash ?? req.get('authorization') ?? req.body?.secret;
    return typeof key === 'string' ? createHash('sha256').update(key).digest('hex') : ipKeyGenerator(clientIp(req));
  },
});
