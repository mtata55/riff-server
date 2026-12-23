import { describe, it, expect, beforeEach } from 'vitest';
import {
  startDeviceAuthorization,
  tokenForDeviceCode,
  tokenForRefreshToken,
  linkUserCodeToUser,
  _resetDeviceCodes,
} from '../../src/auth/oauth-server.js';
import { createUser } from '../../src/store/user-store.js';
import { verifyAccessToken } from '../../src/auth/jwt.js';

describe('oauth-server: device flow', () => {
  beforeEach(() => {
    _resetDeviceCodes();
  });

  it('issues a device code with the expected shape', () => {
    const out = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });
    expect(out.device_code).toMatch(/^dvc_/);
    expect(out.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(out.verification_uri).toBe('https://test.getriff.org/device');
    expect(out.expires_in).toBe(600);
    expect(out.interval).toBe(5);
  });

  it('returns authorization_pending until the user_code is linked, then mints tokens', async () => {
    const user = await createUser({
      email: 'flow@example.com',
      displayName: 'Flow User',
      provider: { type: 'google', sub: 'goog_flow' },
    });
    const dev = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });

    const pending = await tokenForDeviceCode({ deviceCode: dev.device_code });
    expect(pending.ok).toBe(false);
    if (!pending.ok) expect(pending.body.error).toBe('authorization_pending');

    const link = linkUserCodeToUser(dev.user_code, user.userId);
    expect(link.ok).toBe(true);

    // First poll after linking — but slow_down enforcement may bite if we
    // poll too soon. Wait briefly to clear the slow-down window.
    await new Promise(r => setTimeout(r, 5100));
    const success = await tokenForDeviceCode({ deviceCode: dev.device_code });
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.body.access_token).toMatch(/\./); // JWT
      expect(success.body.refresh_token).toMatch(/^rrt_/);
      expect(success.body.device_id).toMatch(/^dev_/);
      expect(success.body.token_type).toBe('Bearer');
      const verified = await verifyAccessToken(success.body.access_token);
      expect(verified.email).toBe('flow@example.com');
      expect(verified.sub).toBe(user.userId);
    }
  });

  it('returns invalid_grant after a device code is consumed', async () => {
    // This test sleeps twice past the slow_down window so the default 10s
    // vitest timeout is too tight; explicit bump below.
    const user = await createUser({
      email: 'consume@example.com',
      displayName: 'Consume',
      provider: { type: 'github', sub: 'gh_consume' },
    });
    const dev = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });
    linkUserCodeToUser(dev.user_code, user.userId);
    await new Promise(r => setTimeout(r, 5100));
    const first = await tokenForDeviceCode({ deviceCode: dev.device_code });
    expect(first.ok).toBe(true);
    // Wait past the slow_down window before re-polling.
    await new Promise(r => setTimeout(r, 5100));
    const second = await tokenForDeviceCode({ deviceCode: dev.device_code });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.body.error).toBe('invalid_grant');
  }, 15_000);

  it('rejects an unknown device code', async () => {
    const out = await tokenForDeviceCode({ deviceCode: 'dvc_nonexistent' });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.body.error).toBe('invalid_grant');
  });

  it('refresh_token grant rotates and verifies', async () => {
    const user = await createUser({
      email: 'refresh@example.com',
      displayName: 'Refresh',
      provider: { type: 'google', sub: 'goog_refresh' },
    });
    const dev = startDeviceAuthorization({ baseUrl: 'https://test.getriff.org' });
    linkUserCodeToUser(dev.user_code, user.userId);
    await new Promise(r => setTimeout(r, 5100));
    const issued = await tokenForDeviceCode({ deviceCode: dev.device_code });
    if (!issued.ok) throw new Error('issuance failed');

    const refreshed = await tokenForRefreshToken({
      refreshToken: issued.body.refresh_token,
      deviceId: issued.body.device_id,
    });
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) {
      // New refresh token is different; old one is now dead.
      expect(refreshed.body.refresh_token).not.toBe(issued.body.refresh_token);
      const replay = await tokenForRefreshToken({
        refreshToken: issued.body.refresh_token,
        deviceId: issued.body.device_id,
      });
      expect(replay.ok).toBe(false);
    }
  });
});
