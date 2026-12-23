/**
 * Phase 2 of the Cowork integration: authorization_code grant + PKCE.
 *
 * Exercises the full surface declared in the OAuth 2.1 conformance checklist:
 *   - Auth code TTL + single-use
 *   - PKCE S256 mandatory + mismatch rejection
 *   - redirect_uri allowlist enforcement
 *   - redirect_uri tampering between /authorize and /token
 *   - client_id binding across the code
 *   - scope escalation rejected
 *   - state echo
 *   - response_type enforcement
 *
 * These tests bypass the IdP picker by invoking the OAuth server's internal
 * mintAuthCode() directly — the federation surface is covered by
 * federation.test.ts. Here we verify the grant primitives end to end.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { createUser } from '../../src/store/user-store.js';
import {
  mintAuthCode,
  exchangeAuthCode,
  _resetAuthCodes,
  _internals,
} from '../../src/auth/oauth-server.js';
import * as oauthClientStore from '../../src/store/oauth-client-store.js';
import { DEFAULT_CLI_SCOPES, SCOPES } from '../../src/auth/scopes.js';

const COWORK_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

async function registerTestClient(app: ReturnType<typeof createApp>, name = 'Test Cowork'): Promise<string> {
  const res = await request(app)
    .post('/oauth/register')
    .send({ client_name: name, redirect_uris: [COWORK_REDIRECT] });
  return res.body.client_id as string;
}

function makePkce(): { verifier: string; challenge: string } {
  const verifier = 'verifier-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const challenge = createHash('sha256').update(verifier).digest().toString('base64url');
  return { verifier, challenge };
}

describe('Phase 2: /oauth/authorize parameter validation', () => {
  let app: ReturnType<typeof createApp>;
  let clientId: string;

  beforeEach(async () => {
    await ensureDataDir();
    await oauthClientStore._resetClientsForTests();
    app = createApp();
    _resetAuthCodes();
    clientId = await registerTestClient(app, 'My Cowork Client');
  });

  it('rejects missing redirect_uri with 400 HTML (MUST NOT redirect per RFC 6749 §4.1.2.1)', async () => {
    const res = await request(app).get('/oauth/authorize?client_id=${clientId}&state=s');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/text\/html/);
  });

  it('rejects redirect_uri not on allowlist with 400 HTML', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent('https://evil.example.com/cb')}`,
    );
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/text\/html/);
  });

  it('rejects redirect_uri with trailing slash (exact-string match required)', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT + '/')}`,
    );
    expect(res.status).toBe(400);
  });

  it('rejects redirect_uri with query tail (exact-string match required)', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT + '?x=1')}`,
    );
    expect(res.status).toBe(400);
  });

  it('rejects http:// redirect_uri (scheme must match exact string)', async () => {
    const httpVariant = COWORK_REDIRECT.replace('https://', 'http://');
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(httpVariant)}`,
    );
    expect(res.status).toBe(400);
  });

  it('redirects with error=invalid_request when client_id missing (redirect_uri valid)', async () => {
    const res = await request(app).get(
      `/oauth/authorize?state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=invalid_request');
    expect(res.headers.location).toContain('state=s');
  });

  it('redirects with error=unsupported_response_type when response_type != "code"', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=token&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=unsupported_response_type');
    expect(res.headers.location).toContain('state=s');
  });

  it('redirects with error=invalid_request when code_challenge missing (PKCE mandatory)', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=invalid_request');
  });

  it('redirects with error=invalid_request when code_challenge_method != S256 (including plain)', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=plain`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=invalid_request');
  });

  it('redirects with error=invalid_request when code_challenge_method missing', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=invalid_request');
  });

  it('redirects with error=invalid_scope when admin scope requested', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256&scope=admin`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=invalid_scope');
  });

  it('state is echoed verbatim in error redirect', async () => {
    const originalState = 'client-random-xyz-123';
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=${originalState}&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=plain`,
    );
    const loc = res.headers.location as string;
    expect(loc).toContain(`state=${originalState}`);
  });

  it('renders IdP picker HTML when all params valid and no session', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=${clientId}&state=abc&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toMatch(/Sign in with Google/);
    expect(res.text).toMatch(/My Cowork Client/);
  });
});

describe('Phase 2: authorization_code grant at /oauth/token', () => {
  beforeEach(() => {
    _resetAuthCodes();
  });

  it('happy path: exchange a freshly minted code for tokens', async () => {
    const user = await createUser({
      email: 'phase2-happy@example.com',
      displayName: 'Phase2 Happy',
      provider: { type: 'google', sub: 'goog_p2h' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'client-happy',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — client-happy',
    });
    const result = await exchangeAuthCode({
      code,
      clientId: 'client-happy',
      redirectUri: COWORK_REDIRECT,
      codeVerifier: verifier,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.access_token).toMatch(/\./); // JWT
      expect(result.body.refresh_token).toMatch(/^rrt_/);
      expect(result.body.device_id).toMatch(/^dev_/);
      expect(result.body.token_type).toBe('Bearer');
      expect(result.body.scope.split(' ').sort()).toEqual([...DEFAULT_CLI_SCOPES].sort());
    }
  });

  it('rejects reuse of the same code (single-use enforcement)', async () => {
    const user = await createUser({
      email: 'phase2-reuse@example.com',
      displayName: 'Phase2 Reuse',
      provider: { type: 'google', sub: 'goog_p2r' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — c',
    });
    const first = await exchangeAuthCode({ code, clientId: 'c', redirectUri: COWORK_REDIRECT, codeVerifier: verifier });
    expect(first.ok).toBe(true);
    const second = await exchangeAuthCode({ code, clientId: 'c', redirectUri: COWORK_REDIRECT, codeVerifier: verifier });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.body.error).toBe('invalid_grant');
      expect(second.body.error_description).toMatch(/already used/i);
    }
  });

  it('rejects PKCE mismatch with invalid_grant', async () => {
    const user = await createUser({
      email: 'phase2-pkce@example.com',
      displayName: 'Phase2 PKCE',
      provider: { type: 'google', sub: 'goog_p2p' },
    });
    const { challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — c',
    });
    const result = await exchangeAuthCode({
      code,
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeVerifier: 'wrong-verifier',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.body.error).toBe('invalid_grant');
      expect(result.body.error_description).toMatch(/PKCE/i);
    }
  });

  it('rejects redirect_uri mismatch between /authorize and /token', async () => {
    const user = await createUser({
      email: 'phase2-ru@example.com',
      displayName: 'Phase2 RU',
      provider: { type: 'google', sub: 'goog_p2ru' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — c',
    });
    const result = await exchangeAuthCode({
      code,
      clientId: 'c',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback/',
      codeVerifier: verifier,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.body.error).toBe('invalid_grant');
      expect(result.body.error_description).toMatch(/redirect_uri/);
    }
  });

  it('rejects cross-client code redemption (Client A code presented with Client B client_id)', async () => {
    const user = await createUser({
      email: 'phase2-cross@example.com',
      displayName: 'Phase2 Cross',
      provider: { type: 'google', sub: 'goog_p2c' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'client-A',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — client-A',
    });
    const result = await exchangeAuthCode({
      code,
      clientId: 'client-B',
      redirectUri: COWORK_REDIRECT,
      codeVerifier: verifier,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.body.error).toBe('invalid_grant');
      expect(result.body.error_description).toMatch(/client_id/);
    }
  });

  it('rejects expired codes (TTL enforcement)', async () => {
    const user = await createUser({
      email: 'phase2-exp@example.com',
      displayName: 'Phase2 Exp',
      provider: { type: 'google', sub: 'goog_p2e' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — c',
    });
    // Reach in and expire the entry directly — faster than sleeping 60s.
    const entry = _internals.authCodes.get(code);
    expect(entry).toBeDefined();
    if (entry) entry.expiresAt = Date.now() - 1;

    const result = await exchangeAuthCode({ code, clientId: 'c', redirectUri: COWORK_REDIRECT, codeVerifier: verifier });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.body.error).toBe('invalid_grant');
      expect(result.body.error_description).toMatch(/expired/i);
    }
  });

  it('auth code TTL is ≤60s (OAuth 2.1 §4.1.3)', () => {
    expect(_internals.AUTH_CODE_TTL_SECONDS).toBeLessThanOrEqual(60);
  });

  it('rejects unknown auth code', async () => {
    const result = await exchangeAuthCode({
      code: 'atc_does-not-exist',
      clientId: 'c',
      redirectUri: COWORK_REDIRECT,
      codeVerifier: 'v',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.body.error).toBe('invalid_grant');
      expect(result.body.error_description).toMatch(/unknown/i);
    }
  });
});

describe('Phase 2: POST /oauth/token authorization_code branch via HTTP', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await ensureDataDir();
    app = createApp();
    _resetAuthCodes();
  });

  it('exchanges a valid code + verifier through the HTTP surface', async () => {
    const user = await createUser({
      email: 'phase2-http@example.com',
      displayName: 'Phase2 HTTP',
      provider: { type: 'google', sub: 'goog_p2h2' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'http-client',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — http-client',
    });
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        client_id: 'http-client',
        redirect_uri: COWORK_REDIRECT,
        code_verifier: verifier,
      });
    expect(res.status).toBe(200);
    expect(res.body.access_token).toMatch(/\./);
    expect(res.body.token_type).toBe('Bearer');
    expect(res.body.device_id).toMatch(/^dev_/);
  });

  it('returns 400 invalid_request when required fields missing', async () => {
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'authorization_code' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });

  it('returns 400 invalid_grant on PKCE mismatch via HTTP', async () => {
    const user = await createUser({
      email: 'phase2-http-pkce@example.com',
      displayName: 'Phase2 HTTP PKCE',
      provider: { type: 'google', sub: 'goog_p2hp' },
    });
    const { challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'http-client-pkce',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — http-client-pkce',
    });
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        client_id: 'http-client-pkce',
        redirect_uri: COWORK_REDIRECT,
        code_verifier: 'definitely-not-the-right-verifier',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });
});

describe('Phase 2: consent flow and scope allowlist', () => {
  it('SCOPES.ADMIN is not in DEFAULT_CLI_SCOPES (guards scope-escalation path)', () => {
    expect(DEFAULT_CLI_SCOPES).not.toContain(SCOPES.ADMIN);
  });
});
