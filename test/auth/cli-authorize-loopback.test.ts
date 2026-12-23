/**
 * PST-2026-015 regression coverage for the loopback token-delivery sites.
 *
 * Background: `getriff login` runs an RFC 8252 §7.3 native loopback. The
 * server must hand tokens back via an auto-submitting POST form, NOT a
 * query-string GET redirect — tokens in a redirect URL leak into browser
 * history / Referer / access logs, and the POST-only client loopback
 * (src/bin/loopback.ts) returns 405 to a GET. The original PST-2026-015
 * fix migrated the fresh-signin federation callback but MISSED the
 * already-signed-in fast path in `GET /cli/authorize`, which kept doing a
 * GET redirect with `access_token` in the query string. That path is the
 * COMMON onboarding case: completing the invite link or any prior login
 * attempt plants a `riff_session` cookie, so the next `getriff login`
 * lands in the fast path → leak + 405.
 *
 * These tests exercise the fast path at the HTTP boundary (a forged but
 * cryptographically valid session cookie) and assert form-post delivery —
 * exactly the coverage whose absence let the regression ship. The earlier
 * suite only tested the client loopback (test/bin/loopback.test.ts) and the
 * federation callback; no test ever drove `/cli/authorize` with a cookie.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { createUser, findUserByEmail } from '../../src/store/user-store.js';
import { signSession } from '../../src/auth/web-session.js';

const LOOPBACK = 'http://127.0.0.1:50295/cb';
const CLIENT_STATE = 'client-state-abc123';

async function sessionCookieFor(email: string): Promise<string> {
  let user = await findUserByEmail(email);
  if (!user) user = await createUser({ email, displayName: email.split('@')[0] });
  const token = await signSession({ userId: user.userId, email: user.email });
  return `riff_session=${token}`;
}

function authorizeUrl(redirectUri: string, state = 'srv-state-xyz'): string {
  return `/cli/authorize?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
}

describe('GET /cli/authorize — already-signed-in fast path (PST-2026-015)', () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await ensureDataDir();
    app = createApp();
  });

  it('delivers tokens via auto-submitting POST form, not a GET redirect', async () => {
    const cookie = await sessionCookieFor('fastpath-user@test.com');
    const res = await request(app).get(authorizeUrl(LOOPBACK)).set('Cookie', cookie);

    // Must be a 200 HTML page, never a 3xx redirect.
    expect(res.status).toBe(200);
    expect(res.status).not.toBeGreaterThanOrEqual(300);
    expect(res.headers['location']).toBeUndefined();
    expect(res.headers['content-type']).toMatch(/text\/html/);

    // The page posts to the loopback with method POST.
    expect(res.text).toContain('method="POST"');
    expect(res.text).toContain(`action="${LOOPBACK}"`);
    expect(res.text).toMatch(/document\.getElementById\('riff-cb'\)\.submit\(\)/);

    // Tokens live in hidden form fields, and the client_state is echoed.
    expect(res.text).toContain('name="access_token"');
    expect(res.text).toContain('name="refresh_token"');
    expect(res.text).toContain('name="device_id"');
  });

  it('NEVER puts access_token in a redirect Location or the response URL (the leak)', async () => {
    const cookie = await sessionCookieFor('leak-user@test.com');
    const res = await request(app).get(authorizeUrl(LOOPBACK)).set('Cookie', cookie);

    // The whole point: a real bearer token must not ride in a URL anywhere.
    expect(res.headers['location'] ?? '').not.toMatch(/access_token=/);
    // A token in an <a href> / query string would mean GET delivery resurfaced.
    expect(res.text).not.toMatch(/href="[^"]*access_token=/);
    expect(res.text).not.toMatch(/127\.0\.0\.1:50295\/cb\?[^"']*access_token=/);
  });

  it('sets no-store so the token page is never cached', async () => {
    const cookie = await sessionCookieFor('nostore-user@test.com');
    const res = await request(app).get(authorizeUrl(LOOPBACK)).set('Cookie', cookie);
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('rejects a non-loopback redirect_uri (does not deliver tokens off-host)', async () => {
    const cookie = await sessionCookieFor('evil-target@test.com');
    const res = await request(app)
      .get(authorizeUrl('https://evil.example.com/cb'))
      .set('Cookie', cookie);
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('access_token');
  });

  it('falls through to the IdP picker (not a token page) when no session cookie is present', async () => {
    const res = await request(app).get(authorizeUrl(LOOPBACK));
    expect(res.status).toBe(200);
    // The picker, not a delivery form — no tokens, no auto-submit.
    expect(res.text).not.toContain('name="access_token"');
    expect(res.text).toMatch(/Sign in with (Google|GitHub)/);
  });
});
