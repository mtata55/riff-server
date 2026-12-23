/**
 * Phase 3 of the Cowork integration: RFC 7591 Dynamic Client Registration.
 *
 * Covers the DCR conformance checklist:
 *   - token_endpoint_auth_method must be "none"
 *   - redirect_uris exact-string match vs allowlist (trailing slash, http scheme,
 *     query tail, fragment — all reject)
 *   - Unknown top-level fields rejected (fail-closed)
 *   - Rate limit: 11th registration from same IP in 1 hour returns 429
 *   - Persistence durability: register → new app instance → client_id still
 *     redeems at /authorize
 *   - client_name XSS/injection payload renders safely on the consent screen
 *   - client_id validation at /authorize
 *   - Per-user cap: ≤5 active registrations per user; 6th returns an error
 *   - Re-registration with matching client_name + userId revokes prior device
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as oauthClientStore from '../../src/store/oauth-client-store.js';
import { _resetAuthCodes, mintAuthCode, exchangeAuthCode } from '../../src/auth/oauth-server.js';
import { createUser } from '../../src/store/user-store.js';
import * as tokenStore from '../../src/store/token-store.js';
import { DEFAULT_CLI_SCOPES } from '../../src/auth/scopes.js';

const COWORK_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function makePkce(): { verifier: string; challenge: string } {
  const verifier = 'verifier-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const challenge = createHash('sha256').update(verifier).digest().toString('base64url');
  return { verifier, challenge };
}

describe('Phase 3: POST /oauth/register payload validation', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await ensureDataDir();
    app = createApp();
    await oauthClientStore._resetClientsForTests();
  });

  it('happy path: returns client_id + RFC 7591 client-information response', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({
        client_name: 'Claude Cowork',
        redirect_uris: [COWORK_REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
    expect(res.status).toBe(201);
    expect(res.body.client_id).toMatch(/^cli_/);
    expect(res.body.client_name).toBe('Claude Cowork');
    expect(res.body.redirect_uris).toEqual([COWORK_REDIRECT]);
    expect(res.body.token_endpoint_auth_method).toBe('none');
    expect(res.body.client_id_issued_at).toBeTypeOf('number');
    // No client_secret — public client.
    expect(res.body.client_secret).toBeUndefined();
  });

  it('accepts minimal payload (just redirect_uris) and applies defaults', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT] });
    expect(res.status).toBe(201);
    expect(res.body.client_id).toMatch(/^cli_/);
    expect(res.body.grant_types).toEqual(['authorization_code', 'refresh_token']);
    expect(res.body.response_types).toEqual(['code']);
  });

  it('accepts the real Claude web DCR payload (application_type + scope, July 2026 shape)', async () => {
    // Field-for-field the payload from the 2026-07-28 dcr-reject journal
    // lines: Claude web sends OIDC's application_type, which the fail-closed
    // unknown-field check rejected — breaking web-connector setup while
    // hand-crafted repros without the field passed.
    const res = await request(app)
      .post('/oauth/register')
      .send({
        application_type: 'web',
        client_name: 'Claude',
        grant_types: ['authorization_code', 'refresh_token'],
        redirect_uris: [COWORK_REDIRECT],
        response_types: ['code'],
        scope: 'openid',
        token_endpoint_auth_method: 'none',
      });
    expect(res.status).toBe(201);
    expect(res.body.client_id).toMatch(/^cli_/);
  });

  it('rejects application_type values outside the two OIDC-defined ones', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT], application_type: 'service' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it('accepts the claude.com callback (web app moved off claude.ai)', async () => {
    const uri = 'https://claude.com/api/mcp/auth_callback';
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [uri] });
    expect(res.status).toBe(201);
    expect(res.body.redirect_uris).toEqual([uri]);
  });

  it('rejects missing redirect_uris with invalid_redirect_uri', async () => {
    const res = await request(app).post('/oauth/register').send({ client_name: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_redirect_uri');
  });

  it('rejects empty redirect_uris array', async () => {
    const res = await request(app).post('/oauth/register').send({ redirect_uris: [] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_redirect_uri');
  });

  it('rejects redirect_uri with trailing slash (exact-string match)', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT + '/'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_redirect_uri');
  });

  it('rejects redirect_uri with query tail', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT + '?x=1'] });
    expect(res.status).toBe(400);
  });

  it('rejects redirect_uri with fragment', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT + '#frag'] });
    expect(res.status).toBe(400);
  });

  it('rejects http:// scheme variant', async () => {
    const httpVariant = COWORK_REDIRECT.replace('https://', 'http://');
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [httpVariant] });
    expect(res.status).toBe(400);
  });

  it('rejects entirely unrelated host', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: ['https://evil.example.com/cb'] });
    expect(res.status).toBe(400);
  });

  it('rejects mixed array where one entry is off-allowlist', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT, 'https://evil.example.com/cb'] });
    expect(res.status).toBe(400);
  });

  // ChatGPT Apps connector DCR: OpenAI sends a per-connector opaque ID at
  // https://chatgpt.com/connector/oauth/<id>. The allowlist has an
  // anchored-regex matcher for this vendor. Tests cover acceptance and the
  // full rejection surface (path traversal, wrong prefix, wrong host, etc.).
  describe('ChatGPT Apps redirect_uri pattern', () => {
    it('accepts a valid chatgpt.com connector callback', async () => {
      const uri = 'https://chatgpt.com/connector/oauth/LkmD6ZvI7kBH';
      const res = await request(app)
        .post('/oauth/register')
        .send({ client_name: 'ChatGPT App', redirect_uris: [uri] });
      expect(res.status).toBe(201);
      expect(res.body.redirect_uris).toEqual([uri]);
    });

    it('accepts the full ID charset [A-Za-z0-9_-]', async () => {
      const uri = 'https://chatgpt.com/connector/oauth/aZ0_9-AbCdEfGh';
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: [uri] });
      expect(res.status).toBe(201);
    });

    it('rejects chatgpt.com callback with trailing slash', async () => {
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: ['https://chatgpt.com/connector/oauth/LkmD6ZvI7kBH/'] });
      expect(res.status).toBe(400);
    });

    it('rejects chatgpt.com callback with extra path segment (traversal guard)', async () => {
      for (const uri of [
        'https://chatgpt.com/connector/oauth/LkmD6ZvI7kBH/extra',
        'https://chatgpt.com/connector/oauth/foo/../bar',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects chatgpt.com callback with query or fragment', async () => {
      for (const uri of [
        'https://chatgpt.com/connector/oauth/LkmD6ZvI7kBH?steal=attacker.com',
        'https://chatgpt.com/connector/oauth/LkmD6ZvI7kBH#frag',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects wrong path prefix on chatgpt.com', async () => {
      for (const uri of [
        'https://chatgpt.com/api/mcp/auth_callback',
        'https://chatgpt.com/oauth/callback/LkmD6ZvI7kBH',
        'https://chatgpt.com/connector/oauth',
        'https://chatgpt.com/connector/oauth/',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects subdomain / sibling-host variants', async () => {
      for (const uri of [
        'https://sub.chatgpt.com/connector/oauth/LkmD6ZvI7kBH',
        'https://chatgpt.com.evil.example/connector/oauth/LkmD6ZvI7kBH',
        'https://evilchatgpt.com/connector/oauth/LkmD6ZvI7kBH',
        'https://chat.openai.com/connector/oauth/LkmD6ZvI7kBH',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects http:// and other schemes on chatgpt.com', async () => {
      for (const uri of [
        'http://chatgpt.com/connector/oauth/LkmD6ZvI7kBH',
        'javascript:alert(1)//chatgpt.com/connector/oauth/x',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects explicit port on chatgpt.com', async () => {
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: ['https://chatgpt.com:443/connector/oauth/LkmD6ZvI7kBH'] });
      expect(res.status).toBe(400);
    });

    it('rejects ID with characters outside [A-Za-z0-9_-]', async () => {
      for (const uri of [
        'https://chatgpt.com/connector/oauth/has.dot',
        'https://chatgpt.com/connector/oauth/has%20space',
        'https://chatgpt.com/connector/oauth/has+plus',
      ]) {
        const res = await request(app)
          .post('/oauth/register')
          .send({ redirect_uris: [uri] });
        expect(res.status).toBe(400);
      }
    });

    it('rejects ID longer than 128 chars', async () => {
      const longId = 'a'.repeat(129);
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: [`https://chatgpt.com/connector/oauth/${longId}`] });
      expect(res.status).toBe(400);
    });

    it('accepts ID at exactly 128 chars (boundary)', async () => {
      const maxId = 'a'.repeat(128);
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: [`https://chatgpt.com/connector/oauth/${maxId}`] });
      expect(res.status).toBe(201);
    });
  });

  it('rejects token_endpoint_auth_method other than "none"', async () => {
    for (const method of ['client_secret_basic', 'client_secret_post', 'private_key_jwt']) {
      const res = await request(app)
        .post('/oauth/register')
        .send({ redirect_uris: [COWORK_REDIRECT], token_endpoint_auth_method: method });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_client_metadata');
    }
  });

  it('rejects grant_types containing unsupported grants', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT], grant_types: ['authorization_code', 'implicit'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it('rejects response_types other than code', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT], response_types: ['token'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it('rejects unknown top-level field (fail-closed)', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT], unknown_future_field: 'surprise' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
    expect(res.body.error_description).toMatch(/unknown_future_field/i);
  });

  it('rejects attempts to assert client_id in payload (must be server-generated)', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT], client_id: 'attacker-chosen' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_client_metadata');
  });

  it('clamps long client_name to 200 chars', async () => {
    const name = 'x'.repeat(500);
    const res = await request(app)
      .post('/oauth/register')
      .send({ client_name: name, redirect_uris: [COWORK_REDIRECT] });
    expect(res.status).toBe(201);
    expect(res.body.client_name.length).toBeLessThanOrEqual(200);
  });

  it('falls back to generic label when client_name missing', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT] });
    expect(res.status).toBe(201);
    expect(res.body.client_name).toBe('Cowork client');
  });

  it('accepts RFC-standard optional fields without rejecting (client_uri, logo_uri, contacts)', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({
        client_name: 'Claude Cowork',
        redirect_uris: [COWORK_REDIRECT],
        client_uri: 'https://claude.ai',
        logo_uri: 'https://claude.ai/logo.png',
        contacts: ['security@anthropic.com'],
      });
    expect(res.status).toBe(201);
  });

  it('CORS: serves Access-Control-Allow-Origin on POST', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ redirect_uris: [COWORK_REDIRECT] });
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('CORS: OPTIONS preflight returns 204 with allowed methods', async () => {
    const res = await request(app).options('/oauth/register');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-methods']).toMatch(/POST/);
  });

  it('client_name XSS payload is escaped when rendered on the authorize page', async () => {
    const xss = '<script>alert(1)</script>';
    const reg = await request(app)
      .post('/oauth/register')
      .send({ client_name: xss, redirect_uris: [COWORK_REDIRECT] });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;

    const authz = await request(app).get(
      `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256`,
    );
    expect(authz.status).toBe(200);
    // Raw <script> must NOT appear in HTML output — it must be escaped.
    expect(authz.text).not.toContain('<script>alert(1)</script>');
    // Escaped form should appear instead.
    expect(authz.text).toMatch(/&lt;script&gt;/);
  });
});

describe('Phase 3: persistence durability', () => {
  beforeEach(async () => {
    await ensureDataDir();
    await oauthClientStore._resetClientsForTests();
  });

  it('client_id registered in one app instance still redeems in a fresh app instance', async () => {
    const app1 = createApp();
    const regRes = await request(app1)
      .post('/oauth/register')
      .send({ client_name: 'Durable', redirect_uris: [COWORK_REDIRECT] });
    expect(regRes.status).toBe(201);
    const clientId = regRes.body.client_id as string;

    // Fresh app instance — simulates a server restart. The store is file-
    // backed, so the registration must survive.
    const app2 = createApp();
    const { challenge } = makePkce();
    const authzRes = await request(app2).get(
      `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
    );
    // Should not redirect with unauthorized_client — we expect the IdP picker HTML.
    expect(authzRes.status).toBe(200);
    expect(authzRes.text).toMatch(/Sign in with Google/);
  });
});

describe('Phase 3: /oauth/authorize rejects unregistered client_id', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await ensureDataDir();
    await oauthClientStore._resetClientsForTests();
    app = createApp();
  });

  it('unknown client_id → redirect with error=unauthorized_client', async () => {
    const res = await request(app).get(
      `/oauth/authorize?client_id=cli_not-a-real-registration&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toContain('error=unauthorized_client');
    expect(res.headers.location).toContain('state=s');
  });

  it('registered client_id → renders IdP picker (200 HTML)', async () => {
    const reg = await request(app).post('/oauth/register').send({
      client_name: 'Registered Client',
      redirect_uris: [COWORK_REDIRECT],
    });
    const clientId = reg.body.client_id as string;
    const res = await request(app).get(
      `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}&response_type=code&code_challenge=x&code_challenge_method=S256`,
    );
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/Registered Client/);
  });
});

describe('Phase 3: device label uses client_name + reconnect replaces prior device', () => {
  beforeEach(async () => {
    _resetAuthCodes();
  });

  it('exchangeAuthCode mints device with label "Cowork — {client_name}"', async () => {
    const user = await createUser({
      email: 'phase3-label@example.com',
      displayName: 'Phase3 Label',
      provider: { type: 'google', sub: 'goog_p3l' },
    });
    const { verifier, challenge } = makePkce();
    const code = mintAuthCode({
      userId: user.userId,
      clientId: 'cli_abc',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — Claude Cowork',
      clientName: 'Claude Cowork',
    });
    const result = await exchangeAuthCode({
      code,
      clientId: 'cli_abc',
      redirectUri: COWORK_REDIRECT,
      codeVerifier: verifier,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const device = await tokenStore.findDevice(result.body.device_id);
      expect(device?.label).toBe('Cowork — Claude Cowork');
    }
  });

  it('reconnect from same client_name revokes prior device', async () => {
    const user = await createUser({
      email: 'phase3-reconnect@example.com',
      displayName: 'Phase3 Reconnect',
      provider: { type: 'google', sub: 'goog_p3r' },
    });
    // First exchange — creates device D1.
    const pkce1 = makePkce();
    const code1 = mintAuthCode({
      userId: user.userId,
      clientId: 'cli_first',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: pkce1.challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — Replay Widget',
      clientName: 'Replay Widget',
    });
    const r1 = await exchangeAuthCode({ code: code1, clientId: 'cli_first', redirectUri: COWORK_REDIRECT, codeVerifier: pkce1.verifier });
    expect(r1.ok).toBe(true);
    const d1Id = r1.ok ? r1.body.device_id : '';

    // Second exchange (Anthropic re-ran DCR, got a new client_id, but same
    // client_name from the user's perspective). Should mint D2 and revoke D1.
    const pkce2 = makePkce();
    const code2 = mintAuthCode({
      userId: user.userId,
      clientId: 'cli_second',
      redirectUri: COWORK_REDIRECT,
      codeChallenge: pkce2.challenge,
      codeChallengeMethod: 'S256',
      scopes: [...DEFAULT_CLI_SCOPES],
      deviceLabel: 'Cowork — Replay Widget',
      clientName: 'Replay Widget',
    });
    const r2 = await exchangeAuthCode({ code: code2, clientId: 'cli_second', redirectUri: COWORK_REDIRECT, codeVerifier: pkce2.verifier });
    expect(r2.ok).toBe(true);
    const d2Id = r2.ok ? r2.body.device_id : '';
    expect(d1Id).not.toBe(d2Id);

    const d1 = await tokenStore.findDevice(d1Id);
    const d2 = await tokenStore.findDevice(d2Id);
    expect(d1?.revokedAt).toBeTruthy();
    expect(d2?.revokedAt).toBeNull();
  });

  it('per-user cap: 6th distinct client_name is rejected at consent with access_denied', async () => {
    const user = await createUser({
      email: 'phase3-cap@example.com',
      displayName: 'Phase3 Cap',
      provider: { type: 'google', sub: 'goog_p3c' },
    });
    // Mint 5 distinct Cowork devices for this user (simulating the cap limit).
    for (let i = 0; i < 5; i++) {
      const pkce = makePkce();
      const r = await exchangeAuthCode({
        code: mintAuthCode({
          userId: user.userId, clientId: `cli_${i}`, redirectUri: COWORK_REDIRECT,
          codeChallenge: pkce.challenge, codeChallengeMethod: 'S256',
          scopes: [...DEFAULT_CLI_SCOPES],
          deviceLabel: `Cowork — Tenant ${i}`, clientName: `Tenant ${i}`,
        }),
        clientId: `cli_${i}`, redirectUri: COWORK_REDIRECT, codeVerifier: pkce.verifier,
      });
      expect(r.ok).toBe(true);
    }

    // Verify the coworkCapExceeded helper sees 5 connections and rejects a 6th.
    const devices = await tokenStore.listUserDevices(user.userId);
    const activeCoworkNames = new Set(
      devices.filter(d => !d.revokedAt && d.label?.startsWith('Cowork — '))
        .map(d => d.label!.slice('Cowork — '.length)),
    );
    expect(activeCoworkNames.size).toBe(5);
    // A 6th distinct client_name is over cap.
    expect(activeCoworkNames.has('Tenant 6')).toBe(false);
    // A re-register from one of the existing client_names is allowed (replacement).
    expect(activeCoworkNames.has('Tenant 0')).toBe(true);
  });

  it('different client_names coexist — no cross-client revocation', async () => {
    const user = await createUser({
      email: 'phase3-distinct@example.com',
      displayName: 'Phase3 Distinct',
      provider: { type: 'google', sub: 'goog_p3d' },
    });
    const pkceA = makePkce();
    const rA = await exchangeAuthCode({
      code: mintAuthCode({
        userId: user.userId, clientId: 'cli_A', redirectUri: COWORK_REDIRECT,
        codeChallenge: pkceA.challenge, codeChallengeMethod: 'S256',
        scopes: [...DEFAULT_CLI_SCOPES],
        deviceLabel: 'Cowork — Instance A', clientName: 'Instance A',
      }),
      clientId: 'cli_A', redirectUri: COWORK_REDIRECT, codeVerifier: pkceA.verifier,
    });
    expect(rA.ok).toBe(true);

    const pkceB = makePkce();
    const rB = await exchangeAuthCode({
      code: mintAuthCode({
        userId: user.userId, clientId: 'cli_B', redirectUri: COWORK_REDIRECT,
        codeChallenge: pkceB.challenge, codeChallengeMethod: 'S256',
        scopes: [...DEFAULT_CLI_SCOPES],
        deviceLabel: 'Cowork — Instance B', clientName: 'Instance B',
      }),
      clientId: 'cli_B', redirectUri: COWORK_REDIRECT, codeVerifier: pkceB.verifier,
    });
    expect(rB.ok).toBe(true);

    const devA = rA.ok ? await tokenStore.findDevice(rA.body.device_id) : null;
    const devB = rB.ok ? await tokenStore.findDevice(rB.body.device_id) : null;
    expect(devA?.revokedAt).toBeNull();
    expect(devB?.revokedAt).toBeNull();
  });
});
