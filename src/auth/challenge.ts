/**
 * RFC 6750 Bearer challenge response.
 *
 * When auth fails — missing token, expired token, deprecated sck_, revoked
 * device — we return a 401 with a `WWW-Authenticate: Bearer` header in the
 * format prescribed by RFC 6750 §3, AND a JSON body that mirrors the same
 * error fields. The header is for spec-compliant clients; the body is for
 * the legacy `getriff` proxy that only knows how to print response bodies.
 * Both paths surface the same content.
 *
 * The `error` field uses RFC 6750's defined vocabulary:
 *   - missing token         → `invalid_request` (no `error` per spec — header omits it)
 *   - bad/expired/revoked   → `invalid_token`
 *   - missing scope         → `insufficient_scope`
 *
 * `error_description` carries the human-readable upgrade instruction so that
 * even an unmodified old proxy displays a useful message to the user.
 *
 * `error_uri` points at the friendly /upgrade HTML page.
 */

import type { Response } from 'express';

const REALM = 'riff';
const UPGRADE_INSTRUCTION = 'API key deprecated. Run: npm i -g getriff@latest && getriff login';
const UPGRADE_URL_PATH = '/upgrade';

export type ChallengeError = 'invalid_request' | 'invalid_token' | 'insufficient_scope';

export interface ChallengeOptions {
  /**
   * RFC 6750 error code. Omit when the request had no Authorization header at
   * all (per §3, the WWW-Authenticate response in that case must NOT include
   * an error code — the bare challenge is a request for credentials).
   */
  error?: ChallengeError;
  errorDescription?: string;
  /** Override default /upgrade URL. */
  errorUri?: string;
  /** Required scope, used when error is `insufficient_scope`. */
  scope?: string;
  /**
   * RFC 9728 §5.1 resource_metadata challenge parameter. Points at the
   * protected-resource metadata URL so discovery-capable MCP clients
   * (Anthropic Claude connectors / Cowork) can auto-negotiate the auth
   * server. Defaults to `{baseUrl}/.well-known/oauth-protected-resource`.
   * Pass `null` to suppress.
   */
  resourceMetadata?: string | null;
}

/**
 * Build the WWW-Authenticate header value per RFC 6750 §3.
 *
 * Quoting rules: parameter values are quoted strings; double-quote and
 * backslash inside descriptions must be escaped (RFC 7235 §2.1).
 */
function buildBearerHeader(opts: ChallengeOptions): string {
  const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const params: string[] = [`realm="${REALM}"`];
  if (opts.error) params.push(`error="${opts.error}"`);
  if (opts.errorDescription) params.push(`error_description="${escape(opts.errorDescription)}"`);
  if (opts.errorUri) params.push(`error_uri="${opts.errorUri}"`);
  if (opts.scope) params.push(`scope="${opts.scope}"`);
  if (opts.resourceMetadata) params.push(`resource_metadata="${opts.resourceMetadata}"`);
  return `Bearer ${params.join(', ')}`;
}

function defaultErrorUri(req?: { headers: Record<string, string | string[] | undefined>; protocol?: string; get?: (h: string) => string | undefined }): string {
  return `${baseUrl(req)}${UPGRADE_URL_PATH}`;
}

function defaultResourceMetadata(req?: { headers: Record<string, string | string[] | undefined>; protocol?: string; get?: (h: string) => string | undefined }): string {
  return `${baseUrl(req)}/.well-known/oauth-protected-resource`;
}

function baseUrl(req?: { headers: Record<string, string | string[] | undefined>; protocol?: string; get?: (h: string) => string | undefined }): string {
  if (process.env.RIFF_BASE_URL) return process.env.RIFF_BASE_URL;
  if (req?.get) {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
    const host = req.get('host');
    if (host) return `${proto}://${host}`;
  }
  return 'https://app.getriff.org';
}

/**
 * Send an RFC 6750 401 challenge. Sets the WWW-Authenticate header and a
 * mirrored JSON body with the same error fields. Use for any auth failure
 * that should trigger client re-authentication.
 */
export function send401Challenge(
  res: Response,
  opts: ChallengeOptions = {},
): void {
  const description = opts.errorDescription ?? UPGRADE_INSTRUCTION;
  const uri = opts.errorUri ?? defaultErrorUri(res.req as any);
  const resourceMetadata =
    opts.resourceMetadata === null
      ? undefined
      : opts.resourceMetadata ?? defaultResourceMetadata(res.req as any);
  const fullOpts: ChallengeOptions = {
    ...opts,
    errorDescription: description,
    errorUri: uri,
    resourceMetadata,
  };
  res.setHeader('WWW-Authenticate', buildBearerHeader(fullOpts));
  res.status(401).json({
    error: opts.error ?? 'invalid_token',
    error_description: description,
    error_uri: uri,
  });
}

/**
 * Send a 403 for an authenticated user lacking a required scope. RFC 6750
 * §3.1 specifies `insufficient_scope` is a 403, not 401.
 */
export function send403InsufficientScope(res: Response, requiredScope: string): void {
  const opts: ChallengeOptions = {
    error: 'insufficient_scope',
    errorDescription: `Missing required scope: ${requiredScope}`,
    scope: requiredScope,
    errorUri: defaultErrorUri(res.req as any),
    resourceMetadata: defaultResourceMetadata(res.req as any),
  };
  res.setHeader('WWW-Authenticate', buildBearerHeader(opts));
  res.status(403).json({
    error: 'insufficient_scope',
    error_description: opts.errorDescription,
    scope: requiredScope,
  });
}

export const _internals = { buildBearerHeader, UPGRADE_INSTRUCTION };
