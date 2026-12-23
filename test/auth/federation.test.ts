import { describe, it, expect } from 'vitest';
import {
  findOrCreateUserFromFederation,
  findUserByEmail,
  createStubUser,
  linkProvider,
} from '../../src/store/user-store.js';

describe('user-store: federation linker', () => {
  it('creates a user on first federation', async () => {
    const user = await findOrCreateUserFromFederation({
      email: 'new@example.com',
      displayName: 'New',
      provider: { type: 'google', sub: 'goog_new' },
    });
    expect(user.userId).toMatch(/^usr_/);
    expect(user.email).toBe('new@example.com');
    expect(user.providers).toHaveLength(1);
    expect(user.providers[0].type).toBe('google');
  });

  it('matches existing user by email and adds the new provider', async () => {
    await findOrCreateUserFromFederation({
      email: 'multi@example.com',
      displayName: 'Multi',
      provider: { type: 'google', sub: 'goog_multi' },
    });
    const linked = await findOrCreateUserFromFederation({
      email: 'multi@example.com',
      displayName: 'Multi',
      provider: { type: 'github', sub: 'gh_multi' },
    });
    expect(linked.providers.map(p => p.type).sort()).toEqual(['github', 'google']);
  });

  it('canonicalises email case', async () => {
    await findOrCreateUserFromFederation({
      email: 'Case@Example.com',
      displayName: 'Case',
      provider: { type: 'google', sub: 'goog_case' },
    });
    const found = await findUserByEmail('case@example.com');
    expect(found).not.toBeNull();
    expect(found?.email).toBe('case@example.com');
  });

  it('promotes a stub user on first federation', async () => {
    const stub = await createStubUser('stub@example.com');
    expect(stub.stub).toBe(true);
    const promoted = await findOrCreateUserFromFederation({
      email: 'stub@example.com',
      displayName: 'Stub',
      provider: { type: 'google', sub: 'goog_stub' },
    });
    expect(promoted.userId).toBe(stub.userId);
    expect(promoted.stub).toBeUndefined();
    expect(promoted.providers).toHaveLength(1);
  });

  it('rejects linking a different sub for an already-linked provider', async () => {
    const user = await findOrCreateUserFromFederation({
      email: 'fixed@example.com',
      displayName: 'Fixed',
      provider: { type: 'google', sub: 'goog_fixed_a' },
    });
    await expect(
      linkProvider(user.userId, { type: 'google', sub: 'goog_fixed_b' }),
    ).rejects.toThrow(/already linked/);
  });
});
