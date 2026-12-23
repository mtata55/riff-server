/**
 * Phase 4 substitute (no real Cowork available) — fake-Cowork end-to-end
 * integration test.
 *
 * Drives the full server-side flow that Anthropic's Cowork infrastructure
 * would drive:
 *
 *   1. POST /oauth/register           — DCR, get client_id
 *   2. (Federation shortcut)           — pre-sign a Riff session cookie for a
 *                                        test user, skipping the Google/GitHub
 *                                        redirect dance (covered by
 *                                        federation.test.ts)
 *   3. GET  /oauth/authorize           — with valid session → consent page HTML
 *   4. POST /oauth/consent  decision=allow → 302 with ?code=...&state=...
 *   5. POST /oauth/token grant_type=authorization_code → access_token
 *   6. POST /mcp  initialize           — Bearer <access_token> → mcp-session-id
 *   7. POST /mcp  tools/list           — same session → tools returned
 *
 * Asserts the full chain wires end-to-end. This is the highest-signal test
 * for regressions in any of the auth or MCP layers — if any of the 7 steps
 * change shape, this test catches it before a real Cowork user notices.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { createUser } from '../../src/store/user-store.js';
import * as oauthClientStore from '../../src/store/oauth-client-store.js';
import { signSession } from '../../src/auth/web-session.js';
import { _resetAuthCodes } from '../../src/auth/oauth-server.js';

const COWORK_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const SESSION_COOKIE_NAME = 'riff_session';

function makePkce(): { verifier: string; challenge: string } {
  const verifier = 'verifier-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const challenge = createHash('sha256').update(verifier).digest().toString('base64url');
  return { verifier, challenge };
}

describe('Phase 4 substitute: fake-Cowork end-to-end integration', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await ensureDataDir();
    app = createApp();
  });

  beforeEach(async () => {
    await oauthClientStore._resetClientsForTests();
    _resetAuthCodes();
  });

  it('full chain: DCR → authorize → consent → token → /mcp initialize → tools/list', async () => {
    // --- Step 1: DCR ---
    const regRes = await request(app)
      .post('/oauth/register')
      .send({
        client_name: 'Claude Cowork (CEO)',
        redirect_uris: [COWORK_REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
    expect(regRes.status).toBe(201);
    const clientId: string = regRes.body.client_id;
    expect(clientId).toMatch(/^cli_/);

    // --- Step 2: simulate federation by pre-signing a session cookie ---
    const user = await createUser({
      email: 'ceo@example.com',
      displayName: 'CEO',
      provider: { type: 'google', sub: 'goog_ceo' },
    });
    const sessionToken = await signSession({ userId: user.userId, email: user.email });
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`;

    // --- Step 3: /authorize with session → consent page ---
    const { verifier, challenge } = makePkce();
    const clientState = 'cowork-state-' + Math.random().toString(36).slice(2);
    const authzRes = await request(app)
      .get(
        `/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&state=${clientState}` +
        `&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}` +
        `&response_type=code` +
        `&code_challenge=${challenge}` +
        `&code_challenge_method=S256` +
        `&scope=${encodeURIComponent('dm:read dm:write specs:read specs:write groups:read groups:write')}`,
      )
      .set('Cookie', cookie);
    expect(authzRes.status).toBe(200);
    expect(authzRes.text).toMatch(/Allow Claude Cowork/);

    // Extract the consent_token from the rendered form.
    const consentMatch = authzRes.text.match(/name="consent_token" value="([^"]+)"/);
    expect(consentMatch).toBeTruthy();
    const consentToken = consentMatch![1];

    // --- Step 4: POST /oauth/consent allow → 302 with ?code=&state= ---
    const consentRes = await request(app)
      .post('/oauth/consent')
      .type('form')
      .set('Cookie', cookie)
      .send({ consent_token: consentToken, decision: 'allow' });
    expect(consentRes.status).toBe(302);
    const location = new URL(consentRes.headers.location);
    expect(location.origin + location.pathname).toBe(COWORK_REDIRECT);
    expect(location.searchParams.get('state')).toBe(clientState);
    const authCode = location.searchParams.get('code');
    expect(authCode).toMatch(/^atc_/);

    // --- Step 5: POST /oauth/token authorization_code → access_token ---
    const tokRes = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authCode!,
        client_id: clientId,
        redirect_uri: COWORK_REDIRECT,
        code_verifier: verifier,
      });
    expect(tokRes.status).toBe(200);
    expect(tokRes.body.token_type).toBe('Bearer');
    expect(tokRes.body.access_token).toMatch(/\./);
    expect(tokRes.body.device_id).toMatch(/^dev_/);
    const accessToken: string = tokRes.body.access_token;

    // --- Step 6: POST /mcp initialize ---
    const initRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'fake-cowork', version: '1.0' },
        },
        id: 1,
      });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers['mcp-session-id'] as string;
    expect(sessionId).toBeTruthy();

    // --- Step 7: POST /mcp tools/list with the session id from step 6 ---
    // This is the call that previously failed because the session was
    // wiped on transport.onclose after step 6's HTTP connection closed.
    // Regression pin for the "This connector has no tools available"
    // Anthropic-surface bug: if sessions don't persist across HTTP
    // requests, Cowork can't enumerate tools, so the connector shows
    // as empty even though auth succeeded.
    const listRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('mcp-session-id', sessionId)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'tools/list', id: 2 });
    expect(listRes.status).toBe(200);

    // StreamableHTTPServerTransport can frame responses as JSON or SSE.
    // Normalize and pull the tools array either way.
    let toolsArr: Array<{ name: string }> | undefined;
    if (listRes.body?.result?.tools) {
      toolsArr = listRes.body.result.tools;
    } else if (typeof listRes.text === 'string' && listRes.text.includes('data:')) {
      const dataLines = listRes.text.split('\n').filter(l => l.startsWith('data:'));
      if (dataLines.length > 0) {
        const last = dataLines[dataLines.length - 1].slice('data:'.length).trim();
        try { toolsArr = JSON.parse(last)?.result?.tools; } catch { /* noop */ }
      }
    }
    expect(Array.isArray(toolsArr)).toBe(true);
    expect(toolsArr!.length).toBeGreaterThan(10);
    const names = toolsArr!.map(t => t.name);
    // Spot-check representative tools from each category so a future refactor
    // that silently drops a registration class breaks here.
    expect(names).toContain('dm_send');
    expect(names).toContain('dm_inbox');
    expect(names).toContain('create_spec');
    expect(names).toContain('group_send');
  });

  it('end-to-end flow grants exactly the requested scopes', async () => {
    // Same flow as above, but pared down to verify the scope-granting path.
    const regRes = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Scoped Cowork', redirect_uris: [COWORK_REDIRECT] });
    const clientId = regRes.body.client_id as string;

    const user = await createUser({
      email: 'scoped-ceo@example.com',
      displayName: 'Scoped CEO',
      provider: { type: 'google', sub: 'goog_sceo' },
    });
    const sessionToken = await signSession({ userId: user.userId, email: user.email });
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`;

    const { verifier, challenge } = makePkce();
    // Request a narrow scope set — DM only.
    const authzRes = await request(app)
      .get(
        `/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}` +
        `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256` +
        `&scope=${encodeURIComponent('dm:read dm:write')}`,
      )
      .set('Cookie', cookie);
    expect(authzRes.status).toBe(200);
    const consentToken = authzRes.text.match(/name="consent_token" value="([^"]+)"/)![1];

    const consentRes = await request(app)
      .post('/oauth/consent')
      .type('form')
      .set('Cookie', cookie)
      .send({ consent_token: consentToken, decision: 'allow' });
    const authCode = new URL(consentRes.headers.location).searchParams.get('code')!;

    const tokRes = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authCode, client_id: clientId, redirect_uri: COWORK_REDIRECT,
        code_verifier: verifier,
      });
    expect(tokRes.status).toBe(200);
    const grantedScopes = (tokRes.body.scope as string).split(' ').sort();
    expect(grantedScopes).toEqual(['dm:read', 'dm:write']);
  });

  it('consent denial redirects with error=access_denied and preserves state', async () => {
    const regRes = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Deny Cowork', redirect_uris: [COWORK_REDIRECT] });
    const clientId = regRes.body.client_id as string;

    const user = await createUser({
      email: 'deny-ceo@example.com',
      displayName: 'Deny CEO',
      provider: { type: 'google', sub: 'goog_dceo' },
    });
    const sessionToken = await signSession({ userId: user.userId, email: user.email });
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`;

    const { challenge } = makePkce();
    const clientState = 'deny-state-xyz';
    const authzRes = await request(app)
      .get(
        `/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&state=${clientState}&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}` +
        `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      )
      .set('Cookie', cookie);
    const consentToken = authzRes.text.match(/name="consent_token" value="([^"]+)"/)![1];

    const consentRes = await request(app)
      .post('/oauth/consent')
      .type('form')
      .set('Cookie', cookie)
      .send({ consent_token: consentToken, decision: 'deny' });
    expect(consentRes.status).toBe(302);
    const location = new URL(consentRes.headers.location);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe(clientState);
    expect(location.searchParams.get('code')).toBeNull();
  });

  it('revoking the minted device causes next /mcp call to 401 with resource_metadata challenge', async () => {
    // Run the full chain to get an access token + device id.
    const regRes = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Revoke Cowork', redirect_uris: [COWORK_REDIRECT] });
    const clientId = regRes.body.client_id as string;

    const user = await createUser({
      email: 'revoke-ceo@example.com',
      displayName: 'Revoke CEO',
      provider: { type: 'google', sub: 'goog_rceo' },
    });
    const sessionToken = await signSession({ userId: user.userId, email: user.email });
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`;

    const { verifier, challenge } = makePkce();
    const authzRes = await request(app)
      .get(
        `/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&state=s&redirect_uri=${encodeURIComponent(COWORK_REDIRECT)}` +
        `&response_type=code&code_challenge=${challenge}&code_challenge_method=S256`,
      )
      .set('Cookie', cookie);
    const consentToken = authzRes.text.match(/name="consent_token" value="([^"]+)"/)![1];
    const consentRes = await request(app)
      .post('/oauth/consent')
      .type('form')
      .set('Cookie', cookie)
      .send({ consent_token: consentToken, decision: 'allow' });
    const authCode = new URL(consentRes.headers.location).searchParams.get('code')!;
    const tokRes = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authCode, client_id: clientId, redirect_uri: COWORK_REDIRECT,
        code_verifier: verifier,
      });
    const accessToken = tokRes.body.access_token as string;
    const deviceId = tokRes.body.device_id as string;

    // Sanity: token works before revoke.
    const okRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } }, id: 1 });
    expect(okRes.status).toBe(200);

    // Revoke the device — simulates the user clicking Revoke at /devices.
    const { revokeDevice } = await import('../../src/store/token-store.js');
    await revokeDevice(deviceId);

    // Same access token should now 401 with an invalidation challenge that
    // includes resource_metadata so Cowork kicks into re-auth.
    const deadRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'x', version: '1' } }, id: 1 });
    expect(deadRes.status).toBe(401);
    const www = deadRes.headers['www-authenticate'] as string;
    expect(www).toMatch(/resource_metadata="[^"]+"/);
    expect(www).toMatch(/error="invalid_token"/);
  });
});
