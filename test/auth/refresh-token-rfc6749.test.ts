/**
 * Regression: refresh_token grant must accept RFC 6749 §6-standard requests
 * that omit device_id.
 *
 * Incident (2026-04-21): Claude.ai / Cowork custom connectors implement
 * standard OAuth refresh — `grant_type=refresh_token` + `refresh_token=<t>`,
 * nothing else. Our /oauth/token handler required a non-standard `device_id`
 * body parameter and 400'd the request. Claude.ai interpreted that as
 * "refresh unavailable" and triggered full re-auth instead, re-prompting
 * the user roughly every 15 minutes (access token TTL).
 *
 * The CLI proxy works because it sends device_id (it has it from the
 * initial device_code exchange). RFC 6749 §6 standard clients don't.
 *
 * Fix: device_id is optional. Device resolution falls back to refresh-token
 * hash lookup. This test pins both paths (with + without device_id).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { createUser } from '../../src/store/user-store.js';
import {
  startDeviceAuthorization,
  linkUserCodeToUser,
  tokenForDeviceCode,
  tokenForRefreshToken,
  _resetDeviceCodes,
} from '../../src/auth/oauth-server.js';

describe('refresh_token grant (RFC 6749 §6 compliance)', () => {
  beforeEach(() => _resetDeviceCodes());

  async function issueTokensForTestUser(emailSuffix: string): Promise<{ refreshToken: string; deviceId: string }> {
    const user = await createUser({
      email: `rfc6749-${emailSuffix}@example.com`,
      displayName: 'RFC6749',
      provider: { type: 'google', sub: `goog_rfc6749_${emailSuffix}` },
    });
    const dev = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });
    linkUserCodeToUser(dev.user_code, user.userId);
    await new Promise(r => setTimeout(r, 5100));
    const issued = await tokenForDeviceCode({ deviceCode: dev.device_code });
    if (!issued.ok) throw new Error('issuance failed');
    return { refreshToken: issued.body.refresh_token, deviceId: issued.body.device_id };
  }

  it('core: rotateRefreshToken resolves device by hash alone when deviceId omitted', async () => {
    const { refreshToken, deviceId } = await issueTokensForTestUser('core');
    const refreshed = await tokenForRefreshToken({ refreshToken });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      // Same device gets rotated.
      expect(refreshed.body.device_id).toBe(deviceId);
      // New refresh token is different; the old one is now dead.
      expect(refreshed.body.refresh_token).not.toBe(refreshToken);
    }
  }, 10_000);

  it('core: with deviceId and token still works (CLI compat)', async () => {
    const { refreshToken, deviceId } = await issueTokensForTestUser('cli-compat');
    const refreshed = await tokenForRefreshToken({ refreshToken, deviceId });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) expect(refreshed.body.device_id).toBe(deviceId);
  }, 10_000);

  it('http: POST /oauth/token with refresh_token only (no device_id) returns 200', async () => {
    await ensureDataDir();
    const app = createApp();
    const { refreshToken } = await issueTokensForTestUser('http-std');
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
    expect(res.status).toBe(200);
    expect(res.body.access_token).toMatch(/\./);
    expect(res.body.refresh_token).toMatch(/^rrt_/);
    expect(res.body.token_type).toBe('Bearer');
  }, 10_000);

  it('http: POST /oauth/token with refresh_token + device_id still returns 200 (CLI compat)', async () => {
    await ensureDataDir();
    const app = createApp();
    const { refreshToken, deviceId } = await issueTokensForTestUser('http-cli');
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        device_id: deviceId,
      });
    expect(res.status).toBe(200);
    expect(res.body.access_token).toMatch(/\./);
  }, 10_000);

  it('http: POST /oauth/token with no refresh_token returns 400', async () => {
    await ensureDataDir();
    const app = createApp();
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_request');
  });

  it('http: unknown refresh_token returns 400 invalid_grant (no device_id supplied)', async () => {
    await ensureDataDir();
    const app = createApp();
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'refresh_token',
        refresh_token: 'rrt_definitely-not-real',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_grant');
  });
});

describe('refresh token expiry is an inactivity window, not absolute', () => {
  beforeEach(() => _resetDeviceCodes());

  it('successful rotation slides device expiresAt forward', async () => {
    const { findDevice } = await import('../../src/store/token-store.js');
    const user = await createUser({
      email: 'sliding-expiry@example.com',
      displayName: 'Sliding',
      provider: { type: 'google', sub: 'goog_sliding_expiry' },
    });
    const dev = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });
    linkUserCodeToUser(dev.user_code, user.userId);
    await new Promise(r => setTimeout(r, 5100));
    const issued = await tokenForDeviceCode({ deviceCode: dev.device_code });
    if (!issued.ok) throw new Error('issuance failed');
    const before = (await findDevice(issued.body.device_id))!.expiresAt;
    await new Promise(r => setTimeout(r, 20));
    const refreshed = await tokenForRefreshToken({ refreshToken: issued.body.refresh_token });
    expect(refreshed.ok).toBe(true);
    const after = (await findDevice(issued.body.device_id))!.expiresAt;
    expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime());
  }, 10_000);
});
