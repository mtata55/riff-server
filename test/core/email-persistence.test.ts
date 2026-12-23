import { describe, it, expect } from 'vitest';
import { createSpec, joinSpec } from '../../src/core/spec-lifecycle.js';
import { readEmails } from '../../src/store/spec-store.js';

describe('email persistence', () => {
  it('createSpec with email stores in emails.json', async () => {
    const { specId } = await createSpec({
      title: 'Email Test',
      description: 'test',
      participantName: 'alice',
      email: 'alice@test.com',
    });
    const emails = await readEmails(specId);
    expect(emails).toEqual({ alice: 'alice@test.com' });
  });

  it('joinSpec with email stores for joining participant', async () => {
    const { specId } = await createSpec({
      title: 'Join Email',
      description: 'test',
      participantName: 'alice',
    });
    await joinSpec({ specId, participantName: 'bob', email: 'bob@test.com' });
    const emails = await readEmails(specId);
    expect(emails.bob).toBe('bob@test.com');
  });

  it('multiple participants each get their own entry', async () => {
    const { specId } = await createSpec({
      title: 'Multi Email',
      description: 'test',
      participantName: 'alice',
      email: 'alice@test.com',
    });
    await joinSpec({ specId, participantName: 'bob', email: 'bob@test.com' });
    await joinSpec({ specId, participantName: 'charlie', email: 'charlie@test.com' });

    const emails = await readEmails(specId);
    expect(Object.keys(emails)).toHaveLength(3);
    expect(emails.alice).toBe('alice@test.com');
    expect(emails.bob).toBe('bob@test.com');
    expect(emails.charlie).toBe('charlie@test.com');
  });

  it('joinSpec without email does not clobber existing', async () => {
    const { specId } = await createSpec({
      title: 'No Clobber',
      description: 'test',
      participantName: 'alice',
      email: 'alice@test.com',
    });
    await joinSpec({ specId, participantName: 'alice' });
    const emails = await readEmails(specId);
    expect(emails.alice).toBe('alice@test.com');
  });

  it('joinSpec with new email overwrites old one', async () => {
    const { specId } = await createSpec({
      title: 'Overwrite Email',
      description: 'test',
      participantName: 'alice',
      email: 'old@test.com',
    });
    await joinSpec({ specId, participantName: 'alice', email: 'new@test.com' });
    const emails = await readEmails(specId);
    expect(emails.alice).toBe('new@test.com');
  });

  it('readEmails returns {} for spec with no emails', async () => {
    const { specId } = await createSpec({
      title: 'No Emails',
      description: 'test',
      participantName: 'alice',
    });
    const emails = await readEmails(specId);
    expect(emails).toEqual({});
  });

  it('joinSpec returns hasEmail correctly', async () => {
    const { specId } = await createSpec({
      title: 'HasEmail Check',
      description: 'test',
      participantName: 'alice',
    });

    const { hasEmail: withoutEmail } = await joinSpec({ specId, participantName: 'bob' });
    expect(withoutEmail).toBe(false);

    const { hasEmail: withEmail } = await joinSpec({
      specId,
      participantName: 'charlie',
      email: 'charlie@test.com',
    });
    expect(withEmail).toBe(true);
  });
});
