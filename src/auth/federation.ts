/**
 * Generic OIDC federation layer.
 *
 * This module is intentionally generic so adding Microsoft Entra, Okta, or
 * any customer's OIDC tenant later is a `Provider` config addition with no
 * code changes. v1 ships Google + GitHub.
 *
 * The contract every provider must satisfy:
 *
 *   buildAuthUrl(state, redirectUri) — return the URL to send the browser to.
 *   exchangeCode(code, redirectUri) — POST the code, return {primaryEmail, name, sub}.
 *
 * The primary-email extractor is the load-bearing security property. It must
 * return the IdP's CURRENT PRIMARY VERIFIED email — never a secondary, never
 * a historical entry. This is what the invite-claim handler matches against
 * to kill the karpathy impersonation attack.
 */

import { jwtVerify, createRemoteJWKSet } from 'jose';
import type { ProviderType } from '../store/user-store.js';

export interface FederatedIdentity {
  primaryEmail: string;
  name: string;
  sub: string; // provider's stable identifier for this user
}

export interface Provider {
  type: ProviderType;
  buildAuthUrl(state: string, redirectUri: string): string;
  exchangeCode(code: string, redirectUri: string): Promise<FederatedIdentity>;
}

// ---------- Google ----------

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

class GoogleProvider implements Provider {
  type: ProviderType = 'google';

  buildAuthUrl(state: string, redirectUri: string): string {
    const clientId = requireEnv('GOOGLE_CLIENT_ID');
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
      access_type: 'online',
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<FederatedIdentity> {
    const clientId = requireEnv('GOOGLE_CLIENT_ID');
    const clientSecret = requireEnv('GOOGLE_CLIENT_SECRET');
    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error(`Google token exchange failed: ${res.status} ${await res.text()}`);
    }
    const json = (await res.json()) as { id_token?: string };
    if (!json.id_token) throw new Error('Google response missing id_token');

    // Verify the ID token signature against Google's JWKS. This is the
    // single fact we trust: that Google's *current* primary email for this
    // sub is the email claim on the ID token.
    const { payload } = await jwtVerify(json.id_token, GOOGLE_JWKS, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientId,
    });
    const email = payload.email;
    const verified = payload.email_verified;
    const sub = payload.sub;
    const name = payload.name;
    if (typeof email !== 'string' || verified !== true) {
      throw new Error('Google ID token is missing a verified primary email');
    }
    if (typeof sub !== 'string') {
      throw new Error('Google ID token is missing sub');
    }
    return {
      primaryEmail: email.toLowerCase(),
      name: typeof name === 'string' ? name : email.split('@')[0],
      sub,
    };
  }
}

// ---------- GitHub ----------

const GITHUB_AUTH_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_EMAILS_URL = 'https://api.github.com/user/emails';

class GitHubProvider implements Provider {
  type: ProviderType = 'github';

  buildAuthUrl(state: string, redirectUri: string): string {
    const clientId = requireEnv('GITHUB_CLIENT_ID');
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
      allow_signup: 'true',
    });
    return `${GITHUB_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string, redirectUri: string): Promise<FederatedIdentity> {
    const clientId = requireEnv('GITHUB_CLIENT_ID');
    const clientSecret = requireEnv('GITHUB_CLIENT_SECRET');

    const tokenRes = await fetch(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }).toString(),
    });
    if (!tokenRes.ok) {
      throw new Error(`GitHub token exchange failed: ${tokenRes.status} ${await tokenRes.text()}`);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
    if (!tokenJson.access_token) {
      throw new Error(`GitHub did not return an access token: ${tokenJson.error ?? 'unknown'}`);
    }
    const accessToken = tokenJson.access_token;

    // Fetch user profile and the email list in parallel.
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'getriff',
    };
    const [userRes, emailsRes] = await Promise.all([
      fetch(GITHUB_USER_URL, { headers }),
      fetch(GITHUB_EMAILS_URL, { headers }),
    ]);
    if (!userRes.ok) throw new Error(`GitHub /user failed: ${userRes.status}`);
    if (!emailsRes.ok) throw new Error(`GitHub /user/emails failed: ${emailsRes.status}`);

    const user = (await userRes.json()) as { id?: number; login?: string; name?: string };
    const emails = (await emailsRes.json()) as Array<{
      email: string;
      primary: boolean;
      verified: boolean;
    }>;

    // STRICT primary match — exactly the address marked primary AND verified.
    // No fallback to the next verified address. The whole point is that the
    // IdP is asserting current control of one specific address.
    const primary = emails.find(e => e.primary === true && e.verified === true);
    if (!primary) {
      throw new Error('GitHub account has no verified primary email');
    }
    if (typeof user.id !== 'number') {
      throw new Error('GitHub /user response missing id');
    }
    return {
      primaryEmail: primary.email.toLowerCase(),
      name: user.name || user.login || primary.email.split('@')[0],
      sub: String(user.id),
    };
  }
}

// ---------- Registry ----------

const PROVIDERS: Record<string, Provider> = {
  google: new GoogleProvider(),
  github: new GitHubProvider(),
};

export function getProvider(type: string): Provider {
  const p = PROVIDERS[type];
  if (!p) throw new Error(`Unknown federation provider: ${type}`);
  return p;
}

export function listAvailableProviders(): ProviderType[] {
  const out: ProviderType[] = [];
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) out.push('google');
  if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) out.push('github');
  return out;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}
