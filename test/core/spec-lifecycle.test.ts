import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSpec, uploadSpec, joinSpec, getSpec, listAllSpecs } from '../../src/core/spec-lifecycle.js';
import { getSpecDir } from '../../src/store/spec-store.js';
import { createTestSpec } from '../helpers.js';

describe('createSpec', () => {
  it('writes meta.json and content.md', async () => {
    const { specId, meta } = await createTestSpec({ title: 'My First Spec' });

    expect(specId).toMatch(/^my-first-spec-/);
    expect(meta.title).toBe('My First Spec');
    expect(meta.status).toBe('drafting');
    expect(meta.currentVersion).toBe(0);
    expect(meta.participants).toHaveLength(1);
    expect(meta.participants[0].name).toBe('alice');
    expect(meta.createdBy).toBe('alice');

    const specDir = getSpecDir(specId);
    const metaJson = JSON.parse(await fs.readFile(path.join(specDir, 'meta.json'), 'utf-8'));
    expect(metaJson.title).toBe('My First Spec');

    const content = await fs.readFile(path.join(specDir, 'content.md'), 'utf-8');
    expect(content).toBe('');
  });

  it('writes emails.json when email provided', async () => {
    const { specId } = await createTestSpec({ email: 'alice@example.com' });
    const specDir = getSpecDir(specId);
    const emails = JSON.parse(await fs.readFile(path.join(specDir, 'emails.json'), 'utf-8'));
    expect(emails).toEqual({ alice: 'alice@example.com' });
  });

  it('does not write emails.json when no email', async () => {
    const { specId } = await createTestSpec();
    const specDir = getSpecDir(specId);
    await expect(fs.access(path.join(specDir, 'emails.json'))).rejects.toThrow();
  });

  it('appends changelog event', async () => {
    const { specId } = await createTestSpec();
    const specDir = getSpecDir(specId);
    const changelog = JSON.parse(await fs.readFile(path.join(specDir, 'changelog.json'), 'utf-8'));
    expect(changelog.events).toHaveLength(1);
    expect(changelog.events[0].type).toBe('spec_created');
  });
});

describe('joinSpec', () => {
  it('adds a new participant', async () => {
    const { specId } = await createTestSpec();
    const { meta } = await joinSpec({ specId, participantName: 'bob' });
    expect(meta.participants).toHaveLength(2);
    expect(meta.participants[1].name).toBe('bob');
  });

  it('updates lastActiveAt for existing participant without duplicating', async () => {
    const { specId } = await createTestSpec();
    const { meta } = await joinSpec({ specId, participantName: 'alice' });
    expect(meta.participants).toHaveLength(1);
  });

  it('persists email and returns hasEmail', async () => {
    const { specId } = await createTestSpec();
    const { hasEmail } = await joinSpec({ specId, participantName: 'bob', email: 'bob@example.com' });
    expect(hasEmail).toBe(true);
  });

  it('returns hasEmail false when no email provided and none stored', async () => {
    const { specId } = await createTestSpec();
    const { hasEmail } = await joinSpec({ specId, participantName: 'bob' });
    expect(hasEmail).toBe(false);
  });

  it('overwrites previous email for same participant', async () => {
    const { specId } = await createTestSpec({ email: 'old@example.com' });
    await joinSpec({ specId, participantName: 'alice', email: 'new@example.com' });
    const specDir = getSpecDir(specId);
    const emails = JSON.parse(await fs.readFile(path.join(specDir, 'emails.json'), 'utf-8'));
    expect(emails.alice).toBe('new@example.com');
  });
});

describe('uploadSpec', () => {
  it('increments version and writes content', async () => {
    const { specId } = await createTestSpec();
    const { version } = await uploadSpec({
      specId,
      participantName: 'alice',
      content: '# Hello',
      message: 'First draft',
      expectedVersion: 0,
    });
    expect(version).toBe(1);

    const specDir = getSpecDir(specId);
    const content = await fs.readFile(path.join(specDir, 'content.md'), 'utf-8');
    expect(content).toBe('# Hello');

    // Version snapshot saved
    const snapshot = JSON.parse(
      await fs.readFile(path.join(specDir, 'versions', 'v1.json'), 'utf-8'),
    );
    expect(snapshot.version).toBe(1);
    expect(snapshot.content).toBe('# Hello');
  });

  it('throws on finalized spec', async () => {
    const { specId } = await createTestSpec();
    // Manually finalize by writing meta
    const specDir = getSpecDir(specId);
    const meta = JSON.parse(await fs.readFile(path.join(specDir, 'meta.json'), 'utf-8'));
    meta.status = 'finalized';
    await fs.writeFile(path.join(specDir, 'meta.json'), JSON.stringify(meta));

    await expect(
      uploadSpec({ specId, participantName: 'alice', content: 'x', expectedVersion: 0 }),
    ).rejects.toThrow('Cannot upload to a finalized spec');
  });
});

describe('getSpec', () => {
  it('returns meta, content, and discussion summaries', async () => {
    const { specId } = await createTestSpec();
    await uploadSpec({ specId, participantName: 'alice', content: '# Content', expectedVersion: 0 });

    const result = await getSpec({ specId });
    expect(result.meta.specId).toBe(specId);
    expect(result.content).toBe('# Content');
    expect(result.discussions).toEqual([]);
  });
});

describe('listAllSpecs', () => {
  it('lists specs the caller participates in, sorted by updatedAt desc', async () => {
    const owner = `lister-${Date.now()}@test.com`;
    const { specId: id1 } = await createTestSpec({ title: 'First', participantName: 'lister', email: owner });
    // Small delay to ensure different updatedAt
    await new Promise(r => setTimeout(r, 50));
    const { specId: id2 } = await createTestSpec({ title: 'Second', participantName: 'lister', email: owner });

    const { specs } = await listAllSpecs({ email: owner });
    const ids = specs.map(s => s.specId);
    expect(ids).toContain(id1);
    expect(ids).toContain(id2);
    expect(ids.indexOf(id2)).toBeLessThan(ids.indexOf(id1));
  });

  it('filters by participant email — non-participants do not see private specs', async () => {
    const charlie = `charlie-${Date.now()}@test.com`;
    const dave = `dave-${Date.now()}@test.com`;
    const { specId } = await createTestSpec({ participantName: 'charlie', email: charlie });
    await createTestSpec({ participantName: 'dave', email: dave });

    const charlieView = await listAllSpecs({ email: charlie });
    expect(charlieView.specs.map(s => s.specId)).toContain(specId);
    // Dave should not see Charlie's spec.
    const daveView = await listAllSpecs({ email: dave });
    expect(daveView.specs.map(s => s.specId)).not.toContain(specId);
  });
});
