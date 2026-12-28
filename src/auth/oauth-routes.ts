import { enabled as passkeysEnabled, ownerEmail } from './account-access.js';
/**
 * Express route registration for the OAuth/federation surface.
 *
 * Adds (does NOT modify or delete existing routes — that's Phase 2):
 *
 *   GET  /device                        — page where the user enters a user_code
 *   GET  /signup                        — self-registration page (if RIFF_SELF_SIGNUP)
 *   GET  /post-auth                     — landing page after federation succeeds
 *   GET  /invite/:token              — new IdP-button invite landing page
 *
 *   POST /oauth/device                  — RFC 8628: start device authorization
 *   POST /oauth/token                   — device_code grant + refresh_token grant
 *   POST /oauth/revoke                  — revoke a device by id
 *
 *   GET  /oauth/google/start            — kick off Google federation
 *   GET  /oauth/google/callback         — Google redirect URI
 *   GET  /oauth/github/start            — kick off GitHub federation
 *   GET  /oauth/github/callback         — GitHub redirect URI
 *
 *   GET  /cli/authorize                 — loopback flow entry (used by `getriff login`)
 *
 *   POST /api/auth/email-otp/request    — send a self-signup OTP
 *   POST /api/auth/email-otp/verify     — verify the OTP, create user, set session
 *
 * The new /invite/:token route is what Phase 2 will rename to /invite/:token
 * after the legacy inline invite handler is deleted.
 */

import type { Express, Request, Response } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  startDeviceAuthorization,
  tokenForDeviceCode,
  tokenForRefreshToken,
  linkUserCodeToUser,
  findEntryByUserCode,
  revokeDeviceById,
  issueDeviceForBrowserSession,
  mintAuthCode,
  exchangeAuthCode,
  type TokenSuccess,
} from './oauth-server.js';
import { getProvider, listAvailableProviders } from './federation.js';
import {
  createOAuthState,
  consumeOAuthState,
  signSession,
  setSessionCookie,
  clearSessionCookie,
  readSessionFromRequest,
  parseCookies,
  type OAuthFlowContext,
} from './web-session.js';
import { findOrCreateUserFromFederation, findUserByEmail, findUserById, createUser } from '../store/user-store.js';
import * as inviteStore from '../store/invite-store.js';
import { isSelfSignupEnabled, mayCreateAccount } from './signup-policy.js';
import { logAudit } from './audit-log.js';
import { requestCode as requestEmailOtp, verifyCode as verifyEmailOtp } from './email-otp.js';
import { parseScopes, ALL_SCOPES, DEFAULT_CLI_SCOPES, SCOPES, type Scope } from './scopes.js';
import { authenticateToken } from '../middleware/auth.js';
import { findDevice } from '../store/token-store.js';
import {
  deviceFlowLimiter,
  tokenEndpointLimiter,
  revokeEndpointLimiter,
  deviceSubmitLimiter,
  otpRequestIpLimiter,
  otpRequestEmailLimiter,
  otpVerifyLimiter,
  authorizeEndpointLimiter,
  consentEndpointLimiter,
  registerEndpointLimiter,
} from './rate-limit.js';
import * as oauthClientStore from '../store/oauth-client-store.js';
import { alertVendorDrift, matchVendorFamily } from '../notifications/vendor-drift.js';
import { listUserDevices, revokeDevice } from '../store/token-store.js';

function getBaseUrl(req: Request): string {
  if (process.env.RIFF_BASE_URL) return process.env.RIFF_BASE_URL;
  const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol;
  return `${proto}://${req.get('host')}`;
}

