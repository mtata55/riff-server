/**
 * E2E tests for DM security: auth gating, identity enforcement, SSE scoping.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { mintTestJwt } from '../helpers.js';

// --- Auth Mode ---
//
// Phase 2 of the auth rework: tests now mint real JWTs via mintTestJwt()
// instead of legacy `sck_` keys. The X-API-Key header is gone — bearer JWT
// is the only accepted shape.

describe('e2e: DM auth mode', () => {
  let app: ReturnType<typeof createApp>;
  let aliceJwt: string;
  let bobJwt: string;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    aliceJwt = (await mintTestJwt({ email: 'alice-dm-sec@test.com', name: 'Alice' })).token;
    bobJwt = (await mintTestJwt({ email: 'bob-dm-sec@test.com', name: 'Bob' })).token;
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it('POST /api/dm/send returns 401 without auth', async () => {
    const res = await request(app)
      .post('/api/dm/send')
      .send({ to: 'bob@test.com', body: 'hello' });
    expect(res.status).toBe(401);
    // RFC 6750 Bearer challenge header
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('POST /api/dm/send works with valid Bearer JWT', async () => {
    const res = await request(app)
      .post('/api/dm/send')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ to: 'bob-dm-sec@test.com', body: 'hello from alice', intent: 'fyi' });
    expect(res.status).toBe(201);
    expect(res.body.message.from).toBe('alice-dm-sec@test.com');
  });

  it('GET /api/dm/inbox returns 401 without auth', async () => {
    const res = await request(app).get('/api/dm/inbox');
    expect(res.status).toBe(401);
  });

  it('GET /api/dm/inbox returns only YOUR inbox (ignores email query param)', async () => {
    const res = await request(app)
      .get('/api/dm/inbox?email=alice-dm-sec@test.com')
      .set('Authorization', `Bearer ${bobJwt}`);
    expect(res.status).toBe(200);
    if (res.body.messages.length > 0) {
      for (const msg of res.body.messages) {
        expect(msg.to === 'bob-dm-sec@test.com' || msg.from === 'bob-dm-sec@test.com').toBe(true);
      }
    }
  });

  it('GET /events/dm/:email returns 401 without token', async () => {
    const res = await request(app)
      .get('/events/dm/alice-dm-sec@test.com')
      .set('Accept', 'application/json');
    expect(res.status).toBe(401);
  });

  it('GET /events/dm/:email returns 403 when token email != URL email', async () => {
    const res = await request(app)
      .get(`/events/dm/bob-dm-sec@test.com?token=${encodeURIComponent(aliceJwt)}`)
      .set('Accept', 'application/json');
    expect(res.status).toBe(403);
  });

  it('legacy sck_ key is rejected with 401 + RFC 6750 challenge', async () => {
    const res = await request(app)
      .get('/api/dm/inbox')
      .set('Authorization', 'Bearer sck_legacy_value_should_be_rejected');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
    expect(res.body.error_description).toMatch(/getriff login/);
  });
});

