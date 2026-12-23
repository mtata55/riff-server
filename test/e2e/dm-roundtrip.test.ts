/**
 * E2E: full two-user DM round trip, including the new-user path.
 *
 * Gap this closes (2026-11-17): existing e2e tests covered send, inbox
 * scoping and invite creation separately, but nothing proved that a
 * recipient who did not exist at send time can sign up, see the message,
 * reply, and have the reply land back in the sender's inbox.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { mintTestJwt } from '../helpers.js';

describe('e2e: DM round trip to a brand-new user', () => {
  let app: ReturnType<typeof createApp>;
  let aliceJwt: string;
  const newEmail = `newcomer-${Date.now()}@test.com`;
  let sentId: string;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    aliceJwt = (await mintTestJwt({ email: 'alice-roundtrip@test.com', name: 'Alice' })).token;
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it('sending to an unknown email creates an invite', async () => {
    const res = await request(app)
      .post('/api/dm/send')
      .set('Authorization', `Bearer ${aliceJwt}`)
      .send({ to: newEmail, body: 'round-trip test', intent: 'request' });
    expect(res.status).toBe(201);
    expect(res.body.recipientIsNew).toBe(true);
    sentId = res.body.message.id;
  });

  it('the newcomer, once signed in, sees the message sent before they existed', async () => {
    const bobJwt = (await mintTestJwt({ email: newEmail, name: 'Newcomer' })).token;
    const inbox = await request(app).get('/api/dm/inbox').set('Authorization', `Bearer ${bobJwt}`);
    expect(inbox.status).toBe(200);
    const msg = inbox.body.messages.find((m: { id: string }) => m.id === sentId);
    expect(msg).toBeTruthy();
    expect(msg.from).toBe('alice-roundtrip@test.com');
    expect(msg.isSender).toBe(false);

    const reply = await request(app)
      .post('/api/dm/reply')
      .set('Authorization', `Bearer ${bobJwt}`)
      .send({ messageId: sentId, body: 'got it, replying from my agent', intent: 'fyi' });
    expect(reply.status).toBeLessThan(300);
  });

  it('the reply lands in the original sender inbox, threaded', async () => {
    const inbox = await request(app).get('/api/dm/inbox').set('Authorization', `Bearer ${aliceJwt}`);
    expect(inbox.status).toBe(200);
    const reply = inbox.body.messages.find(
      (m: { from: string; threadId: string }) => m.from === newEmail && m.threadId === sentId,
    );
    expect(reply).toBeTruthy();
    expect(reply.isSender).toBe(false);
    const own = inbox.body.messages.find((m: { id: string }) => m.id === sentId);
    expect(own.isSender).toBe(true);
  });
});