function deviceLabelFromUA(ua: string | undefined): string {
  if (!ua) return 'CLI';
  const os = /Mac/i.test(ua) ? 'macOS' : /Windows/i.test(ua) ? 'Windows' : /Linux/i.test(ua) ? 'Linux' : undefined;
  return os ? `CLI — ${os}` : 'CLI';
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * HTML attribute-context escape. Used when embedding server-side strings
 * into attribute values on the PST-2026-015 form-post page. The escapes
 * cover the four chars that can break out of an attribute context:
 * `&`, `<`, `"`, and `'`.
 */
function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

// req.ip honours X-Forwarded-For only from trusted proxies ('trust proxy' in
// index.ts); the raw header is caller-controlled and must not be read here.
function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

/**
 * PST-2026-015: deliver loopback tokens to `getriff login` via an
 * auto-submitting POST form, NEVER a query-string GET redirect. Tokens in a
 * redirect URL land in browser history, the `Referer` header, and any access
 * log; RFC 9700 §2.1.2 mandates form-post delivery for native loopback clients.
 * The client loopback (src/bin/loopback.ts) accepts POST /cb only and returns
 * 405 to a GET, so any GET delivery here is BOTH a token leak and a broken login.
 *
 * This MUST be the single delivery path. There are two server sites that hand
 * tokens to the loopback — the fresh-signin federation callback and the
 * already-signed-in fast path in GET /cli/authorize. PST-2026-015 originally
 * migrated only the callback and left the fast path on the GET redirect; the
 * duplication is exactly what let the regression ship. Both now call this.
 *
 * Returns true on success. Returns false (without writing a response) if
 * `redirectUri` is not a loopback host — the caller must then 400.
 */
function deliverLoopbackTokens(
  res: Response,
  redirectUri: string,
  tokens: TokenSuccess,
  clientState: string,
): boolean {
  let loopbackUrl: URL;
  try {
    loopbackUrl = new URL(redirectUri);
  } catch {
    return false;
  }
  // Defense-in-depth: loopback must be 127.0.0.1/localhost/::1. Entry points
  // already validate via isLoopbackUri, but re-check at the delivery site so a
  // future caller can't route tokens to an arbitrary host.
  if (!['127.0.0.1', 'localhost', '::1'].includes(loopbackUrl.hostname)) {
    return false;
  }
  const formTarget = loopbackUrl.toString();
  const hiddenFields = [
    ['access_token', tokens.access_token],
    ['refresh_token', tokens.refresh_token],
    ['device_id', tokens.device_id],
    ['expires_in', String(tokens.expires_in)],
    ['scope', tokens.scope],
    ['state', clientState],
  ]
    .map(([k, v]) => `<input type="hidden" name="${escapeAttr(k)}" value="${escapeAttr(v)}">`)
    .join('\n');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Riff: completing sign-in…</title>
<style>body{font-family:system-ui;text-align:center;padding:60px;color:#333}</style>
</head><body>
<h2>Completing sign-in…</h2>
<p>If this page doesn't close automatically, <button type="submit" form="riff-cb">click here</button>.</p>
<form id="riff-cb" method="POST" action="${escapeAttr(formTarget)}">
${hiddenFields}
</form>
<script>document.getElementById('riff-cb').submit();</script>
</body></html>`);
  return true;
}

// ---------- Cowork authorization_code flow: constants + pending-consent store ----------
//
// Redirect URI allowlist. One entry per MCP-connector vendor whose OAuth
// callback we pre-trust to receive the authorization code. Expansion is
// safe (adding a vendor grandfathers existing clients); tightening is not
// (see COWORK_PLAN.md "Risk retired" section).
//
//   - Anthropic (Claude Cowork, Desktop, web, mobile): one static callback
//     documented at claude.com/docs/connectors/building/authentication.
//   - OpenAI (ChatGPT Apps): per-connector opaque ID under
//     chatgpt.com/connector/oauth/<id>. Each connector the user creates in
//     ChatGPT gets a fresh ID, so the match is an anchored regex rather
//     than a string. Scheme, host, path prefix, and ID charset+length are
//     all bounded — no query, fragment, or extra path segments allowed.

type RedirectMatcher =
  | { readonly kind: 'exact'; readonly uri: string }
  | { readonly kind: 'pattern'; readonly vendor: string; readonly re: RegExp };

const REDIRECT_URI_ALLOWLIST: readonly RedirectMatcher[] = [
  { kind: 'exact', uri: 'https://claude.ai/api/mcp/auth_callback' },
  { kind: 'exact', uri: 'https://claude.com/api/mcp/auth_callback' },
  {
    kind: 'pattern',
    vendor: 'openai-chatgpt-apps',
    re: /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/,
  },
];

function isAllowedCoworkRedirectUri(uri: string): boolean {
  if (typeof uri !== 'string') return false;
  for (const m of REDIRECT_URI_ALLOWLIST) {
    if (m.kind === 'exact' && uri === m.uri) return true;
    if (m.kind === 'pattern' && m.re.test(uri)) return true;
  }
  return false;
}

/**
 * Cap on distinct active Cowork connections per user. Enforced at consent
 * time (pre-code-mint) so the user sees the "too many connections" message
 * before clicking Allow. Re-registration from the *same* client_name is a
 * replacement (the prior device is revoked atomically at token-mint), so the
 * cap is on distinct client_names, not on total connect attempts.
 */
const MAX_COWORK_CONNECTIONS_PER_USER = 5;

const COWORK_DEVICE_LABEL_PREFIX = 'Cowork — ';

function coworkDeviceLabel(clientName: string): string {
  return `${COWORK_DEVICE_LABEL_PREFIX}${clientName}`;
}

/**
 * RFC 7591 known client-metadata fields. Fields present in the registration
 * request but not in this set are rejected (fail-closed) rather than
 * ignored, which forces Anthropic (or any future DCR caller) to coordinate
 * before introducing a field we might otherwise silently honor insecurely.
 */
const KNOWN_DCR_FIELDS: ReadonlySet<string> = new Set([
  'redirect_uris', 'token_endpoint_auth_method', 'grant_types', 'response_types',
  'client_name', 'client_uri', 'logo_uri', 'scope', 'contacts', 'tos_uri',
  'policy_uri', 'jwks_uri', 'jwks', 'software_id', 'software_version',
  'software_statement',
  // OIDC Dynamic Registration extra (not RFC 7591). Claude web began
  // sending application_type:"web" in July 2026; the fail-closed check
  // below rejected it and silently broke web-connector DCR for weeks
  // (dcr-reject logs 2026-07-28). Value-validated after the field scan.
  'application_type',
]);

const ALLOWED_DCR_GRANT_TYPES: ReadonlySet<string> = new Set([
  'authorization_code', 'refresh_token',
]);
const ALLOWED_DCR_RESPONSE_TYPES: ReadonlySet<string> = new Set(['code']);

interface PendingConsent {
  consentToken: string;
  userId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scopes: Scope[];
  clientState: string;
  createdAt: number;
  expiresAt: number;
}

const PENDING_CONSENT_TTL_SECONDS = 5 * 60;
const pendingConsents = new Map<string, PendingConsent>();

function prunePendingConsents() {
  const now = Date.now();
  for (const [k, v] of pendingConsents) if (v.expiresAt < now) pendingConsents.delete(k);
}
setInterval(prunePendingConsents, 60 * 1000).unref();

function createPendingConsent(params: Omit<PendingConsent, 'consentToken' | 'createdAt' | 'expiresAt'>): string {
  const token = randomBytes(24).toString('base64url');
  const now = Date.now();
  pendingConsents.set(token, {
    consentToken: token,
    ...params,
    createdAt: now,
    expiresAt: now + PENDING_CONSENT_TTL_SECONDS * 1000,
  });
  return token;
}

function consumePendingConsent(token: string): PendingConsent | null {
  const entry = pendingConsents.get(token);
  if (!entry) return null;
  pendingConsents.delete(token);
  if (entry.expiresAt < Date.now()) return null;
  return entry;
}

/** Human-readable scope names for the consent screen. */
const SCOPE_LABELS: Record<Scope, string> = {
  [SCOPES.SPECS_READ]: 'Read specs you participate in',
  [SCOPES.SPECS_WRITE]: 'Edit specs and open discussions on your behalf',
  [SCOPES.DM_READ]: 'Read your direct messages',
  [SCOPES.DM_WRITE]: 'Send direct messages on your behalf',
  [SCOPES.GROUPS_READ]: 'Read messages in groups you belong to',
  [SCOPES.GROUPS_WRITE]: 'Post messages to groups on your behalf',
  [SCOPES.ADMIN]: 'Administer the server (admin)',
};

/**
 * Build a redirect URL with OAuth error params per RFC 6749 §4.1.2.1. Used
 * when /authorize fails AFTER we've validated redirect_uri — failures before
 * that point must render a 400 HTML page instead.
 */
function buildErrorRedirect(redirectUri: string, error: string, state: string, description?: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  if (description) url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  return url.toString();
}

/**
 * True if adding a connection for `incomingClientName` would put this user
 * over MAX_COWORK_CONNECTIONS_PER_USER. Same-client_name reconnect counts
 * as a replacement (not an addition), so it never trips the cap.
 */
async function coworkCapExceeded(userId: string, incomingClientName: string): Promise<boolean> {
  const devices = await listUserDevices(userId);
  const activeCoworkClientNames = new Set<string>();
  for (const d of devices) {
    if (d.revokedAt) continue;
    if (!d.label?.startsWith(COWORK_DEVICE_LABEL_PREFIX)) continue;
    activeCoworkClientNames.add(d.label.slice(COWORK_DEVICE_LABEL_PREFIX.length));
  }
  if (activeCoworkClientNames.has(incomingClientName)) return false;
  return activeCoworkClientNames.size >= MAX_COWORK_CONNECTIONS_PER_USER;
}

export function registerOAuthRoutes(app: Express): void {
  // ---------- RFC 9728 protected resource metadata ----------
  // Public, no auth, static-ish JSON. Lets future clients self-discover
  // the auth server, supported scopes, and accepted bearer methods without
  // out-of-band configuration. Security review item: standards posture.
  //
  // CORS: wildcard origin. Discovery metadata is public by design, and
  // Anthropic's browser-hosted Cowork UI fetches these endpoints cross-origin
  // during custom-connector setup. Same rationale as the RFC 8414 doc.

  app.options('/.well-known/oauth-protected-resource', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).end();
  });

  app.get('/.well-known/oauth-protected-resource', (req, res) => {
    const baseUrl = getBaseUrl(req);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      resource: baseUrl,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      // Advertise only third-party-safe scopes. `admin` exists as a scope
      // for the bootstrap operator + revocation endpoints but is NEVER
      // granted to discovered clients (Cowork, DCR callers). Advertising
      // it in metadata caused Cowork to greedily request it, which our
      // /authorize endpoint then correctly rejected — breaking the flow
      // with error=invalid_scope at the CEO's first connect attempt.
      scopes_supported: DEFAULT_CLI_SCOPES,
      resource_documentation: `${baseUrl}/upgrade`,
    });
  });

  // ---------- RFC 8414 OAuth 2.0 authorization server metadata ----------
  // Advertises the currently-implemented OAuth surface only. Phase 1 of the
  // Cowork plan is metadata-only: fields here match what `/oauth/token`
  // actually supports today (device_code + refresh_token). `authorization_code`
  // grant + PKCE fields will be added in Phase 2 when the endpoint lands;
  // `registration_endpoint` in Phase 3 with DCR. Advertising endpoints that
  // 404 would break Cowork's discovery flow between phases.

  app.options('/.well-known/oauth-authorization-server', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).end();
  });

  app.get('/.well-known/oauth-authorization-server', (req, res) => {
    const baseUrl = getBaseUrl(req);
    // Issuer must match JWT `iss` claim for token-metadata consistency
    // (RFC 8414 §2). Falls through to baseUrl in dev when the env var is unset.
    const issuer = process.env.RIFF_JWT_ISSUER || baseUrl;
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      issuer,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      registration_endpoint: `${baseUrl}/oauth/register`,
      device_authorization_endpoint: `${baseUrl}/oauth/device`,
      revocation_endpoint: `${baseUrl}/oauth/revoke`,
      grant_types_supported: [
        'authorization_code',
        'urn:ietf:params:oauth:grant-type:device_code',
        'refresh_token',
      ],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      // Third-party-safe scopes only. `admin` is excluded — see comment
      // on /.well-known/oauth-protected-resource for the Cowork incident
      // that motivated this.
      scopes_supported: DEFAULT_CLI_SCOPES,
      service_documentation: `${baseUrl}/upgrade`,
    });
  });

  // ---------- RFC 7591 Dynamic Client Registration ----------
  //
  // Unauthenticated per §3.1. Input is validated strictly against RFC 7591
  // client-metadata vocabulary — unknown fields fail-closed. Every record is
  // persisted under getDataDir()/oauth-clients/ and survives restarts.
  //
  // Security posture (see COWORK_PLAN.md):
  //   - redirect_uris MUST each match a REDIRECT_URI_ALLOWLIST entry
  //     (exact-string for Claude, anchored-regex for ChatGPT Apps; see
  //     COWORK_PLAN.md "Risk retired" section).
  //   - token_endpoint_auth_method must be 'none' — public client, PKCE only.
  //   - client_id is server-generated; any client_id field in the payload
  //     is rejected as an unknown top-level field.
  //   - grant_types subset of {authorization_code, refresh_token} if present.
  //   - response_types must be {"code"} if present.
  //   - Rate-limited per IP via registerEndpointLimiter (10/hour/IP).

  app.options('/oauth/register', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    res.status(204).end();
  });

  app.post('/oauth/register', registerEndpointLimiter, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const body = (req.body ?? {}) as Record<string, unknown>;

    const logDcrReject = (reason: string): void => {
      const keys = Object.keys(body).sort().join(',');
      const redirectUris = Array.isArray(body.redirect_uris)
        ? (body.redirect_uris as unknown[])
            .map((u) => (typeof u === 'string' ? u : `<${typeof u}>`))
            .join('|')
        : `<${typeof body.redirect_uris}>`;
      console.warn(
        `[dcr-reject] ${reason} | keys=${keys} | redirect_uris=${redirectUris}`,
      );
      // Any rejection of a payload carrying a known-vendor callback is
      // potential vendor drift — regardless of WHY it was rejected. The
      // application_type incident failed on the field check with a fully
      // allowlisted claude.ai URI, so alerting only on URI rejections
      // would have missed it.
      if (Array.isArray(body.redirect_uris)) {
        const vendorUri = (body.redirect_uris as unknown[]).find(
          (u): u is string => typeof u === 'string' && matchVendorFamily(u) !== null,
        );
        if (vendorUri) {
          void alertVendorDrift({ rejectedUri: vendorUri, endpoint: 'POST /oauth/register', reason });
        }
      }
    };

    // Reject unknown top-level fields fail-closed. This blocks a future
    // Anthropic field we haven't vetted from being silently accepted with
    // whatever default semantics we'd otherwise pick.
    for (const key of Object.keys(body)) {
      if (!KNOWN_DCR_FIELDS.has(key)) {
        logDcrReject(`unknown-field:${key}`);
        res.status(400).json({
          error: 'invalid_client_metadata',
          error_description: `Unknown registration field: ${key}`,
        });
        return;
      }
    }

    // redirect_uris: required, non-empty, every entry must match the
    // REDIRECT_URI_ALLOWLIST (exact-string for Claude, anchored-regex for
    // ChatGPT Apps). Matchers are deliberately string-level (no URL
    // parsing) so trailing-slash/query-tail/fragment/scheme variants all
    // reject.
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      logDcrReject('redirect_uris:missing-or-empty');
      res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris required (non-empty array)' });
      return;
    }
    for (const uri of redirectUris) {
      if (typeof uri !== 'string' || !isAllowedCoworkRedirectUri(uri)) {
        logDcrReject(`redirect_uri:not-allowlisted:${String(uri)}`);
        res.status(400).json({
          error: 'invalid_redirect_uri',
          error_description: `redirect_uri not on allowlist: ${String(uri)}`,
        });
        return;
      }
    }

    // application_type: optional; only the two OIDC-defined values are
    // vetted. Semantically inert for us — the redirect_uri allowlist
    // already pins every callback to https vendor hosts, so web-vs-native
    // changes no behavior. Stored nowhere.
    const applicationType = body.application_type;
    if (applicationType !== undefined && applicationType !== 'web' && applicationType !== 'native') {
      logDcrReject(`application_type:unsupported:${String(applicationType)}`);
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'application_type must be "web" or "native"',
      });
      return;
    }

    // token_endpoint_auth_method: optional, but if present must be 'none'.
    const tokenEndpointAuthMethod = body.token_endpoint_auth_method;
    if (tokenEndpointAuthMethod !== undefined && tokenEndpointAuthMethod !== 'none') {
      logDcrReject(`token_endpoint_auth_method:${String(tokenEndpointAuthMethod)}`);
      res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'token_endpoint_auth_method must be "none" (public client)',
      });
      return;
    }

    // grant_types: optional, subset of {authorization_code, refresh_token}.
    let grantTypes: string[] = ['authorization_code', 'refresh_token'];
    if (body.grant_types !== undefined) {
      if (!Array.isArray(body.grant_types)) {
        logDcrReject(`grant_types:not-array:${typeof body.grant_types}`);
        res.status(400).json({ error: 'invalid_client_metadata', error_description: 'grant_types must be an array' });
        return;
      }
      for (const g of body.grant_types) {
        if (typeof g !== 'string' || !ALLOWED_DCR_GRANT_TYPES.has(g)) {
          logDcrReject(`grant_type:unsupported:${String(g)}`);
          res.status(400).json({
            error: 'invalid_client_metadata',
            error_description: `Unsupported grant_type: ${String(g)}`,
          });
          return;
        }
      }
      grantTypes = body.grant_types as string[];
    }

    // response_types: optional, must be ["code"] if present.
    let responseTypes: string[] = ['code'];
    if (body.response_types !== undefined) {
      if (!Array.isArray(body.response_types)) {
        logDcrReject(`response_types:not-array:${typeof body.response_types}`);
        res.status(400).json({ error: 'invalid_client_metadata', error_description: 'response_types must be an array' });
        return;
      }
      for (const t of body.response_types) {
        if (typeof t !== 'string' || !ALLOWED_DCR_RESPONSE_TYPES.has(t)) {
          logDcrReject(`response_type:unsupported:${String(t)}`);
          res.status(400).json({
            error: 'invalid_client_metadata',
            error_description: `Unsupported response_type: ${String(t)}`,
          });
          return;
        }
      }
      responseTypes = body.response_types as string[];
    }

    // client_name: optional per RFC; we accept any string, fall back to a
    // neutral label if absent. Content is NOT trusted — it lands in the
    // consent screen and device label, both of which escape before render.
    const clientName = typeof body.client_name === 'string' && body.client_name.trim().length > 0
      ? body.client_name.trim().slice(0, 200)
      : 'Cowork client';

    const ip = getClientIp(req);
    const record = await oauthClientStore.registerClient({
      clientName,
      redirectUris: redirectUris as string[],
      grantTypes,
      responseTypes,
      createdIp: ip,
    });
    await logAudit({
      event: 'dcr_register',
      ip,
      meta: {
        source: 'cowork',
        client_id: record.clientId,
        client_name: record.clientName,
      },
    });

    // RFC 7591 §3.2.1 client information response.
    res.status(201).json({
      client_id: record.clientId,
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      token_endpoint_auth_method: record.tokenEndpointAuthMethod,
      grant_types: record.grantTypes,
      response_types: record.responseTypes,
      client_id_issued_at: Math.floor(new Date(record.createdAt).getTime() / 1000),
    });
  });

  // ---------- /upgrade page (linked from RFC 6750 challenge error_uri) ----------

  app.get('/upgrade', (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.send(renderUpgradePage());
  });

  // ---------- Cowork authorization_code flow: /oauth/authorize + /oauth/consent ----------
  //
  // RFC 6749 §4.1 authorization code grant with RFC 7636 PKCE (S256 mandatory).
  // Used by Anthropic Claude connectors / Cowork. Phase 2 ships the grant
  // without DCR; Phase 3 adds client_id validation against a registration
  // store.

  app.get('/oauth/authorize', authorizeEndpointLimiter, async (req, res) => {
    const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : '';
    const redirectUri = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : '';
    const responseType = typeof req.query.response_type === 'string' ? req.query.response_type : '';
    const codeChallenge = typeof req.query.code_challenge === 'string' ? req.query.code_challenge : '';
    const codeChallengeMethod = typeof req.query.code_challenge_method === 'string' ? req.query.code_challenge_method : '';
    const scopeParam = typeof req.query.scope === 'string' ? req.query.scope : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';

    // Pre-redirect validations. Failures here render an HTML error page
    // (RFC 6749 §4.1.2.1 — do not redirect to an untrusted redirect_uri).
    if (!redirectUri || !isAllowedCoworkRedirectUri(redirectUri)) {
      if (redirectUri) void alertVendorDrift({ rejectedUri: redirectUri, endpoint: 'GET /oauth/authorize' });
      res.status(400).setHeader('Content-Type', 'text/html').send(
        pageShell('Invalid redirect_uri', `<h2>Invalid redirect_uri.</h2><p class="muted">This connector's redirect_uri is not on the allowlist.</p>`),
      );
      return;
    }
    if (!clientId) {
      res.redirect(buildErrorRedirect(redirectUri, 'invalid_request', state, 'client_id required'));
      return;
    }
    if (!state) {
      res.redirect(buildErrorRedirect(redirectUri, 'invalid_request', '', 'state required'));
      return;
    }

    // Phase 3: client_id MUST correspond to a prior DCR registration.
    // Unknown client_id → RFC 6749 §4.1.2.1 `unauthorized_client` redirect.
    const registeredClient = await oauthClientStore.findClient(clientId);
    if (!registeredClient) {
      res.redirect(buildErrorRedirect(redirectUri, 'unauthorized_client', state, 'client_id not registered'));
      return;
    }
    // Defense-in-depth: a registered client's redirect_uris must include the
    // one being presented (they could lie, but we check the registration
    // record anyway so a stolen client_id can't be repointed at a different
    // allowlist entry than the one the original DCR caller committed to).
    if (!registeredClient.redirectUris.includes(redirectUri)) {
      res.redirect(buildErrorRedirect(redirectUri, 'invalid_request', state, 'redirect_uri not registered for this client'));
      return;
    }
    const clientName = registeredClient.clientName;
    await oauthClientStore.touchClient(clientId);

    // Post-redirect validations: errors from here flow back via redirect.
    if (responseType !== 'code') {
      res.redirect(buildErrorRedirect(redirectUri, 'unsupported_response_type', state, 'response_type must be code'));
      return;
    }
    if (!codeChallenge) {
      res.redirect(buildErrorRedirect(redirectUri, 'invalid_request', state, 'code_challenge required (PKCE mandatory)'));
      return;
    }
    if (codeChallengeMethod !== 'S256') {
      res.redirect(buildErrorRedirect(redirectUri, 'invalid_request', state, 'code_challenge_method must be S256'));
      return;
    }

    // Scope parsing: honor the request when supplied, fall back to the CLI
    // default set. Reject admin escalation explicitly.
    const requested = scopeParam ? scopeParam.split(/\s+/).filter(Boolean) : [...DEFAULT_CLI_SCOPES];
    const validScopes = new Set<string>(DEFAULT_CLI_SCOPES);
    for (const s of requested) {
      if (!validScopes.has(s)) {
        res.redirect(buildErrorRedirect(redirectUri, 'invalid_scope', state, `Scope not granted to third-party clients: ${s}`));
        return;
      }
    }
    const scopes = requested as Scope[];

    // Already signed in? Skip the IdP picker and go straight to consent.
    let session: Awaited<ReturnType<typeof readSessionFromRequest>> = null;
    try { session = await readSessionFromRequest(req); } catch { /* stale JWT */ }
    if (session) {
      const user = await findUserById(session.userId);
      if (user) {
        // Enforce per-user cap before showing consent. Counting distinct
        // active Cowork connections (by client_name) — a fresh connect from
        // an already-connected client_name is a *replace*, not an additional
        // connection, so it shouldn't trip the cap.
        if (await coworkCapExceeded(user.userId, clientName)) {
          res.redirect(buildErrorRedirect(redirectUri, 'access_denied', state, 'Too many Cowork connections for this account. Revoke one at /devices.'));
          return;
        }
        const consentToken = createPendingConsent({
          userId: user.userId,
          clientId, clientName, redirectUri, codeChallenge, codeChallengeMethod: 'S256',
          scopes, clientState: state,
        });
        res.setHeader('Content-Type', 'text/html');
        res.send(renderConsentPage(clientName, scopes, consentToken));
        return;
      }
      clearSessionCookie(res);
    }

    // Fresh sign-in path: render IdP picker, stash authz params in OAuth state.
    res.setHeader('Content-Type', 'text/html');
    res.send(renderCoworkAuthorizePage(clientId, clientName, redirectUri, codeChallenge, state, scopes));
  });

  app.get('/oauth/authorize/start', async (req, res) => {
    const provider = req.query.provider as 'google' | 'github' | undefined;
    const clientId = typeof req.query.client_id === 'string' ? req.query.client_id : '';
    const redirectUri = typeof req.query.redirect_uri === 'string' ? req.query.redirect_uri : '';
    const codeChallenge = typeof req.query.code_challenge === 'string' ? req.query.code_challenge : '';
    const clientState = typeof req.query.state === 'string' ? req.query.state : '';
    const scopesCsv = typeof req.query.scopes === 'string' ? req.query.scopes : '';
    if (!provider || !clientId || !redirectUri || !codeChallenge || !clientState) {
      res.status(400).send('missing required params');
      return;
    }
    if (!isAllowedCoworkRedirectUri(redirectUri)) {
      void alertVendorDrift({ rejectedUri: redirectUri, endpoint: 'GET /oauth/authorize/start' });
      res.status(400).send('redirect_uri not on allowlist');
      return;
    }
    const registered = await oauthClientStore.findClient(clientId);
    if (!registered) {
      res.status(400).send('client_id not registered');
      return;
    }
    const scopes = scopesCsv.split(',').filter(Boolean);
    const oauthState = createOAuthState(provider, {
      kind: 'cowork_authz',
      clientId, clientName: registered.clientName, redirectUri, codeChallenge,
      codeChallengeMethod: 'S256',
      scopes, clientState,
    });
    const url = getProvider(provider).buildAuthUrl(oauthState, `${getBaseUrl(req)}/oauth/${provider}/callback`);
    res.redirect(url);
  });

  app.post('/oauth/consent', consentEndpointLimiter, async (req, res) => {
    const consentToken = typeof req.body?.consent_token === 'string' ? req.body.consent_token : '';
    const decision = typeof req.body?.decision === 'string' ? req.body.decision : '';
    const pending = consumePendingConsent(consentToken);
    if (!pending) {
      res.status(400).send('Invalid or expired consent token. Restart the connect flow in Cowork.');
      return;
    }

    // Session check: the browser that posts consent MUST be the same user
    // who authenticated through federation. A leaked consent_token cannot be
    // redeemed without also hijacking the session cookie (HttpOnly + SameSite).
    const session = await readSessionFromRequest(req);
    if (!session || session.userId !== pending.userId) {
      res.status(403).send('Session mismatch. Sign in again and retry.');
      return;
    }

    if (decision === 'deny') {
      await logAudit({
        event: 'federation_mismatch',
        userId: pending.userId,
        ip: getClientIp(req),
        reason: 'consent_denied',
        meta: { source: 'cowork', client_id: pending.clientId },
      });
      res.redirect(buildErrorRedirect(pending.redirectUri, 'access_denied', pending.clientState, 'User denied consent'));
      return;
    }
    if (decision !== 'allow') {
      res.status(400).send('decision must be allow or deny');
      return;
    }

    const authCode = mintAuthCode({
      userId: pending.userId,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: pending.codeChallengeMethod,
      scopes: pending.scopes,
      deviceLabel: coworkDeviceLabel(pending.clientName),
      clientName: pending.clientName,
    });
    await logAudit({
      event: 'device_authorized',
      userId: pending.userId,
      ip: getClientIp(req),
      meta: { source: 'cowork', client_id: pending.clientId, grant: 'authorization_code' },
    });
    const url = new URL(pending.redirectUri);
    url.searchParams.set('code', authCode);
    if (pending.clientState) url.searchParams.set('state', pending.clientState);
    res.redirect(url.toString());
  });

  // ---------- Device flow ----------

  app.post('/oauth/device', deviceFlowLimiter, (req, res) => {
    const baseUrl = getBaseUrl(req);
    const scopes = parseScopes(req.body?.scopes);
    const result = startDeviceAuthorization({ baseUrl, scopes });
    res.json(result);
  });

  app.post('/oauth/token', tokenEndpointLimiter, async (req, res) => {
    const grant = req.body?.grant_type;
    const ip = getClientIp(req);
    if (grant === 'authorization_code') {
      const code = req.body?.code;
      const clientId = req.body?.client_id;
      const redirectUri = req.body?.redirect_uri;
      const codeVerifier = req.body?.code_verifier;
      if (typeof code !== 'string' || typeof clientId !== 'string' || typeof redirectUri !== 'string' || typeof codeVerifier !== 'string') {
        res.status(400).json({ error: 'invalid_request', error_description: 'code, client_id, redirect_uri, code_verifier required' });
        return;
      }
      const result = await exchangeAuthCode({ code, clientId, redirectUri, codeVerifier, ip });
      if (result.ok) res.json(result.body);
      else res.status(result.status).json(result.body);
      return;
    }
    if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
      const deviceCode = req.body?.device_code;
      if (typeof deviceCode !== 'string') {
        res.status(400).json({ error: 'invalid_request', error_description: 'device_code required' });
        return;
      }
      const result = await tokenForDeviceCode({ deviceCode, ip, label: deviceLabelFromUA(req.headers['user-agent']) });
      if (result.ok) res.json(result.body);
      else res.status(result.status).json(result.body);
      return;
    }
    if (grant === 'refresh_token') {
      const refreshToken = req.body?.refresh_token;
      // device_id is OPTIONAL per RFC 6749 §6. The CLI proxy sends it
      // because it has it stored (initial exchange returns both), but
      // standards-compliant OAuth clients like Claude.ai / Cowork only
      // send refresh_token. Requiring device_id broke silent refresh for
      // every remote-MCP client — they'd hit 400 here and fall back to
      // full re-auth every 15 minutes. The token-store resolves the
      // device via the refresh-token hash when device_id is absent.
      const deviceIdRaw = req.body?.device_id;
      const deviceId = typeof deviceIdRaw === 'string' && deviceIdRaw.length > 0 ? deviceIdRaw : undefined;
      if (typeof refreshToken !== 'string') {
        res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token required' });
        return;
      }
      const result = await tokenForRefreshToken({ refreshToken, deviceId, ip });
      if (result.ok) res.json(result.body);
      else res.status(result.status).json(result.body);
      return;
    }
    res.status(400).json({ error: 'unsupported_grant_type' });
  });

  app.post('/oauth/revoke', revokeEndpointLimiter, async (req, res) => {
    const deviceId = req.body?.device_id;
    if (typeof deviceId !== 'string') {
      res.status(400).json({ error: 'invalid_request', error_description: 'device_id required' });
      return;
    }

    // Owner-only auth gate. The OAuth login routes deliberately sit outside
    // authMiddleware (they have to be reachable unauthenticated), so
    // /oauth/revoke has to validate the bearer token inline. v1.0.3 round-3
    // (PST-2026-018 final): no dev-mode bypass — auth required, full stop.
    const authHeader = req.headers['authorization'];
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401)
        .setHeader('WWW-Authenticate', 'Bearer realm="riff", error="invalid_token", error_description="Authentication required to revoke a device"')
        .json({ error: 'invalid_token', error_description: 'Authentication required' });
      return;
    }
    const user = await authenticateToken(authHeader.slice(7));
    if (!user) {
      res.status(401)
        .setHeader('WWW-Authenticate', 'Bearer realm="riff", error="invalid_token", error_description="Invalid or expired token"')
        .json({ error: 'invalid_token', error_description: 'Invalid or expired token' });
      return;
    }
    const requesterUserId = user.userId;

    // Owner check: requester must own the device they're revoking.
    const device = await findDevice(deviceId);
    if (!device) {
      // Don't leak existence — return 200 with revoked:false the same as before
      // for unknown devices. This matches the existing surface and avoids giving
      // an oracle for device-id enumeration.
      res.json({ revoked: false });
      return;
    }
    if (device.userId !== requesterUserId) {
      res.status(403).json({ error: 'forbidden', error_description: 'You do not own this device' });
      return;
    }

    const ok = await revokeDeviceById(deviceId, {
      userId: requesterUserId,
      ip: getClientIp(req),
    });
    res.json({ revoked: ok });
  });

  // ---------- Federation: Google ----------

  app.get('/oauth/google/start', (req, res) => {
    handleProviderStart(req, res, 'google');
  });

  app.get('/oauth/google/callback', async (req, res) => {
    await handleProviderCallback(req, res, 'google');
  });

  // ---------- Federation: GitHub ----------

  app.get('/oauth/github/start', (req, res) => {
    handleProviderStart(req, res, 'github');
  });

  app.get('/oauth/github/callback', async (req, res) => {
    await handleProviderCallback(req, res, 'github');
  });

  // ---------- /device page (user enters user_code) ----------

  app.get('/device', (req, res) => {
    const userCode = (req.query.user_code as string | undefined)?.trim() || '';
    // Mint a CSRF token for the device-flow form. Double-submit cookie pattern:
    // we set an HttpOnly cookie scoped to /device with SameSite=Strict, and
    // embed the same value as a hidden form field. POST /device/submit verifies
    // the two match. This blocks the RFC 8628 §5.4 device-flow phishing class
    // (attacker auto-submits a form on a malicious page with their own user_code).
    const csrfToken = randomBytes(24).toString('base64url');
    res.setHeader('Set-Cookie', `riff_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/device; Max-Age=600`);
    res.setHeader('Content-Type', 'text/html');
    res.send(renderDevicePage(getBaseUrl(req), userCode, csrfToken));
  });

  app.post('/device/submit', deviceSubmitLimiter, async (req, res) => {
    // CSRF check (double-submit cookie + Origin header). The cookie is HttpOnly
    // and Path=/device + SameSite=Strict, so attacker JS on another origin can
    // neither read it nor cause the browser to send it on a cross-site POST.
    const cookies = parseCookies(req);
    const cookieToken = cookies['riff_csrf'];
    const formToken = req.body?.csrf_token;
    if (!cookieToken || typeof formToken !== 'string' || !csrfTokensMatch(cookieToken, formToken)) {
      res.status(403).send('Invalid CSRF token');
      return;
    }
    // Defense-in-depth: if the request carries an Origin header, it must match
    // our base URL. Browsers send Origin on POST by default, so a cross-site
    // POST would be caught here even if the cookie check were bypassed somehow.
    // Note: Origin can legitimately be absent (curl, server-to-server), so we
    // only reject when present-and-mismatched, not when missing.
    const origin = req.headers['origin'];
    if (typeof origin === 'string' && origin.length > 0) {
      const baseUrl = getBaseUrl(req);
      if (origin !== baseUrl) {
        res.status(403).send('Invalid Origin');
        return;
      }
    }

    // Browser POST when the user enters a code and clicks an IdP. We stash
    // the user_code in a state entry and redirect to the chosen provider.
    const userCode = (req.body?.user_code as string | undefined)?.trim();
    const provider = req.body?.provider as 'google' | 'github' | undefined;
    if (!userCode || !provider) {
      res.status(400).send('user_code and provider required');
      return;
    }
    const entry = findEntryByUserCode(userCode);
    if (!entry) {
      res.status(404).send('Unknown or expired code');
      return;
    }
    const state = createOAuthState(provider, { kind: 'cli_device', userCode });
    const url = getProvider(provider).buildAuthUrl(state, `${getBaseUrl(req)}/oauth/${provider}/callback`);
    res.redirect(url);
  });

  // ---------- /cli/authorize (loopback flow entry point) ----------

  app.get('/cli/authorize', async (req, res) => {
    const redirectUri = req.query.redirect_uri as string | undefined;
    const clientState = req.query.state as string | undefined;
    if (!redirectUri || !clientState) {
      res.status(400).send('redirect_uri and state required');
      return;
    }
    if (!isLoopbackUri(redirectUri)) {
      res.status(400).send('redirect_uri must be a loopback address (RFC 8252 §7.3)');
      return;
    }

    // If already signed in, mint a device token immediately and redirect.
    // If the session is stale (user deleted, data-dir wiped, JWT key rotated),
    // clear the cookie and fall through to fresh OAuth.
    let session: Awaited<ReturnType<typeof readSessionFromRequest>> = null;
    try { session = await readSessionFromRequest(req); } catch { /* invalid/expired JWT */ }
    if (session) {
      const user = await findUserById(session.userId);
      if (user) {
        const tokens = await issueDeviceForBrowserSession({
          userId: session.userId,
          ip: getClientIp(req),
          label: deviceLabelFromUA(req.headers['user-agent']),
        });
        // PST-2026-015: deliver via POST form, not a query-string GET redirect.
        // This fast path (already-signed-in) is the COMMON onboarding case — a
        // user who just completed the invite link or a prior login attempt holds
        // a session cookie, so we land here. It must use the same delivery as the
        // fresh-signin callback or the loopback rejects the GET with 405.
        if (!deliverLoopbackTokens(res, redirectUri, tokens, clientState)) {
          res.status(400).send('loopback redirect_uri host mismatch');
        }
        return;
      }
      // Stale session — user no longer exists. Clear cookie, fall through to IdP picker.
      clearSessionCookie(res);
    }

    // Otherwise, render the IdP picker. Each button creates a state entry
    // tagged with the loopback context so the callback knows where to send
    // the user back.
    res.setHeader('Content-Type', 'text/html');
    res.send(renderCliAuthorizePage(getBaseUrl(req), redirectUri, clientState));
  });

  app.get('/cli/authorize/start', (req, res) => {
    const provider = req.query.provider as 'google' | 'github' | undefined;
    const redirectUri = req.query.redirect_uri as string | undefined;
    const clientState = req.query.client_state as string | undefined;
    if (!provider || !redirectUri || !clientState) {
      res.status(400).send('provider, redirect_uri, client_state required');
      return;
    }
    if (!isLoopbackUri(redirectUri)) {
      res.status(400).send('redirect_uri must be a loopback address');
      return;
    }
    const state = createOAuthState(provider, { kind: 'cli_loopback', redirectUri, clientState });
    const url = getProvider(provider).buildAuthUrl(state, `${getBaseUrl(req)}/oauth/${provider}/callback`);
    res.redirect(url);
  });

  // ---------- /oauth/logout ----------

  app.post('/oauth/logout', (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // ---------- /post-auth landing page ----------

  app.get('/post-auth', async (req, res) => {
    const session = await readSessionFromRequest(req);
    if (!session) {
      res.status(401).setHeader('Content-Type', 'text/html').send(
        `<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Not signed in.</h2></body></html>`,
      );
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    const spec = typeof req.query.spec === 'string' && /^[a-zA-Z0-9_-]+$/.test(req.query.spec) ? req.query.spec : undefined;
    res.send(renderPostAuthPage(session.email, new URL(getBaseUrl(req)).host, spec));
  });

  // ---------- /invite/:token (new IdP-button landing page) ----------

  app.get('/invite/:token', async (req, res) => {
    const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    const invite = await inviteStore.getInviteByToken(token);
    if (!invite) {
      res.status(404).setHeader('Content-Type', 'text/html').send(
        `<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Invalid invite link.</h2></body></html>`,
      );
      return;
    }
    if (invite.claimedAt) {
      res.status(200).setHeader('Content-Type', 'text/html').send(
        `<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Already claimed.</h2><p>Run <code>getriff login</code> in your terminal.</p></body></html>`,
      );
      return;
    }
    if (new Date(invite.expiresAt).getTime() < Date.now()) {
      res.status(410).setHeader('Content-Type', 'text/html').send(
        `<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>This invite has expired.</h2></body></html>`,
      );
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.send(renderInviteV2Page(getBaseUrl(req), invite.email, invite.inviterName, token));
  });

  app.get('/invite/:token/start', async (req, res) => {
    const token = Array.isArray(req.params.token) ? req.params.token[0] : req.params.token;
    const provider = req.query.provider as 'google' | 'github' | undefined;
    if (!provider) {
      res.status(400).send('provider required');
      return;
    }
    const invite = await inviteStore.getInviteByToken(token);
    if (!invite || invite.claimedAt || new Date(invite.expiresAt).getTime() < Date.now()) {
      res.status(404).send('Invalid or expired invite');
      return;
    }
    const state = createOAuthState(provider, { kind: 'invite', inviteToken: token });
    const url = getProvider(provider).buildAuthUrl(state, `${getBaseUrl(req)}/oauth/${provider}/callback`);
    res.redirect(url);
  });

  // ---------- /signup (self-registration) ----------

  if (isSelfSignupEnabled()) {
    app.get('/signup', (req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.send(renderSignupPage(getBaseUrl(req), listAvailableProviders()));
    });

    app.get('/signup/start', (req, res) => {
      const provider = req.query.provider as 'google' | 'github' | undefined;
      if (!provider) {
        res.status(400).send('provider required');
        return;
      }
      const state = createOAuthState(provider, { kind: 'signup' });
      const url = getProvider(provider).buildAuthUrl(state, `${getBaseUrl(req)}/oauth/${provider}/callback`);
      res.redirect(url);
    });

    app.post('/api/auth/email-otp/request', otpRequestIpLimiter, otpRequestEmailLimiter, async (req, res) => {
      const email = req.body?.email;
      if (typeof email !== 'string') {
        res.status(400).json({ error: 'email required' });
        return;
      }
      const out = await requestEmailOtp(email);
      res.json(out);
    });

    app.post('/api/auth/email-otp/verify', otpVerifyLimiter, async (req, res) => {
      const email = req.body?.email;
      const code = req.body?.code;
      if (typeof email !== 'string' || typeof code !== 'string') {
        res.status(400).json({ error: 'email and code required' });
        return;
      }
      const out = await verifyEmailOtp(email, code);
      if (!out.ok) {
        res.status(400).json({ error: out.reason });
        return;
      }
      // Create or fetch user, set session cookie.
      let user = await findUserByEmail(out.email);
      if (user?.disabledAt || user?.vouchedByOwner || (passkeysEnabled() && !user) || user?.providers.some(p => p.type === 'bootstrap' && p.sub === 'owner')) {
        res.sendStatus(403); return;
      }
      if (!user) {
        user = await createUser({
          email: out.email,
          displayName: out.email.split('@')[0],
          provider: { type: 'email-otp', sub: out.email },
        });
      }
      const sessionToken = await signSession(user);
      setSessionCookie(res, sessionToken, getBaseUrl(req).startsWith('https://'));
      await logAudit({
        event: 'federation_success',
        userId: user.userId,
        email: user.email,
        provider: 'email-otp',
        ip: getClientIp(req),
      });
      res.json({ ok: true, email: user.email, redirect: '/post-auth' });
    });
  }

  // ---------- Shared provider start/callback handlers ----------

  function handleProviderStart(req: Request, res: Response, provider: 'google' | 'github'): void {
    // Bare /oauth/{provider}/start is a "plain" sign-in (no invite, no cli).
    // Used by the web UI's sign-in button.
    const state = createOAuthState(provider, { kind: 'plain' });
    try {
      const url = getProvider(provider).buildAuthUrl(state, `${getBaseUrl(req)}/oauth/${provider}/callback`);
      res.redirect(url);
    } catch (err) {
      res.status(500).send(`Provider not configured: ${(err as Error).message}`);
    }
  }

  async function handleProviderCallback(req: Request, res: Response, provider: 'google' | 'github'): Promise<void> {
    const code = req.query.code as string | undefined;
    const stateParam = req.query.state as string | undefined;
    if (!code || !stateParam) {
      res.status(400).send('Missing code or state');
      return;
    }
    const context = consumeOAuthState(stateParam, provider);
    if (!context) {
      res.status(400).send('Invalid or expired state');
      return;
    }

    let identity;
    try {
      identity = await getProvider(provider).exchangeCode(
        code,
        `${getBaseUrl(req)}/oauth/${provider}/callback`,
      );
    } catch (err) {
      res.status(400).send(`Federation failed: ${escapeHtml((err as Error).message)}`);
      return;
    }

    const ip = getClientIp(req);
    await dispatchByContext({ context, provider, identity, req, res, ip });
  }

  async function dispatchByContext(args: {
    context: OAuthFlowContext;
    provider: 'google' | 'github';
    identity: { primaryEmail: string; name: string; sub: string };
    req: Request;
    res: Response;
    ip: string;
  }): Promise<void> {
    const { context, provider, identity, req, res, ip } = args;

    const account = await findUserByEmail(identity.primaryEmail);
    if (account?.disabledAt || (passkeysEnabled() && !account && identity.primaryEmail.toLowerCase() !== ownerEmail())) {
      res.status(403).send('Ask the server owner for a private spec invitation.'); return;
    }
    if (account?.vouchedByOwner && !account.providers.some(p=>p.type === provider)
      && account.allowLink !== provider + ':' + account.email) {
      res.status(403).send('The operator must approve linking this sign-in method over SSH.'); return;
    }
    if (account?.providers.some(p => p.type === 'bootstrap' && p.sub === 'owner')
      && !account.providers.some(p => p.type === provider)
      && process.env.RIFF_OWNER_LINK !== provider + ':' + account.email) {
      res.status(403).send('The operator must approve linking this sign-in method over SSH.');
      return;
    }

    if (context.kind === 'invite') {
      // STRICT primary-email match. This is the karpathy fix.
      const invite = await inviteStore.getInviteByToken(context.inviteToken);
      if (!invite) {
        res.status(404).send('Invite not found');
        return;
      }
      if (invite.claimedAt || new Date(invite.expiresAt).getTime() < Date.now()) {
        res.status(410).send('Invite already claimed or expired');
        return;
      }
      if (identity.primaryEmail !== invite.email.toLowerCase()) {
        await logAudit({
          event: 'federation_mismatch',
          email: invite.email,
          provider,
          ip,
          reason: 'invite_primary_email_mismatch',
          meta: { presented: identity.primaryEmail, expected: invite.email },
        });
        res.status(403).setHeader('Content-Type', 'text/html').send(renderMismatchPage(invite.email, identity.primaryEmail, provider));
        return;
      }
      // Serialize with revocation after the provider has verified the invited address.
      if (!await inviteStore.markInviteClaimed(context.inviteToken, true).catch(() => null)) {
        res.status(410).send('Invite expired, revoked or already used'); return;
      }
      const user = await findOrCreateUserFromFederation({
        email: identity.primaryEmail,
        displayName: identity.name,
        provider: { type: provider, sub: identity.sub },
      });
      const sessionToken = await signSession(user);
      setSessionCookie(res, sessionToken, getBaseUrl(req).startsWith('https://'));
      await logAudit({
        event: 'federation_success',
        userId: user.userId,
        email: user.email,
        provider,
        ip,
        meta: { context: 'invite' },
      });
      res.redirect(invite.specId ? '/post-auth?spec=' + encodeURIComponent(invite.specId) : '/post-auth');
      return;
    }

    // Every flow below creates an account for an unknown email, so the signup
    // policy is enforced once, here. Existing users always pass.
    if (!(await findUserByEmail(identity.primaryEmail)) && !(await mayCreateAccount(identity.primaryEmail))) {
      await logAudit({
        event: 'signup_denied',
        email: identity.primaryEmail,
        provider,
        ip,
        reason: 'self_signup_disabled',
        meta: { context: context.kind },
      });
      res.status(403).setHeader('Content-Type', 'text/html').send(renderSignupDeniedPage(identity.primaryEmail));
      return;
    }

    if (context.kind === 'cli_device') {
      // The user came in via the device flow — find or create the user, then
      // link the user_code to them so the polling client can complete.
      const user = await findOrCreateUserFromFederation({
        email: identity.primaryEmail,
        displayName: identity.name,
        provider: { type: provider, sub: identity.sub },
      });
      const link = linkUserCodeToUser(context.userCode, user.userId);
      if (!link.ok) {
        res.status(400).setHeader('Content-Type', 'text/html').send(
          `<html><body style="font-family:system-ui;text-align:center;padding:60px"><h2>Could not authorize: ${link.reason}</h2></body></html>`,
        );
        return;
      }
      await logAudit({
        event: 'device_authorized',
        userId: user.userId,
        email: user.email,
        provider,
        ip,
        meta: { user_code: context.userCode },
      });
      res.setHeader('Content-Type', 'text/html').send(
        `<html><body style="font-family:system-ui;text-align:center;padding:60px">
         <h2>Device authorized.</h2>
         <p>You can return to your terminal — it should finish setup in a few seconds.</p>
         </body></html>`,
      );
      return;
    }

    if (context.kind === 'cli_loopback') {
      const user = await findOrCreateUserFromFederation({
        email: identity.primaryEmail,
        displayName: identity.name,
        provider: { type: provider, sub: identity.sub },
      });
      const tokens = await issueDeviceForBrowserSession({ userId: user.userId, ip, label: deviceLabelFromUA(req.headers['user-agent']) });
      const sessionToken = await signSession(user);
      setSessionCookie(res, sessionToken, getBaseUrl(req).startsWith('https://'));
      await logAudit({
        event: 'federation_success',
        userId: user.userId,
        email: user.email,
        provider,
        ip,
        meta: { context: 'cli_loopback' },
      });
      // PST-2026-015: deliver tokens to the loopback via POST form, not a
      // query-string GET redirect. Shared with the already-signed-in fast path
      // in GET /cli/authorize so the two delivery sites can never drift again.
      if (!deliverLoopbackTokens(res, context.redirectUri, tokens, context.clientState)) {
        res.status(400).send('loopback redirect_uri host mismatch');
      }
      return;
    }

    if (context.kind === 'cowork_authz') {
      const user = await findOrCreateUserFromFederation({
        email: identity.primaryEmail,
        displayName: identity.name,
        provider: { type: provider, sub: identity.sub },
      });
      // Defense-in-depth: re-validate redirect_uri + client_id here even
      // though /authorize already checked. A buggy /authorize/start or a
      // stale OAuth state could otherwise leak this into the consent flow.
      if (!isAllowedCoworkRedirectUri(context.redirectUri)) {
        void alertVendorDrift({ rejectedUri: context.redirectUri, endpoint: 'federation callback (cowork_authz)' });
        res.status(400).send('redirect_uri no longer on allowlist');
        return;
      }
      const registered = await oauthClientStore.findClient(context.clientId);
      if (!registered) {
        res.redirect(buildErrorRedirect(context.redirectUri, 'unauthorized_client', context.clientState, 'client_id no longer registered'));
        return;
      }
      // Filter incoming scopes against DEFAULT_CLI_SCOPES again — admin must
      // not slip in via a tampered state entry.
      const validScopeSet = new Set<string>(DEFAULT_CLI_SCOPES);
      const grantedScopes = (context.scopes as string[]).filter((s): s is Scope => validScopeSet.has(s));
      if (grantedScopes.length !== context.scopes.length) {
        res.redirect(buildErrorRedirect(context.redirectUri, 'invalid_scope', context.clientState, 'Scope filter mismatch'));
        return;
      }
      if (await coworkCapExceeded(user.userId, registered.clientName)) {
        res.redirect(buildErrorRedirect(context.redirectUri, 'access_denied', context.clientState, 'Too many Cowork connections for this account.'));
        return;
      }
      const sessionToken = await signSession(user);
      setSessionCookie(res, sessionToken, getBaseUrl(req).startsWith('https://'));
      await logAudit({
        event: 'federation_success',
        userId: user.userId,
        email: user.email,
        provider,
        ip,
        meta: { context: 'cowork_authz', source: 'cowork', client_id: context.clientId, client_name: registered.clientName },
      });
      const consentToken = createPendingConsent({
        userId: user.userId,
        clientId: context.clientId,
        clientName: registered.clientName,
        redirectUri: context.redirectUri,
        codeChallenge: context.codeChallenge,
        codeChallengeMethod: 'S256',
        scopes: grantedScopes,
        clientState: context.clientState,
      });
      res.setHeader('Content-Type', 'text/html');
      res.send(renderConsentPage(registered.clientName, grantedScopes, consentToken));
      return;
    }

    if (context.kind === 'signup' || context.kind === 'plain') {
      const user = await findOrCreateUserFromFederation({
        email: identity.primaryEmail,
        displayName: identity.name,
        provider: { type: provider, sub: identity.sub },
      });
      const sessionToken = await signSession(user);
      setSessionCookie(res, sessionToken, getBaseUrl(req).startsWith('https://'));
      await logAudit({
        event: 'federation_success',
        userId: user.userId,
        email: user.email,
        provider,
        ip,
        meta: { context: context.kind },
      });
      // Plain/signup sign-in from web UI — redirect to SPA root.
      // /post-auth is kept for CLI-oriented flows.
      res.redirect('/');
      return;
    }
  }
}

function isLoopbackUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol !== 'http:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

/** Constant-time CSRF token comparison. */
function csrfTokensMatch(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

// ---------- Page renderers (inline HTML — small enough not to warrant separate files) ----------

function pageShell(title: string, body: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: system-ui; max-width: 480px; margin: 0 auto; padding: 48px 20px; color: #333; }
  h2 { margin: 0 0 12px; }
  p { margin: 8px 0; }
  .muted { color: #888; font-size: 13px; }
  .btn { display: block; width: 100%; background: #000; color: #fff; border: none; border-radius: 6px; padding: 14px; font-size: 15px; cursor: pointer; margin: 10px 0; text-decoration: none; text-align: center; box-sizing: border-box; }
  .btn.gh { background: #24292e; }
  .btn.otp { background: #555; }
  .btn:hover { opacity: 0.9; }
  input[type=text] { width: 100%; padding: 12px; font-size: 16px; font-family: monospace; border: 1px solid #ccc; border-radius: 6px; box-sizing: border-box; text-transform: uppercase; }
  .divider { border: none; border-top: 1px solid #eee; margin: 24px 0; }
</style></head><body>${body}</body></html>`;
}

function renderDevicePage(baseUrl: string, prefilled: string, csrfToken: string): string {
  const safe = escapeHtml(prefilled);
  const safeCsrf = escapeHtml(csrfToken);
  return pageShell(
    'Authorize device',
    `<h2>Authorize this device</h2>
     <p class="muted">Enter the code shown in your terminal:</p>
     <form method="POST" action="/device/submit">
       <input type="hidden" name="csrf_token" value="${safeCsrf}">
       <input type="text" name="user_code" value="${safe}" placeholder="ABCD-1234" autofocus required>
       <p class="muted" style="margin-top:16px">Sign in to authorize:</p>
       ${listAvailableProviders().includes('google') ? `<button class="btn" type="submit" name="provider" value="google">Sign in with Google</button>` : ''}
       ${listAvailableProviders().includes('github') ? `<button class="btn gh" type="submit" name="provider" value="github">Sign in with GitHub</button>` : (listAvailableProviders().length ? '' : '<p>Sign-in is not configured. Contact the server operator.</p>')}
     </form>`,
  );
}

function passkeyButton() {
  return passkeysEnabled() ? '<button class="btn" id="passkey-login">Sign in with passkey</button><p id="message"></p><script type="module" src="/passkey.js"></script>' : '';
}

function renderCoworkAuthorizePage(clientId: string, clientName: string, redirectUri: string, codeChallenge: string, state: string, scopes: string[]): string {
  const qs = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    state,
    scopes: scopes.join(','),
  });
  const safeClientName = escapeHtml(clientName);
  return pageShell(
    'Sign in to connect Cowork',
    `<h2>Sign in to Riff</h2>
     ${passkeyButton()}
     <p class="muted"><strong>${safeClientName}</strong> is requesting access to your Riff account. Sign in to review what it will be able to do.</p>
     ${listAvailableProviders().includes('google') ? `<a class="btn" href="/oauth/authorize/start?provider=google&${qs.toString()}">Sign in with Google</a>` : ''}
     ${listAvailableProviders().includes('github') ? `<a class="btn gh" href="/oauth/authorize/start?provider=github&${qs.toString()}">Sign in with GitHub</a>` : (passkeysEnabled() || listAvailableProviders().length ? '' : '<p>Sign-in is not configured. Contact the server operator.</p>')}`,
  );
}

function renderConsentPage(clientName: string, scopes: Scope[], consentToken: string): string {
  const safeClientName = escapeHtml(clientName);
  const safeToken = escapeAttr(consentToken);
  const scopeList = scopes
    .map(s => `<li>${escapeHtml(SCOPE_LABELS[s] ?? s)}</li>`)
    .join('\n');
  return pageShell(
    'Authorize Cowork',
    `<h2>Allow ${safeClientName} to access your Riff account?</h2>
     <p class="muted"><strong>${safeClientName}</strong> is asking to:</p>
     <ul style="margin:12px 0 24px;padding-left:20px;color:#333;line-height:1.6">
       ${scopeList}
     </ul>
     <p class="muted">You can revoke this access at any time from <a href="/">your Riff account</a> → Devices.</p>
     <form method="POST" action="/oauth/consent" style="margin-top:24px">
       <input type="hidden" name="consent_token" value="${safeToken}">
       <button class="btn" type="submit" name="decision" value="allow">Allow</button>
       <button class="btn" type="submit" name="decision" value="deny" style="background:#aa2a2a">Deny</button>
     </form>`,
  );
}

function renderCliAuthorizePage(baseUrl: string, redirectUri: string, clientState: string): string {
  const ru = encodeURIComponent(redirectUri);
  const cs = encodeURIComponent(clientState);
  return pageShell(
    'Sign in to Riff',
    `<h2>Sign in to Riff</h2>
     ${passkeyButton()}
     <p class="muted">Choose how to sign in. We'll send you back to your terminal.</p>
     ${listAvailableProviders().includes('google') ? `<a class="btn" href="/cli/authorize/start?provider=google&redirect_uri=${ru}&client_state=${cs}">Sign in with Google</a>` : ''}
     ${listAvailableProviders().includes('github') ? `<a class="btn gh" href="/cli/authorize/start?provider=github&redirect_uri=${ru}&client_state=${cs}">Sign in with GitHub</a>` : (passkeysEnabled() || listAvailableProviders().length ? '' : '<p>Sign-in is not configured. Contact the server operator.</p>')}`,
  );
}

function renderInviteV2Page(baseUrl: string, invitedEmail: string, inviterName: string, token: string): string {
  const safeName = escapeHtml(inviterName);
  const safeEmail = escapeHtml(invitedEmail);
  return pageShell(
    `Riff invite from ${inviterName}`,
    `<h2>${safeName} invited you to Riff.</h2>
     <p class="muted">We invited <strong>${safeEmail}</strong>. To finish setup, sign in with the matching account:</p>
     ${listAvailableProviders().includes('google') ? `<a class="btn" href="/invite/${encodeURIComponent(token)}/start?provider=google">Sign in with Google</a>` : ''}
     ${listAvailableProviders().includes('github') ? `<a class="btn gh" href="/invite/${encodeURIComponent(token)}/start?provider=github">Sign in with GitHub</a>` : (listAvailableProviders().length ? '' : '<p>Sign-in is not configured. Contact the server operator.</p>')}
     <p class="muted">If your Google or GitHub primary email isn't <strong>${safeEmail}</strong>, ask ${safeName} to re-send to the right address.</p>`,
  );
}

function renderPostAuthPage(email: string, server: string, spec?: string): string {
  const safe = escapeHtml(email);
  const safeServer = escapeHtml(server);
  return pageShell(
    'Signed in',
    `<h2>Signed in as ${safe}.</h2>
     ${spec ? `<p><a href="/#/spec/${encodeURIComponent(spec)}">Open the shared spec</a></p>` : ''}
     <p>To finish setup, run this in your terminal:</p>
     <p style="font-family:monospace;background:#f4f4f4;padding:12px 16px;border-radius:6px;">npm i -g getriff@latest &amp;&amp; getriff login ${safeServer}</p>
     <p class="muted">Already logged in on this machine? You can close this tab.</p>`,
  );
}

function renderMismatchPage(invitedEmail: string, presentedEmail: string, provider: string): string {
  const inv = escapeHtml(invitedEmail);
  const pres = escapeHtml(presentedEmail);
  return pageShell(
    'Email mismatch',
    `<h2>That account doesn't match the invite.</h2>
     <p>We invited <strong>${inv}</strong>.</p>
     <p>Your ${escapeHtml(provider)} primary email is <strong>${pres}</strong>.</p>
     <p>Use the invited account, or ask the inviter to re-send to <strong>${pres}</strong>.</p>`,
  );
}

function renderUpgradePage(): string {
  return pageShell(
    'Riff: upgrade required',
    `<h2>Your Riff CLI needs an upgrade.</h2>
     <p>We've replaced static API keys with OAuth 2.0 sign-in via Google or GitHub.
        Your existing key has been deprecated.</p>
     <p>To upgrade, run this in your terminal:</p>
     <p style="font-family:monospace;background:#f4f4f4;padding:14px 16px;border-radius:6px;font-size:14px">npm i -g getriff@latest && getriff login</p>
     <p class="muted">A browser window will open. Sign in with the same email you used before, and your CLI will pick up where it left off.</p>
     <hr class="divider">
     <p class="muted">Why? Static keys had no recourse if they leaked. The new flow uses short-lived tokens that you can revoke per device. Reasoning at <a href="https://datatracker.ietf.org/doc/html/rfc6750">RFC 6750</a>.</p>`,
  );
}

function renderSignupDeniedPage(email: string): string {
  return pageShell(
    'Invite needed',
    `<h2>This Riff server is invite-only.</h2>
     <p>You signed in as <strong>${escapeHtml(email)}</strong>, which has no account or pending invite here.</p>
     <p class="muted">Ask someone on this server to invite that address, then sign in again.</p>`,
  );
}

function renderSignupPage(baseUrl: string, providers: string[]): string {
  const buttons: string[] = [];
  if (providers.includes('google')) buttons.push(`<a class="btn" href="/signup/start?provider=google">Sign up with Google</a>`);
  if (providers.includes('github')) buttons.push(`<a class="btn gh" href="/signup/start?provider=github">Sign up with GitHub</a>`);
  buttons.push(`<button class="btn otp" type="button" onclick="document.getElementById('otp').style.display='block'">Sign up with email</button>`);
  return pageShell(
    'Sign up for Riff',
    `<h2>Sign up for Riff</h2>
     ${buttons.join('\n')}
     <div id="otp" style="display:none;margin-top:16px">
       <input type="text" id="email" placeholder="you@example.com" style="text-transform:none">
       <button class="btn" type="button" onclick="reqOtp()">Send code</button>
       <input type="text" id="code" placeholder="6-digit code">
       <button class="btn" type="button" onclick="verOtp()">Verify</button>
     </div>
     <script>
       async function reqOtp() {
         const email = document.getElementById('email').value;
         const r = await fetch('/api/auth/email-otp/request', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email}) });
         alert(r.ok ? 'Code sent.' : 'Failed to send code.');
       }
       async function verOtp() {
         const email = document.getElementById('email').value;
         const code = document.getElementById('code').value;
         const r = await fetch('/api/auth/email-otp/verify', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email, code}) });
         if (r.ok) { location.href = '/post-auth'; } else { alert('Verification failed.'); }
       }
     </script>`,
  );
}
