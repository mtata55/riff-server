/**
 * E2E tests for the invite flow.
 *
 * Phase 2 of the auth rework: invites no longer mint `sck_` keys via
 * /api/auth/claim-invite. Instead, the invitee clicks the invite link →
 * lands on the new IdP-button page → completes Google/GitHub federation →
 * the federation callback verifies the primary email matches and marks the
 * invite claimed. The actual federation roundtrip is mocked at the unit
 * level (test/auth/federation.test.ts); these e2e tests cover the
 * surface area we can exercise without a real IdP: DM-creates-invite,
 * landing page rendering, expiry semantics, and the markInviteClaimed path.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { upsertUser } from '../../src/store/user-registry.js';
import { createInvite, getInviteByToken, markInviteClaimed } from '../../src/store/invite-store.js';
import { mintTestJwt } from '../helpers.js';
import fs from 'node:fs/promises';
import path from 'node:path';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

describe('e2e: invite flow', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it('DM to unknown user creates an invite', async () => {
    const alice = email('alice');
    const bob = email('bob');
    await upsertUser(alice, 'Alice');
    const aliceJwt = (await mintTestJwt({ email: alice, name: 'Alice' })).token;

    const sendRes = await request(app)
      .post('/api/dm/send')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ to: bob, body: 'Hey Bob!', intent: 'fyi' });

    expect(sendRes.status).toBe(201);
    expect(sendRes.body.recipientIsNew).toBe(true);
    expect(sendRes.body.inviteSent).toBe(true);

    const { findPendingInvite } = await import('../../src/store/invite-store.js');
    const invite = await findPendingInvite(bob);
    expect(invite).not.toBeNull();
  });

  it('GET /invite/:token renders the IdP picker page', async () => {
    const bob = email('bob');
    const invite = await createInvite(bob, 'alice@test.com', 'Alice');

    const res = await request(app).get(`/invite/${invite.token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain('Sign in with Google');
    expect(res.text).not.toContain('Sign in with GitHub');
    // The new flow does NOT show the legacy npx command
    expect(res.text).not.toContain('npx getriff setup');
  });

  it('GET /invite/:token returns 410 for expired invites', async () => {
    const bob = email('bob');
    const invite = await createInvite(bob, 'alice@test.com', 'Alice');

    const dataDir = process.env.SPEC_COLLAB_DATA_DIR!;
    const invitesPath = path.join(dataDir, 'invites', 'invites.json');
    const data = JSON.parse(await fs.readFile(invitesPath, 'utf-8'));
    const inv = data.find((i: any) => i.token === invite.token);
    inv.expiresAt = new Date(Date.now() - 1000).toISOString();
    await fs.writeFile(invitesPath, JSON.stringify(data, null, 2));

    const res = await request(app).get(`/invite/${invite.token}`);
    expect(res.status).toBe(410);
  });

  it('GET /invite/:token returns 200 (already-claimed page) for claimed invites', async () => {
    const bob = email('bob');
    const invite = await createInvite(bob, 'alice@test.com', 'Alice');
    await markInviteClaimed(invite.token);

    const res = await request(app).get(`/invite/${invite.token}`);
    expect(res.status).toBe(200);
    expect(res.text.toLowerCase()).toMatch(/already claimed/);
  });

  it('GET /invite/:token returns 404 for invalid tokens', async () => {
    const res = await request(app).get('/invite/mtk_bogus');
    expect(res.status).toBe(404);
  });

  it('GET /invite/:token is public (no auth required)', async () => {
    const res = await request(app).get('/invite/mtk_nonexistent');
    expect(res.status).not.toBe(401);
  });

  it('GET /invite/:token/start?provider=google redirects to Google when configured', async () => {
    process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    const bob = email('bob');
    const invite = await createInvite(bob, 'alice@test.com', 'Alice');

    const res = await request(app).get(`/invite/${invite.token}/start?provider=google`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^https:\/\/accounts\.google\.com\//);

    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  it('second riff to same unknown user does not create duplicate invite', async () => {
    const alice = email('alice');
    const charlie = email('charlie');
    const bob = email('bob');
    await upsertUser(alice, 'Alice');
    await upsertUser(charlie, 'Charlie');
    const aliceJwt = (await mintTestJwt({ email: alice, name: 'Alice' })).token;
    const charlieJwt = (await mintTestJwt({ email: charlie, name: 'Charlie' })).token;

    const r1 = await request(app)
      .post('/api/dm/send')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ to: bob, body: 'From Alice', intent: 'fyi' });
    expect(r1.status).toBe(201);
    expect(r1.body.inviteSent).toBe(true);

    const r2 = await request(app)
      .post('/api/dm/send')
      .set('Authorization', `Bearer ${charlieJwt}`)
      .send({ to: bob, body: 'From Charlie', intent: 'fyi' });
    expect(r2.status).toBe(201);
    expect(r2.body.recipientIsNew).toBe(true);
    expect(r2.body.inviteSent).toBe(false);
  });
});
