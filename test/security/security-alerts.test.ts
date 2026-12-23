/**
 * Session-hijack gaps G1-G3 (riff-internal/security/PLAN-vendor-session-hijack.md):
 *   G1 refresh-token replay detected on the hash-only (claude.ai / ChatGPT) path
 *   G2 real client IP, not a caller-supplied X-Forwarded-For
 *   G3 security alert emails to the account owner
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { getDataDir } from '../../src/store/spec-store.js';
import * as specLifecycle from '../../src/core/spec-lifecycle.js';
import * as preferencesStore from '../../src/store/preferences-store.js';
import { createUser } from '../../src/store/user-store.js';
import { issueDevice, rotateRefreshToken, findDevice, REPLAY_GRACE_MS } from '../../src/store/token-store.js';
import { tokenForRefreshToken, issueDeviceForBrowserSession } from '../../src/auth/oauth-server.js';
import { checkSpecAccess } from '../../src/core/spec-authz.js';
import { readAuditLog } from '../../src/auth/audit-log.js';
import {
  _setSecurityMailer,
  _resetSecurityState,
  alertSpecAction,
  flushSecurityAlerts,
  BULK_READ_THRESHOLD,
  type SecurityMail,
} from '../../src/notifications/security.js';
import { DEFAULT_CLI_SCOPES } from '../../src/auth/scopes.js';

// Not a reserved test domain, so the dummy-recipient filter lets it through
// to the captured mailer (nothing is actually sent).
const DOMAIN = 'riff-alerts-tests.dev';
let n = 0;
const fresh = (who: string) => `${who}-${Date.now()}-${n++}@${DOMAIN}`;

let mail: SecurityMail[];
const flush = async () => {
  await new Promise(r => setTimeout(r, 50));
  await flushSecurityAlerts(); // 50 ms alone is not enough on a busy machine
};

async function backdateRotation(deviceId: string, ms: number) {
  const file = path.join(getDataDir(), 'tokens', 'devices.json');
  const data = JSON.parse(await fs.readFile(file, 'utf-8'));
  const d = data.devices.find((x: any) => x.deviceId === deviceId);
  for (const p of d.previousRefreshTokenHashes) p.rotatedAt = new Date(Date.now() - ms).toISOString();
  await fs.writeFile(file, JSON.stringify(data, null, 2));
}

beforeEach(() => {
  mail = [];
  _resetSecurityState();
  _setSecurityMailer(async m => { mail.push(m); });
});
afterEach(() => _setSecurityMailer(null));

describe('G1: refresh-token replay', () => {
  it('hash-only path: an old token used after the grace window revokes the device and alerts', async () => {
    const email = fresh('g1');
    const user = await createUser({ email, displayName: 'G1', provider: { type: 'google', sub: `s-${email}` } });
    const { device, refreshToken: t0 } = await issueDevice({ userId: user.userId, scopes: DEFAULT_CLI_SCOPES, label: 'Claude' });

    const first = await rotateRefreshToken(null, t0); // legit client rotates
    expect(first.ok).toBe(true);
    await backdateRotation(device.deviceId, REPLAY_GRACE_MS + 5_000);

    const replay = await tokenForRefreshToken({ refreshToken: t0, ip: '203.0.113.9' }); // thief, later
    expect(replay.ok).toBe(false);
    expect((await findDevice(device.deviceId))?.revokedAt).not.toBeNull();

    await flush();
    expect(mail.map(m => m.to)).toContain(email);
    expect(mail.find(m => m.to === email)?.subject).toMatch(/signed out/);
  });

  it('hash-only path: an immediate retry with the spent token is rejected but does not revoke', async () => {
    const { device, refreshToken: t0 } = await issueDevice({ userId: 'usr_g1_retry', scopes: DEFAULT_CLI_SCOPES });
    expect((await rotateRefreshToken(null, t0)).ok).toBe(true);
    const retry = await rotateRefreshToken(null, t0);
    expect(retry.ok).toBe(false);
    if (!retry.ok) expect(retry.reason).toBe('stale_retry');
    expect((await findDevice(device.deviceId))?.revokedAt).toBeNull();
  });

  it('device_id path: a random token no longer signs the device out', async () => {
    const { device } = await issueDevice({ userId: 'usr_g1_dos', scopes: DEFAULT_CLI_SCOPES });
    const r = await rotateRefreshToken(device.deviceId, 'rrt_not-a-token-this-device-ever-had');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('unknown_device');
    expect((await findDevice(device.deviceId))?.revokedAt).toBeNull();
  });

  it('keeps a bounded history of old hashes', async () => {
    let { device, refreshToken: t } = await issueDevice({ userId: 'usr_g1_bound', scopes: DEFAULT_CLI_SCOPES });
    for (let i = 0; i < 55; i++) {
      const r = await rotateRefreshToken(device.deviceId, t);
      if (!r.ok) throw new Error(r.reason);
      t = r.refreshToken;
    }
    expect((await findDevice(device.deviceId))?.previousRefreshTokenHashes?.length).toBe(50);
  });
});

describe('G2: client IP', () => {
  it('access log records the IP, and the user agent without control characters', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      await request(createApp())
        .get('/.well-known/oauth-authorization-server')
        .set('User-Agent', 'Claude-User\t\u00e9 "quoted"');
    } finally {
      console.log = orig;
    }
    const line = lines.find(l => l.startsWith('[access] GET /.well-known/oauth-authorization-server'));
    expect(line).toMatch(/ip=\S+/);
    // Tab and non-ASCII stripped; quotes can't close the ua="..." field.
    expect(line).toContain(`ua="Claude-User 'quoted'"`);
  });

  it('client-IP helpers no longer read X-Forwarded-For directly', async () => {
    for (const f of ['src/auth/rate-limit.ts', 'src/auth/oauth-routes.ts']) {
      const src = await fs.readFile(f, 'utf-8');
      expect(src).not.toMatch(/headers\['x-forwarded-for'\]/);
    }
  });
});

describe('G3: security alerts', () => {
  it('a new sign-in emails the owner, deduplicated per device label', async () => {
    const email = fresh('g3new');
    const user = await createUser({ email, displayName: 'G3', provider: { type: 'google', sub: `s-${email}` } });
    await issueDeviceForBrowserSession({ userId: user.userId, ip: '198.51.100.7', label: 'MacBook' });
    await issueDeviceForBrowserSession({ userId: user.userId, ip: '198.51.100.7', label: 'MacBook' });
    await flush();
    const mine = mail.filter(m => m.to === email);
    expect(mine).toHaveLength(1);
    expect(mine[0].subject).toMatch(/signed in/);
    expect(mine[0].text).toContain('MacBook');
    expect(mine[0].text).toContain('198.51.100.7');
  });

  it(`reading ${BULK_READ_THRESHOLD} different specs within a minute alerts once`, async () => {
    const email = fresh('g3bulk');
    for (let i = 0; i < BULK_READ_THRESHOLD + 2; i++) {
      const s = await specLifecycle.createSpec({ title: `bulk ${i}`, description: 'd', participantName: 'u', email });
      await checkSpecAccess(s.specId, email, 'read');
    }
    await flush();
    const mine = mail.filter(m => m.to === email);
    expect(mine).toHaveLength(1);
    expect(mine[0].subject).toMatch(/Many Riff specs/);
  });

  it('reading a few specs does not alert', async () => {
    const email = fresh('g3few');
    for (let i = 0; i < 3; i++) {
      const s = await specLifecycle.createSpec({ title: `few ${i}`, description: 'd', participantName: 'u', email });
      await checkSpecAccess(s.specId, email, 'read');
      await checkSpecAccess(s.specId, email, 'read');
    }
    await flush();
    expect(mail.filter(m => m.to === email)).toHaveLength(0);
  });

  it('finalize and rollback alert with the spec title', async () => {
    const email = fresh('g3fin');
    const s = await specLifecycle.createSpec({ title: 'Pricing v2', description: 'd', participantName: 'u', email });
    await alertSpecAction(email, s.specId, 'spec_finalized');
    await alertSpecAction(email, s.specId, 'spec_rolled_back');
    const subjects = mail.filter(m => m.to === email).map(m => m.subject);
    expect(subjects).toEqual(['Your account finalized "Pricing v2"', 'Your account rolled back "Pricing v2"']);
  });

  it('opting out of security emails stops them, but the audit log still records the alert', async () => {
    const email = fresh('g3off');
    await preferencesStore.updatePreferences(email, { security: false });
    const s = await specLifecycle.createSpec({ title: 'Quiet', description: 'd', participantName: 'u', email });
    await alertSpecAction(email, s.specId, 'spec_finalized');
    expect(mail.filter(m => m.to === email)).toHaveLength(0);
    const audit = await readAuditLog();
    expect(audit.some(e => e.event === 'security_alert' && e.email === email && e.reason === 'spec_finalized')).toBe(true);
  });
});
