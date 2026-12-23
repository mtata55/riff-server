import { describe, it, expect } from 'vitest';
import {
  issueDevice,
  rotateRefreshToken,
  revokeDevice,
  findDevice,
  isDeviceActive,
  hashRefreshToken,
} from '../../src/store/token-store.js';
import { DEFAULT_CLI_SCOPES } from '../../src/auth/scopes.js';

describe('token-store', () => {
  it('issues a device and stores only a hash', async () => {
    const { device, refreshToken } = await issueDevice({
      userId: 'usr_one',
      scopes: DEFAULT_CLI_SCOPES,
      label: 'test-machine',
    });
    expect(device.deviceId).toMatch(/^dev_/);
    expect(refreshToken).toMatch(/^rrt_/);
    expect(device.refreshTokenHash).toBe(hashRefreshToken(refreshToken));
    expect(device.revokedAt).toBeNull();
  });

  it('rotates refresh tokens and rejects replay', async () => {
    const { device, refreshToken } = await issueDevice({
      userId: 'usr_two',
      scopes: DEFAULT_CLI_SCOPES,
    });

    const first = await rotateRefreshToken(device.deviceId, refreshToken);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Replaying the original token must fail AND revoke the device.
    const replay = await rotateRefreshToken(device.deviceId, refreshToken);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('replay');

    const after = await findDevice(device.deviceId);
    expect(after?.revokedAt).not.toBeNull();
  });

  it('rejects rotation against an unknown device', async () => {
    const result = await rotateRefreshToken('dev_nonexistent', 'rrt_whatever');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unknown_device');
  });

  it('rejects rotation against a revoked device', async () => {
    const { device, refreshToken } = await issueDevice({
      userId: 'usr_three',
      scopes: DEFAULT_CLI_SCOPES,
    });
    await revokeDevice(device.deviceId);
    const result = await rotateRefreshToken(device.deviceId, refreshToken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('revoked');
    expect(await isDeviceActive(device.deviceId)).toBe(false);
  });

  it('serializes concurrent rotations safely (one wins, the loser is replay)', async () => {
    const { device, refreshToken } = await issueDevice({
      userId: 'usr_four',
      scopes: DEFAULT_CLI_SCOPES,
    });
    // Two rotations racing on the same starting token. The file lock means
    // they execute sequentially; the second one sees a stale hash and is
    // treated as replay → device gets revoked.
    const [a, b] = await Promise.all([
      rotateRefreshToken(device.deviceId, refreshToken),
      rotateRefreshToken(device.deviceId, refreshToken),
    ]);
    const successes = [a, b].filter(r => r.ok).length;
    const replays = [a, b].filter(r => !r.ok && r.reason === 'replay').length;
    expect(successes).toBe(1);
    expect(replays).toBe(1);
    const after = await findDevice(device.deviceId);
    expect(after?.revokedAt).not.toBeNull();
  });
});
