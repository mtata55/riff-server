/**
 * Regression: findOrCreateUserFromFederation must upsert into the legacy
 * user-registry, not just the user-store.
 *
 * Incident (2026-04-21): Cowork-federated users appeared in user-store
 * (they could log in, see decisions, hold sessions) but were absent from
 * registry.json, which is what dm_lookup reads and what dm_send checks
 * for `recipientIsNew`. Result: DMs to active Cowork users got treated
 * as brand-new invitations and spawned duplicate invite emails.
 *
 * Pre-Cowork this was masked because CLI users typically sent a DM on
 * first use, and dm.ts's send path upserts the sender into the registry
 * (dm.ts:124). Cowork users often connect-and-read, never tripping that
 * upsert.
 *
 * The fix added an upsertUser call inside findOrCreateUserFromFederation
 * + a one-shot reconcile function. This suite locks both in.
 */
import { describe, it, expect } from 'vitest';
import { findOrCreateUserFromFederation, reconcileRegistryFromUserStore, createUser } from '../../src/store/user-store.js';
import * as userRegistry from '../../src/store/user-registry.js';

describe('federation → user-registry sync', () => {
  it('federating a brand-new user populates the legacy registry', async () => {
    const email = `sync-new-${Date.now()}@example.com`;
    await findOrCreateUserFromFederation({
      email,
      displayName: 'Sync New',
      provider: { type: 'google', sub: `goog_sync_new_${Date.now()}` },
    });
    expect(await userRegistry.hasUser(email)).toBe(true);
  });

  it('federating an existing user refreshes the registry lastSeen', async () => {
    const email = `sync-existing-${Date.now()}@example.com`;
    const sub = `goog_sync_ex_${Date.now()}`; // same sub both calls — same user, not a conflict
    await findOrCreateUserFromFederation({
      email, displayName: 'Sync Existing',
      provider: { type: 'google', sub },
    });
    const before = await userRegistry.getUser(email);
    expect(before).not.toBeNull();
    await new Promise(r => setTimeout(r, 20));
    await findOrCreateUserFromFederation({
      email, displayName: 'Sync Existing',
      provider: { type: 'google', sub },
    });
    const after = await userRegistry.getUser(email);
    expect(after).not.toBeNull();
    expect(after!.lastSeen >= before!.lastSeen).toBe(true);
  });

  it('reconcileRegistryFromUserStore backfills users who were created outside the federation path', async () => {
    // Simulate a user created in user-store without the registry upsert
    // (i.e., the pre-fix state — e.g., createUser called directly from a
    // test, or a historical Cowork federation before the hotfix landed).
    const email = `backfill-${Date.now()}@example.com`;
    await createUser({
      email,
      displayName: 'Backfill Test',
      provider: { type: 'google', sub: `goog_backfill_${Date.now()}` },
    });
    // Sanity: createUser does NOT upsert into registry by itself.
    const before = await userRegistry.hasUser(email);
    // (If we ever decide to make createUser upsert too, this assertion
    //  becomes trivially true, which is fine — the reconcile still returns
    //  the right shape.)
    const { checked, added } = await reconcileRegistryFromUserStore();
    expect(checked).toBeGreaterThan(0);
    // The email must be in the registry after reconcile regardless of
    // whether createUser wrote it directly.
    expect(await userRegistry.hasUser(email)).toBe(true);
    // If it WAS missing before, added >= 1. If it was already there
    // (future-compat), added could be 0. Both are acceptable.
    if (!before) expect(added).toBeGreaterThanOrEqual(1);
  });
});
