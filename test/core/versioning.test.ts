import { describe, it, expect } from 'vitest';
import { listVersions, getVersion, diffVersions, rollback } from '../../src/core/versioning.js';
import { updateSpec } from '../../src/core/content.js';
import { createSpecWithContent } from '../helpers.js';

describe('listVersions', () => {
  it('returns versions newest first with pagination', async () => {
    const { specId } = await createSpecWithContent('# V1');
    await updateSpec({ specId, participantName: 'alice', content: '# V2', message: 'v2', expectedVersion: 1 });
    await updateSpec({ specId, participantName: 'alice', content: '# V3', message: 'v3', expectedVersion: 2 });

    const { versions, hasMore } = await listVersions({ specId, limit: 2, offset: 0 });
    expect(versions).toHaveLength(2);
    expect(versions[0].version).toBe(3);
    expect(versions[1].version).toBe(2);
    expect(hasMore).toBe(true);

    const page2 = await listVersions({ specId, limit: 2, offset: 2 });
    expect(page2.versions).toHaveLength(1);
    expect(page2.versions[0].version).toBe(1);
    expect(page2.hasMore).toBe(false);
  });
});

describe('getVersion', () => {
  it('returns full snapshot', async () => {
    const { specId } = await createSpecWithContent('# Hello');
    const snapshot = await getVersion({ specId, version: 1 });
    expect(snapshot).not.toBeNull();
    expect(snapshot!.version).toBe(1);
    expect(snapshot!.content).toBe('# Hello');
  });

  it('returns null for nonexistent version', async () => {
    const { specId } = await createSpecWithContent('# Hello');
    const snapshot = await getVersion({ specId, version: 999 });
    expect(snapshot).toBeNull();
  });
});

describe('diffVersions', () => {
  it('produces valid unified diff', async () => {
    const { specId } = await createSpecWithContent('line1\nline2');
    await updateSpec({ specId, participantName: 'alice', content: 'line1\nline2\nline3', message: 'add line', expectedVersion: 1 });

    const { diff } = await diffVersions({ specId, from: 1, to: 2 });
    expect(diff).toContain('---');
    expect(diff).toContain('+++');
    expect(diff).toContain('+line3');
  });
});

describe('rollback', () => {
  it('creates new version with old content', async () => {
    const { specId } = await createSpecWithContent('# Original');
    await updateSpec({ specId, participantName: 'alice', content: '# Changed', message: 'change', expectedVersion: 1 });

    const result = await rollback({
      specId,
      version: 1,
      participantName: 'alice',
      message: 'Rollback to v1',
      expectedVersion: 2,
    });

    expect(result).toEqual({ version: 3 });

    const snapshot = await getVersion({ specId, version: 3 });
    expect(snapshot!.content).toBe('# Original');
  });

  it('returns conflict on version mismatch', async () => {
    const { specId } = await createSpecWithContent('# V1');
    await updateSpec({ specId, participantName: 'alice', content: '# V2', message: 'v2', expectedVersion: 1 });

    const result = await rollback({
      specId,
      version: 1,
      participantName: 'alice',
      message: 'rollback',
      expectedVersion: 1, // stale — current is 2
    });

    expect(result).toHaveProperty('conflict', true);
    expect(result).toHaveProperty('currentVersion', 2);
  });
});
