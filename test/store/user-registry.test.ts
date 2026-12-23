import { describe, it, expect, beforeAll } from 'vitest';
import { upsertUser, lookupUsers, getUser } from '../../src/store/user-registry.js';
import { ensureDataDir } from '../../src/store/spec-store.js';

describe('user-registry', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  it('upsertUser creates new entry', async () => {
    const email = `new-${Date.now()}@test.com`;
    await upsertUser(email, 'New User');
    const user = await getUser(email);
    expect(user).not.toBeNull();
    expect(user!.displayName).toBe('New User');
    expect(user!.lastSeen).toBeTruthy();
  });

  it('upsertUser updates existing entry', async () => {
    const email = `update-${Date.now()}@test.com`;
    await upsertUser(email, 'Old Name');
    const before = await getUser(email);

    // Small delay to ensure lastSeen differs
    await new Promise(r => setTimeout(r, 10));
    await upsertUser(email, 'New Name');

    const after = await getUser(email);
    expect(after!.displayName).toBe('New Name');
    expect(after!.lastSeen >= before!.lastSeen).toBe(true);
  });

  it('lookupUsers matches email prefix and displayName substring', async () => {
    const ts = Date.now();
    await upsertUser(`lookup-alice-${ts}@test.com`, 'Alice Lookup');
    await upsertUser(`lookup-bob-${ts}@test.com`, 'Bob Lookup');

    // Search by email prefix
    const byEmail = await lookupUsers(`lookup-alice-${ts}`, 5);
    expect(byEmail).toHaveLength(1);
    expect(byEmail[0].displayName).toBe('Alice Lookup');

    // Search by name substring (case-insensitive)
    const byName = await lookupUsers('lookup', 10);
    expect(byName.length).toBeGreaterThanOrEqual(2);
  });

  it('lookupUsers respects limit and sorts by lastSeen desc', async () => {
    const ts = Date.now();
    await upsertUser(`limit-a-${ts}@test.com`, 'Limit A');
    await new Promise(r => setTimeout(r, 10));
    await upsertUser(`limit-b-${ts}@test.com`, 'Limit B');

    const results = await lookupUsers(`limit-`, 1);
    expect(results).toHaveLength(1);
    // Most recent first
    expect(results[0].displayName).toBe('Limit B');
  });
});
