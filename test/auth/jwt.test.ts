import { describe, it, expect } from 'vitest';
import { signAccessToken, verifyAccessToken } from '../../src/auth/jwt.js';
import { SignJWT, importPKCS8 } from 'jose';

describe('jwt', () => {
  const baseClaims = {
    sub: 'usr_test',
    email: 'test@example.com',
    scopes: ['specs:read', 'dm:write'],
    deviceId: 'dev_test',
  };

  it('signs and verifies a valid token', async () => {
    const token = await signAccessToken(baseClaims);
    const verified = await verifyAccessToken(token);
    expect(verified.sub).toBe(baseClaims.sub);
    expect(verified.email).toBe(baseClaims.email);
    expect(verified.scopes).toEqual(baseClaims.scopes);
    expect(verified.deviceId).toBe(baseClaims.deviceId);
    expect(verified.iss).toBe('https://test.getriff.org');
    expect(verified.aud).toBe('riff-api-test');
    expect(verified.exp).toBeGreaterThan(verified.iat);
  });

  it('rejects a tampered token', async () => {
    const token = await signAccessToken(baseClaims);
    // Flip a single character in the payload section.
    const parts = token.split('.');
    const tamperedPayload = parts[1].slice(0, -2) + (parts[1].endsWith('A') ? 'B' : 'A') + parts[1].slice(-1);
    const tampered = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    await expect(verifyAccessToken(tampered)).rejects.toThrow();
  });

  it('rejects a token with the wrong audience', async () => {
    const key = await importPKCS8(process.env.RIFF_JWT_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'ES256');
    const token = await new SignJWT({
      email: baseClaims.email,
      scopes: baseClaims.scopes,
      deviceId: baseClaims.deviceId,
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject(baseClaims.sub)
      .setIssuer('https://test.getriff.org')
      .setAudience('not-riff-api-test')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(key);
    await expect(verifyAccessToken(token)).rejects.toThrow();
  });

  it('rejects an expired token', async () => {
    const key = await importPKCS8(process.env.RIFF_JWT_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'ES256');
    const token = await new SignJWT({
      email: baseClaims.email,
      scopes: baseClaims.scopes,
      deviceId: baseClaims.deviceId,
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setSubject(baseClaims.sub)
      .setIssuer('https://test.getriff.org')
      .setAudience('riff-api-test')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(key);
    await expect(verifyAccessToken(token)).rejects.toThrow();
  });
});
