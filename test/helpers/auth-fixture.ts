/**
 * Test fixture: mint a real OAuth credential for an email and write it to a
 * keystore directory. Used by the e2e tests that spawn the mcp-proxy as a
 * child process.
 *
 * The proxy reads `~/.riff/keys/<host>/credentials.json` at startup. To give
 * each spawned proxy its own identity, the test passes an explicit `homeDir`
 * here, then sets `HOME=<homeDir>` in the spawn options. The keystore file is
 * written under that home, mirroring the production layout exactly.
 *
 * The minted JWT is signed with the test keypair installed by `test/setup.ts`
 * (RIFF_JWT_PRIVATE_KEY / RIFF_JWT_PUBLIC_KEY), so the server's auth
 * middleware verifies it cleanly without going through any real OAuth flow.
 */
import fs from 'node:fs';
import path from 'node:path';
import { signAccessToken, ACCESS_TOKEN_TTL } from '../../src/auth/jwt.js';
import * as tokenStore from '../../src/store/token-store.js';
import * as userStore from '../../src/store/user-store.js';
import { ALL_SCOPES } from '../../src/auth/scopes.js';
// Shape of ~/.riff/keys/{host}/credentials.json as the getriff client reads it
// (getriff: src/bin/keystore.ts). Kept in step by the e2e proxy tests.
interface StoredCredentials {
  serverUrl: string;
  email: string;
  userId: string;
  deviceId: string;
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: string;
  scopes: string[];
  issuedAt: string;
  lastRefreshedAt: string;
}

function hostFromUrl(serverUrl: string): string {
  try {
    return new URL(serverUrl).hostname;
  } catch {
    return serverUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:.+$/, '');
  }
}

export interface MintedCredentials {
  email: string;
  userId: string;
  deviceId: string;
  accessToken: string;
}

/**
 * Provision a user + device + access token, then write the credentials.json
 * file under `homeDir/.riff/keys/<host>/` so a proxy spawned with
 * HOME=homeDir picks them up.
 */
export async function mintProxyCredentials(opts: {
  serverUrl: string;
  email: string;
  displayName?: string;
  homeDir: string;
}): Promise<MintedCredentials> {
  // Reuse an existing user record if one exists for this email — multi-agent
  // tests run several mints in the same data dir.
  let user = await userStore.findUserByEmail(opts.email);
  if (!user) {
    user = await userStore.createUser({
      email: opts.email,
      displayName: opts.displayName ?? opts.email.split('@')[0],
    });
  }

  const issued = await tokenStore.issueDevice({
    userId: user.userId,
    scopes: [...ALL_SCOPES],
    label: `test-${opts.email}`,
  });

  const accessToken = await signAccessToken({
    sub: user.userId,
    email: user.email,
    scopes: [...ALL_SCOPES],
    deviceId: issued.device.deviceId,
  });

  const now = new Date();
  const expiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL * 1000).toISOString();

  const creds: StoredCredentials = {
    serverUrl: opts.serverUrl,
    email: user.email,
    userId: user.userId,
    deviceId: issued.device.deviceId,
    refreshToken: issued.refreshToken,
    accessToken,
    accessTokenExpiresAt: expiresAt,
    scopes: [...ALL_SCOPES],
    issuedAt: now.toISOString(),
    lastRefreshedAt: now.toISOString(),
  };

  const host = hostFromUrl(opts.serverUrl);
  const keyDir = path.join(opts.homeDir, '.riff', 'keys', host);
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const file = path.join(keyDir, 'credentials.json');
  fs.writeFileSync(file, JSON.stringify(creds, null, 2), { mode: 0o600 });

  return {
    email: user.email,
    userId: user.userId,
    deviceId: issued.device.deviceId,
    accessToken,
  };
}
