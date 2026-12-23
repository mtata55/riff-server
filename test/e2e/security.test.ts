/**
 * E2E smoke tests for security hardening.
 *
 * Tests the full Express app with supertest — real middleware, real auth,
 * real routes. Toggles between auth mode and dev mode via process.env.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { mintTestJwt } from '../helpers.js';
import * as specLifecycle from '../../src/core/spec-lifecycle.js';

// --- Public surface + path-traversal rejection ---
//
// Path-traversal rejection happens in middleware that runs before auth, so
// these requests do not need a Bearer token. The auth-config endpoint is
// public (used by the web UI to bootstrap the Google Sign-In button).
// Tests that previously asserted "dev mode bypasses auth" have been removed
// in v1.0.3 round-3 (PST-2026-018 final) — that bypass no longer exists.

describe('e2e: public surface + path traversal', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    await ensureDataDir();
    app = createApp();
  });

  afterAll(() => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
  });

  it('GET /api/auth/config returns null googleClientId when unset', async () => {
    const res = await request(app).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body.googleClientId).toBeNull();
  });

  it('POST /mcp returns 401 without auth (no dev-mode bypass)', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0' },
        },
        id: 1,
      });
    expect(res.status).toBe(401);
  });

  // --- security audit finding #2: path traversal via specId ---
  //
  // These tests exercise the exact URLs the auditor used to exfiltrate the frontend
  // source via /api/specs/..%2f..%2fapp.js. The fix is a schema + store-layer
  // regex on specId ([A-Za-z0-9_-]+ only). Every route below should reject
  // with an error, NEVER succeed with file contents. The path-traversal
  // middleware runs before auth so these are reachable without a token.

  it('blocks /api/specs/..%2f..%2fapp.js path traversal (security audit #2)', async () => {
    const res = await request(app).get('/api/specs/..%2f..%2fapp.js');
    expect(res.status).not.toBe(200);
    expect(res.body.error).toMatch(/invalid|spec/i);
    // And critically: the response must not contain file contents.
    expect(res.text).not.toContain('function renderMarkdown');
    expect(res.text).not.toContain('<!DOCTYPE html>');
  });

  it('blocks /api/specs/..%2f..%2findex.html path traversal', async () => {
    const res = await request(app).get('/api/specs/..%2f..%2findex.html');
    expect(res.status).not.toBe(200);
    expect(res.text).not.toContain('<!DOCTYPE html>');
  });

  it('blocks dot-only specId attempts', async () => {
    const res = await request(app).get('/api/specs/..');
    expect(res.status).not.toBe(200);
  });

  it('blocks specId with a literal slash via path-like encoding', async () => {
    // This actually hits /api/specs/foo/bar which is a 404 (no such route),
    // not the traversal path — included as a sanity check that decoded slashes
    // don't match the :specId segment.
    const res = await request(app).get('/api/specs/foo%2Fbar');
    expect(res.status).not.toBe(200);
  });

  it('blocks specId with a dot in an otherwise-valid-looking name', async () => {
    // A valid-looking slug that smuggles a dot — should be rejected by the regex.
    const res = await request(app).get('/api/specs/foo.bar');
    expect(res.status).not.toBe(200);
    expect(res.body.error).toMatch(/invalid|spec|not found/i);
  });

  it('still accepts a legitimate spec ID format (auth required)', async () => {
    // Spec ID format per src/utils/id.ts: <slug>-<nanoid(4)>.
    // After PST-2026-018 final, this route requires auth — without a token
    // we now get a 401, NOT an "invalid spec ID" rejection. That still
    // confirms the path-traversal middleware accepts real IDs and lets the
    // request through to the auth layer (vs blocking with 400 "invalid
    // path" from the traversal guard).
    const res = await request(app).get('/api/specs/this-spec-does-not-exist-abcd');
    expect(res.status).toBe(401);
    // Critically: NOT a 400 "invalid path" from the traversal guard.
    expect(res.body.error).not.toMatch(/invalid spec id/i);
  });

  it('does not block legitimate percent-encoded characters (%20, %3F, unicode)', async () => {
    // The traversal guard blocks %2e and %2f specifically. All other
    // percent-encoding should pass through untouched. This test exercises a
    // few common cases on real endpoints to make sure we didn't accidentally
    // introduce a regression for anything that legitimately uses URL encoding.

    // %20 (space) in a query string — hits a real endpoint, should get normal response
    const withSpace = await request(app).get('/api/specs?participantName=alice%20bob');
    expect(withSpace.status).not.toBe(400);

    // %3F (encoded ?) in a query value
    const withQuestionMark = await request(app).get('/api/specs?q=what%3F');
    expect(withQuestionMark.status).not.toBe(400);

    // %26 (encoded &), %2B (+), %3A (:) in query values
    const withSpecials = await request(app).get('/api/specs?q=a%26b%2Bc%3Ad');
    expect(withSpecials.status).not.toBe(400);

    // Non-ASCII unicode — %E2%82%AC is €
    const withUnicode = await request(app).get('/api/specs?q=%E2%82%AC');
    expect(withUnicode.status).not.toBe(400);

    // Auth endpoint with %20 in path — confirms the guard does not fire on
    // benign percent-encoding in the path portion either.
    const authWithSpace = await request(app).get('/api/auth/config?from=my%20client');
    expect(authWithSpace.status).toBe(200);
  });
});

// --- Auth Mode Tests (GOOGLE_CLIENT_ID set) ---

describe('e2e: auth mode (GOOGLE_CLIENT_ID set)', () => {
  let app: ReturnType<typeof createApp>;
  let validKey: string;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    validKey = (await mintTestJwt({ email: 'test@example.com', name: 'Test User' })).token;
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  // -- REST auth --

  it('GET /api/auth/config returns the configured client ID', async () => {
    const res = await request(app).get('/api/auth/config');
    expect(res.status).toBe(200);
    expect(res.body.googleClientId).toBe('test-client-id.apps.googleusercontent.com');
  });

  it('GET /api/specs returns 401 without auth', async () => {
    const res = await request(app).get('/api/specs');
    expect(res.status).toBe(401);
  });

  it('GET /api/specs returns 200 with valid API key', async () => {
    const res = await request(app)
      .get('/api/specs')
      .set('Authorization', `Bearer ${validKey}`);
    expect(res.status).toBe(200);
  });

  it('GET /api/specs returns 401 with invalid Bearer token', async () => {
    const res = await request(app)
      .get('/api/specs')
      .set('Authorization', 'Bearer not_a_real_jwt');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('legacy sck_ token is rejected with the upgrade challenge', async () => {
    const res = await request(app)
      .get('/api/specs')
      .set('Authorization', 'Bearer sck_legacy_should_be_rejected');
    expect(res.status).toBe(401);
    expect(res.body.error_description).toMatch(/getriff login/);
  });

  it('POST /api/specs returns 401 without auth', async () => {
    const res = await request(app)
      .post('/api/specs')
      .send({ title: 'Should Fail', description: 'x', participantName: 'alice' });
    expect(res.status).toBe(401);
  });

  it('POST /api/specs works with valid API key', async () => {
    const res = await request(app)
      .post('/api/specs')
      .set('Authorization', `Bearer ${validKey}`)
      .send({ title: 'Auth Test Spec', description: 'A test', participantName: 'Test User' });
    expect(res.status).toBe(201);
    expect(res.body.specId).toBeTruthy();
  });

  // -- SSE auth --

  it('GET /events/:specId returns 401 without token', async () => {
    const res = await request(app)
      .get('/events/some-spec')
      .set('Accept', 'application/json');
    expect(res.status).toBe(401);
    expect(res.body.error_description).toContain('Authentication required');
  });

  it('GET /events/:specId returns 401 with legacy sck_ token', async () => {
    const res = await request(app)
      .get('/events/some-spec?token=sck_bogus')
      .set('Accept', 'application/json');
    expect(res.status).toBe(401);
  });

  // -- MCP auth --

  it('POST /mcp returns 401 without Bearer token', async () => {
    const res = await request(app)
      .post('/mcp')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });
    expect(res.status).toBe(401);
    expect(res.body.error_description).toContain('Authentication required');
  });

  it('POST /mcp returns 401 with legacy sck_ Bearer token', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer sck_invalid_key')
      .send({ jsonrpc: '2.0', method: 'initialize', id: 1 });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('POST /mcp accepts valid Bearer token', async () => {
    const res = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${validKey}`)
      .set('Content-Type', 'application/json')
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0' },
        },
        id: 1,
      });
    // 200 = accepted, not 401/403
    expect([200, 201]).toContain(res.status);
  });

  it('GET /mcp returns 401 without Bearer token', async () => {
    const res = await request(app).get('/mcp');
    expect(res.status).toBe(401);
  });

  it('DELETE /mcp returns 401 without Bearer token', async () => {
    const res = await request(app).delete('/mcp');
    expect(res.status).toBe(401);
  });

  // -- /oauth/revoke owner-only auth gate --

  it('POST /oauth/revoke returns 401 without Bearer token', async () => {
    const res = await request(app)
      .post('/oauth/revoke')
      .send({ device_id: 'dev_anything' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('POST /oauth/revoke returns 401 with invalid Bearer token', async () => {
    const res = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', 'Bearer not_a_real_jwt')
      .send({ device_id: 'dev_anything' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('POST /oauth/revoke returns 403 when revoking another user\'s device', async () => {
    const alice = await mintTestJwt({ email: 'alice-revoke@example.com' });
    const bob = await mintTestJwt({ email: 'bob-revoke@example.com' });
    // Alice tries to revoke Bob's device
    const res = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ device_id: bob.deviceId });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  it('POST /oauth/revoke succeeds when revoking own device', async () => {
    const alice = await mintTestJwt({ email: 'alice-self-revoke@example.com' });
    const res = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ device_id: alice.deviceId });
    expect(res.status).toBe(200);
    expect(res.body.revoked).toBe(true);
  });

  it('POST /oauth/revoke returns 400 without device_id', async () => {
    const alice = await mintTestJwt({ email: 'alice-no-id@example.com' });
    const res = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({});
    expect(res.status).toBe(400);
  });

  it('POST /oauth/revoke returns revoked:false for unknown device (no existence oracle)', async () => {
    const alice = await mintTestJwt({ email: 'alice-unknown@example.com' });
    const res = await request(app)
      .post('/oauth/revoke')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ device_id: 'dev_does_not_exist' });
    expect(res.status).toBe(200);
    expect(res.body.revoked).toBe(false);
  });

  // -- /device/submit CSRF protection (RFC 8628 §5.4 device-flow phishing) --

  it('GET /device sets a CSRF cookie and embeds the token in the form', async () => {
    const res = await request(app).get('/device');
    expect(res.status).toBe(200);
    const setCookie = res.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    const cookieHeader = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    expect(cookieHeader).toMatch(/riff_csrf=/);
    expect(cookieHeader).toMatch(/HttpOnly/);
    expect(cookieHeader).toMatch(/SameSite=Strict/);
    expect(cookieHeader).toMatch(/Path=\/device/);
    // The token in the cookie must also be embedded as a hidden form field.
    const cookieMatch = cookieHeader.match(/riff_csrf=([^;]+)/);
    expect(cookieMatch).toBeTruthy();
    const cookieToken = cookieMatch![1];
    expect(res.text).toContain(`name="csrf_token" value="${cookieToken}"`);
  });

  it('POST /device/submit returns 403 with no cookie and no form token', async () => {
    const res = await request(app)
      .post('/device/submit')
      .send({ user_code: 'ABCD-1234', provider: 'google' });
    expect(res.status).toBe(403);
    expect(res.text).toContain('Invalid CSRF token');
  });

  it('POST /device/submit returns 403 when cookie present but form token missing', async () => {
    const res = await request(app)
      .post('/device/submit')
      .set('Cookie', 'riff_csrf=somevalue')
      .send({ user_code: 'ABCD-1234', provider: 'google' });
    expect(res.status).toBe(403);
  });

  it('POST /device/submit returns 403 when cookie and form token mismatch', async () => {
    const res = await request(app)
      .post('/device/submit')
      .set('Cookie', 'riff_csrf=cookieval')
      .send({ user_code: 'ABCD-1234', provider: 'google', csrf_token: 'formval' });
    expect(res.status).toBe(403);
  });

  it('POST /device/submit returns 403 with valid CSRF but mismatched Origin', async () => {
    // Get a real cookie+token pair from GET /device
    const getRes = await request(app).get('/device');
    const setCookie = getRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    const cookieToken = cookieHeader.match(/riff_csrf=([^;]+)/)![1];

    const res = await request(app)
      .post('/device/submit')
      .set('Cookie', `riff_csrf=${cookieToken}`)
      .set('Origin', 'https://evil.example.com')
      .send({ user_code: 'ABCD-1234', provider: 'google', csrf_token: cookieToken });
    expect(res.status).toBe(403);
    expect(res.text).toContain('Invalid Origin');
  });

  it('POST /device/submit accepts a matching CSRF token (returns 404 because no real user_code)', async () => {
    // Valid CSRF should let the request through to the user_code lookup, which
    // will fail with 404 because we never actually created a device code.
    // This proves the CSRF check is the only thing being tested.
    const getRes = await request(app).get('/device');
    const setCookie = getRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    const cookieToken = cookieHeader.match(/riff_csrf=([^;]+)/)![1];

    const res = await request(app)
      .post('/device/submit')
      .set('Cookie', `riff_csrf=${cookieToken}`)
      .send({ user_code: 'NOPE-NOPE', provider: 'google', csrf_token: cookieToken });
    expect(res.status).toBe(404);
    expect(res.text).toContain('Unknown or expired code');
  });

  it('POST /device/submit works with application/x-www-form-urlencoded (real browser form)', async () => {
    // Browsers submit HTML forms as urlencoded, not JSON. This test ensures
    // the server parses urlencoded bodies — the actual bug the auditor found where
    // req.body was undefined because express.urlencoded() was missing.
    const getRes = await request(app).get('/device');
    const setCookie = getRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie);
    const cookieToken = cookieHeader.match(/riff_csrf=([^;]+)/)![1];

    const res = await request(app)
      .post('/device/submit')
      .set('Cookie', `riff_csrf=${cookieToken}`)
      .type('form')
      .send({ user_code: 'NOPE-NOPE', provider: 'google', csrf_token: cookieToken });
    // Should pass CSRF and reach the user_code lookup, not 403
    expect(res.status).toBe(404);
    expect(res.text).toContain('Unknown or expired code');
  });
});

// --- Happy Path: Full Spec Lifecycle via REST ---

describe('e2e: spec lifecycle happy path', () => {
  let app: ReturnType<typeof createApp>;
  let specId: string;
  let discId: string;
  let aliceJwt: string;
  let bobJwt: string;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    aliceJwt = (await mintTestJwt({ email: 'alice-lifecycle@test.com', name: 'alice' })).token;
    bobJwt = (await mintTestJwt({ email: 'bob-lifecycle@test.com', name: 'bob' })).token;
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it('creates a spec', async () => {
    const res = await request(app)
      .post('/api/specs')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ title: 'Lifecycle Test', description: 'Full lifecycle' });
    expect(res.status).toBe(201);
    specId = res.body.specId;
    expect(specId).toBeTruthy();
  });

  it('gets the spec', async () => {
    const res = await request(app)
      .get(`/api/specs/${specId}`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(res.status).toBe(200);
    expect(res.body.meta.title).toBe('Lifecycle Test');
    expect(res.body.meta.participants).toHaveLength(1);
  });

  it('invites Bob as another participant', async () => {
    // Direct join is blocked by requireSpecAccess in auth mode. Alice (creator)
    // invites Bob, which adds him to the participant list so his subsequent
    // JWT-backed calls pass the access middleware.
    const res = await request(app)
      .post(`/api/specs/${specId}/invite`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ participantName: 'bob', email: 'bob-lifecycle@test.com' });
    expect(res.status).toBe(200);
  });

  it('uploads content', async () => {
    const res = await request(app)
      .post(`/api/specs/${specId}/upload`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        content: '# Test Spec\n\nThis is the initial content.',
        message: 'Initial upload',
        expectedVersion: 0,
      });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(1);
  });

  it('updates content with expectedVersion', async () => {
    const res = await request(app)
      .put(`/api/specs/${specId}/content`)
      .set('Authorization', `Bearer ${bobJwt}`)
      .send({
        content: '# Test Spec\n\nUpdated content by Bob.',
        message: 'Bob update',
        expectedVersion: 1,
      });
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(2);
  });

  it('opens a discussion', async () => {
    const res = await request(app)
      .post(`/api/specs/${specId}/discussions`)
      .set('Authorization', `Bearer ${bobJwt}`)
      .send({
        topic: 'Should we add more sections?',
        body: 'I think we need an API section.',
      });
    expect(res.status).toBe(201);
    discId = res.body.discussion.id;
    expect(discId).toBeTruthy();
  });

  it('replies to a discussion', async () => {
    const res = await request(app)
      .post(`/api/specs/${specId}/discussions/${discId}/reply`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        body: 'Good idea, I agree.',
      });
    expect(res.status).toBe(200);
  });

  it('resolves a discussion', async () => {
    const res = await request(app)
      .post(`/api/specs/${specId}/discussions/${discId}/resolve`)
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({
        resolution: 'Adding API section in next version.',
      });
    expect(res.status).toBe(200);
    expect(res.body.discussion.status).toBe('resolved');
  });

  it('lists versions', async () => {
    const res = await request(app)
      .get(`/api/specs/${specId}/versions`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(res.status).toBe(200);
    expect(res.body.versions.length).toBeGreaterThanOrEqual(1);
  });

  it('gets changelog', async () => {
    const res = await request(app)
      .get(`/api/specs/${specId}/changelog`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(res.status).toBe(200);
    expect(res.body.events.length).toBeGreaterThanOrEqual(1);
  });

  it('exports spec as markdown', async () => {
    const res = await request(app)
      .get(`/api/specs/${specId}/export?format=markdown`)
      .set('Authorization', `Bearer ${aliceJwt}`);
    expect(res.status).toBe(200);
    expect(res.body.content).toContain('Updated content by Bob');
  });
});

// --- SSE Payload Security ---

describe('e2e: SSE payload minimization', () => {
  let specId: string;

  beforeAll(async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    await ensureDataDir();

    const spec = await specLifecycle.createSpec({
      title: 'SSE Test Spec',
      description: 'Testing SSE payloads',
      participantName: 'alice',
    });
    specId = spec.specId;
  });

  it('discussion_resolved event does not contain resolution text', async () => {
    const { eventBus } = await import('../../src/sse/event-bus.js');
    const discussions = await import('../../src/core/discussions.js');

    const disc = await discussions.openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Test topic',
      body: 'Test body',
    });

    const events: any[] = [];
    const listener = (_specId: string, event: any) => {
      if (event.type === 'discussion_resolved') {
        events.push(event);
      }
    };
    eventBus.on('*', listener);

    await discussions.resolveDiscussion({
      specId,
      discussionId: disc.discussion.id,
      participantName: 'alice',
      resolution: 'This is the secret resolution text',
    });

    eventBus.off('*', listener);

    expect(events).toHaveLength(1);
    expect(events[0].data.discussionId).toBe(disc.discussion.id);
    expect(events[0].data.participant).toBe('alice');
    // Resolution text must NOT be in the SSE payload
    expect(events[0].data.resolution).toBeUndefined();
  });
});
