/**
 * TTL purge of never-authorized DCR registrations. DCR is unauthenticated,
 * so probes and aborted connector setups leave orphan client records
 * (lastUsedAt === createdAt) that previously accumulated forever.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as oauthClientStore from '../../src/store/oauth-client-store.js';

function register(name: string) {
  return oauthClientStore.registerClient({
    clientName: name,
    redirectUris: ['https://claude.com/api/mcp/auth_callback'],
    grantTypes: ['authorization_code', 'refresh_token'],
    responseTypes: ['code'],
  });
}

describe('purgeNeverAuthorizedClients', () => {
  beforeEach(async () => {
    await oauthClientStore._resetClientsForTests();
  });

  it('purges never-authorized clients past the TTL and keeps authorized ones', async () => {
    const orphan = await register('orphan-probe');
    const live = await register('live-connector');
    // Simulate a successful /authorize: touch bumps lastUsedAt past createdAt.
    await new Promise(r => setTimeout(r, 5));
    await oauthClientStore.touchClient(live.clientId);

    // ttl=0 → every never-authorized record is already expired.
    const purged = await oauthClientStore.purgeNeverAuthorizedClients(0);

    expect(purged).toBe(1);
    expect(await oauthClientStore.findClient(orphan.clientId)).toBeNull();
    expect(await oauthClientStore.findClient(live.clientId)).not.toBeNull();
  });

  it('keeps never-authorized clients still inside the TTL', async () => {
    const fresh = await register('fresh-registration');
    const purged = await oauthClientStore.purgeNeverAuthorizedClients(); // 7d default
    expect(purged).toBe(0);
    expect(await oauthClientStore.findClient(fresh.clientId)).not.toBeNull();
  });

  it('is idempotent — a second sweep finds nothing', async () => {
    await register('orphan-a');
    await register('orphan-b');
    expect(await oauthClientStore.purgeNeverAuthorizedClients(0)).toBe(2);
    expect(await oauthClientStore.purgeNeverAuthorizedClients(0)).toBe(0);
  });

  it('registration inline-sweeps expired orphans (litter cleaned at the source)', async () => {
    // Backdate an orphan past the TTL by rewriting its timestamps via the
    // store's own file — registerClient should then drop it on the next
    // registration without an explicit purge call.
    const orphan = await register('old-orphan');
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const { getDataDir } = await import('../../src/store/spec-store.js');
    const storePath = path.join(getDataDir(), 'oauth-clients', 'clients.json');
    const file = JSON.parse(await fs.readFile(storePath, 'utf-8'));
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    for (const c of file.clients) {
      if (c.clientId === orphan.clientId) { c.createdAt = old; c.lastUsedAt = old; }
    }
    await fs.writeFile(storePath, JSON.stringify(file));

    await register('new-registration');
    expect(await oauthClientStore.findClient(orphan.clientId)).toBeNull();
  });
});
