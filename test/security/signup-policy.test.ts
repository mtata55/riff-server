/**
 * Self-signup must fail closed, on every sign-in flow that can create an
 * account, not only the /signup pages.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { isSelfSignupEnabled } from '../../src/auth/signup-policy.js';
import { createOAuthState, type OAuthFlowContext } from '../../src/auth/web-session.js';
import { createSpec, inviteParticipant } from '../../src/core/spec-lifecycle.js';
import { createInvite } from '../../src/store/invite-store.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { createUser, findUserByEmail } from '../../src/store/user-store.js';
import { hasUser, upsertUser } from '../../src/store/user-registry.js';
import { sendDm } from '../../src/core/dm.js';

const CONTEXTS: OAuthFlowContext[] = [
  { kind: 'plain' },
  { kind: 'signup' },
  { kind: 'cli_loopback', redirectUri: 'http://127.0.0.1:50295/cb', clientState: 's' },
  { kind: 'cli_device', userCode: 'NOPE-NOPE' },
  {
    kind: 'cowork_authz', clientId: 'c', clientName: 'Claude',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    codeChallenge: 'x', codeChallengeMethod: 'S256', scopes: [], clientState: 's',
  },
];

let n = 0;
const newEmail = () => `signup-${Date.now()}-${n++}@example.com`;

/** Finish a sign-in as `email`, with GitHub's three API calls stubbed. */
async function signIn(email: string, context: OAuthFlowContext = { kind: 'plain' }) {
  const id = 1000 + n++;
  vi.stubGlobal('fetch', async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith('/access_token')) return Response.json({ access_token: 'gh' });
    if (u.endsWith('/user/emails')) return Response.json([{ email, primary: true, verified: true }]);
    if (u.endsWith('/user')) return Response.json({ id, login: 'someone' });
    throw new Error(`unexpected fetch: ${u}`);
  });
  const state = createOAuthState('github', context);
  return request(createApp()).get('/oauth/github/callback').query({ code: 'c', state });
}

describe('signup policy', () => {
  beforeEach(async () => {
    await ensureDataDir();
    vi.stubEnv('GITHUB_CLIENT_ID', 'id');
    vi.stubEnv('GITHUB_CLIENT_SECRET', 'secret');
    // Empty, not unset: dotenv would restore a developer's own values.
    for (const k of ['RIFF_SELF_SIGNUP', 'RIFF_ADMIN_EMAIL', 'RIFF_ALLOWED_DOMAIN', 'SPEC_COLLAB_ALLOWED_DOMAIN']) vi.stubEnv(k, '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['', false], ['false', false], ['False', false], ['0', false], ['no', false], ['ture', false],
    ['true', true], ['TRUE', true], ['1', true],
  ])('RIFF_SELF_SIGNUP=%j → %s', (value, expected) => {
    vi.stubEnv('RIFF_SELF_SIGNUP', value);
    expect(isSelfSignupEnabled()).toBe(expected);
  });

  it('is off when the variable is not set at all', () => {
    vi.stubEnv('RIFF_SELF_SIGNUP', undefined);
    expect(isSelfSignupEnabled()).toBe(false);
  });

  it.each(CONTEXTS)('stranger gets no account or session via $kind', async context => {
    const email = newEmail();
    const res = await signIn(email, context);
    expect(res.status).toBe(403);
    expect(res.text).toContain('invite-only');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await findUserByEmail(email)).toBeNull();
  });

  it('does not serve the signup pages or email codes', async () => {
    const app = createApp();
    expect((await request(app).get('/signup/start?provider=github')).status).toBe(404);
    expect((await request(app).post('/api/auth/email-otp/request').send({ email: newEmail() })).status).not.toBe(200);
  });

  async function expectAdmitted(email: string) {
    const res = await signIn(email);
    expect(res.status).toBe(302);
    expect(await findUserByEmail(email)).not.toBeNull();
  }

  it('admits a stranger when self-signup is on', async () => {
    vi.stubEnv('RIFF_SELF_SIGNUP', 'true');
    await expectAdmitted(newEmail());
  });

  it('admits an existing user', async () => {
    const email = newEmail();
    await createUser({ email, displayName: 'Existing' });
    await expectAdmitted(email);
  });

  it('admits someone who used the server before accounts existed', async () => {
    const email = newEmail();
    await upsertUser(email, 'Legacy');
    await expectAdmitted(email);
  });

  it('messaging a stranger does not put them in the registry', async () => {
    const email = newEmail();
    await sendDm({ senderEmail: newEmail(), to: email, body: 'hi', intent: 'fyi' });
    expect(await hasUser(email)).toBe(false);
  });

  it('admits the operator, so a new server can get its first user', async () => {
    const email = newEmail();
    vi.stubEnv('RIFF_ADMIN_EMAIL', email.toUpperCase());
    await expectAdmitted(email);
  });

  it('admits the allowed domain, but not a lookalike', async () => {
    vi.stubEnv('RIFF_ALLOWED_DOMAIN', 'example.com');
    await expectAdmitted(newEmail());
    expect((await signIn(`x${n++}@notexample.com`)).status).toBe(403);
  });

  it('admits someone with a pending invite who signs in without the link', async () => {
    const email = newEmail();
    await createInvite(email, 'alice@example.com', 'Alice');
    await expectAdmitted(email);
  });

  it('admits someone added to a spec', async () => {
    const email = newEmail();
    const { specId } = await createSpec({ title: 'T', description: 'd', participantName: 'alice' });
    await inviteParticipant({ specId, invitedBy: 'alice', participantName: 'bob', email, skipEmail: true });
    await expectAdmitted(email);
  });
});
