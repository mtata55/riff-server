/**
 * Phase 1 of the Cowork integration: OAuth discovery metadata.
 *
 * Covers:
 *   - RFC 8414 /.well-known/oauth-authorization-server shape
 *   - RFC 9728 resource_metadata challenge parameter on /mcp 401
 *   - CORS preflight + response headers on both well-known endpoints
 *
 * Phase 1 intentionally advertises only the currently-implemented surface.
 * authorization_code, PKCE fields, and registration_endpoint arrive in
 * Phase 2 and Phase 3 respectively — advertising endpoints that 404 would
 * break Cowork's discovery flow between phases.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { ALL_SCOPES, DEFAULT_CLI_SCOPES } from '../../src/auth/scopes.js';

describe('Phase 1: RFC 8414 authorization server metadata', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await ensureDataDir();
    app = createApp();
  });

  it('GET /.well-known/oauth-authorization-server returns 200 JSON', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });

  it('issuer matches the JWT issuer env var', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.issuer).toBe(process.env.RIFF_JWT_ISSUER);
  });

  it('advertises token_endpoint at /oauth/token', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.token_endpoint).toMatch(/\/oauth\/token$/);
  });

  it('advertises device_authorization_endpoint and revocation_endpoint', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.device_authorization_endpoint).toMatch(/\/oauth\/device$/);
    expect(res.body.revocation_endpoint).toMatch(/\/oauth\/revoke$/);
  });

  it('grant_types_supported includes authorization_code + device_code + refresh_token (Phase 2)', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.grant_types_supported).toEqual(
      expect.arrayContaining([
        'authorization_code',
        'urn:ietf:params:oauth:grant-type:device_code',
        'refresh_token',
      ]),
    );
  });

  it('advertises authorization_endpoint at /oauth/authorize (Phase 2)', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.authorization_endpoint).toMatch(/\/oauth\/authorize$/);
  });

  it('advertises PKCE S256 and response_types=code (Phase 2)', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.code_challenge_methods_supported).toEqual(['S256']);
    expect(res.body.response_types_supported).toEqual(['code']);
  });

  it('token_endpoint_auth_methods_supported includes "none" for public clients', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.token_endpoint_auth_methods_supported).toContain('none');
  });

  it('scopes_supported equals DEFAULT_CLI_SCOPES (admin MUST NOT be advertised to third-party clients)', async () => {
    // Regression from v1.1.0 CEO-Cowork incident: advertising `admin` made
    // Cowork greedily request it, then /authorize correctly rejected it —
    // breaking first-connect with error=invalid_scope. Metadata must be
    // honest: only the scopes DCR callers can actually be granted.
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.scopes_supported).toEqual(DEFAULT_CLI_SCOPES);
    expect(res.body.scopes_supported).not.toContain('admin');
  });

  it('advertises registration_endpoint at /oauth/register (Phase 3)', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.body.registration_endpoint).toMatch(/\/oauth\/register$/);
  });

  it('serves Access-Control-Allow-Origin: * for cross-origin discovery', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('OPTIONS preflight returns 204 with CORS headers', async () => {
    const res = await request(app).options('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-methods']).toMatch(/GET/);
  });

  it('Cache-Control allows caching (metadata is effectively static)', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server');
    expect(res.headers['cache-control']).toMatch(/max-age/);
  });
});

describe('Phase 1: RFC 9728 protected-resource metadata (regression + CORS)', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await ensureDataDir();
    app = createApp();
  });

  it('GET /.well-known/oauth-protected-resource returns expected shape', async () => {
    const res = await request(app).get('/.well-known/oauth-protected-resource');
    expect(res.status).toBe(200);
    expect(res.body.resource).toBeDefined();
    expect(Array.isArray(res.body.authorization_servers)).toBe(true);
    expect(res.body.authorization_servers.length).toBeGreaterThan(0);
    expect(res.body.bearer_methods_supported).toContain('header');
    // Third-party-safe scopes only — no admin. See the RFC 8414 metadata
    // test above for the incident rationale.
    expect(res.body.scopes_supported).toEqual(DEFAULT_CLI_SCOPES);
    expect(res.body.scopes_supported).not.toContain('admin');
  });

  it('serves Access-Control-Allow-Origin: * for cross-origin discovery', async () => {
    const res = await request(app).get('/.well-known/oauth-protected-resource');
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  it('OPTIONS preflight returns 204 with CORS headers', async () => {
    const res = await request(app).options('/.well-known/oauth-protected-resource');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });
});

describe('Phase 1: RFC 9728 §5.1 WWW-Authenticate resource_metadata parameter', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    await ensureDataDir();
    app = createApp();
  });

  it('POST /mcp without token returns 401 with resource_metadata= in WWW-Authenticate', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });
    expect(res.status).toBe(401);
    const header = res.headers['www-authenticate'];
    expect(header).toBeDefined();
    expect(header).toMatch(/^Bearer /);
    expect(header).toMatch(/resource_metadata="[^"]+"/);
  });

  it('resource_metadata URL in header points at the protected-resource endpoint', async () => {
    const res = await request(app).post('/mcp').send({});
    const header = res.headers['www-authenticate'] as string;
    const match = header.match(/resource_metadata="([^"]+)"/);
    expect(match).toBeTruthy();
    expect(match![1]).toMatch(/\/\.well-known\/oauth-protected-resource$/);
  });

  it('GET /mcp without token also emits resource_metadata', async () => {
    const res = await request(app).get('/mcp');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/resource_metadata="[^"]+"/);
  });

  it('DELETE /mcp without token also emits resource_metadata', async () => {
    const res = await request(app).delete('/mcp');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/resource_metadata="[^"]+"/);
  });

  it('bare challenge (no Authorization header) preserves realm + error_uri + resource_metadata per RFC 6750 §3', async () => {
    // RFC 6750 §3: when no Authorization header is sent, the challenge MUST
    // NOT include an `error` code — the bare challenge is a request for
    // credentials. `error_description` and `error_uri` are still useful, and
    // `resource_metadata` (RFC 9728) is what drives MCP client discovery.
    const res = await request(app).post('/mcp').send({});
    const header = res.headers['www-authenticate'] as string;
    expect(header).toMatch(/realm="riff"/);
    expect(header).not.toMatch(/\berror="/);
    expect(header).toMatch(/error_description="[^"]+"/);
    expect(header).toMatch(/resource_metadata="[^"]+"/);
  });

  it('invalid-token challenge (malformed Authorization header) includes error="invalid_token" alongside resource_metadata', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer not-a-real-jwt')
      .send({});
    expect(res.status).toBe(401);
    const header = res.headers['www-authenticate'] as string;
    expect(header).toMatch(/error="invalid_token"/);
    expect(header).toMatch(/resource_metadata="[^"]+"/);
  });
});
