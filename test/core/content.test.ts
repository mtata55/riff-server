import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { updateSpec } from '../../src/core/content.js';
import { getSpecDir } from '../../src/store/spec-store.js';
import { createSpecWithContent } from '../helpers.js';

describe('updateSpec', () => {
  it('creates new version with correct expectedVersion', async () => {
    const { specId, version } = await createSpecWithContent('# V1');
    const result = await updateSpec({
      specId,
      participantName: 'alice',
      content: '# V2',
      message: 'Update heading',
      expectedVersion: version,
    });

    expect(result).toEqual({ version: 2 });

    const specDir = getSpecDir(specId);
    const content = await fs.readFile(path.join(specDir, 'content.md'), 'utf-8');
    expect(content).toBe('# V2');
  });

  it('returns conflict on version mismatch', async () => {
    const { specId } = await createSpecWithContent('# V1');

    // Update once to move to v2
    await updateSpec({
      specId,
      participantName: 'alice',
      content: '# V2',
      message: 'v2',
      expectedVersion: 1,
    });

    // Now try to update expecting v1 (stale)
    const result = await updateSpec({
      specId,
      participantName: 'bob',
      content: '# Bob version',
      message: 'bob update',
      expectedVersion: 1,
    });

    expect(result).toHaveProperty('conflict', true);
    expect(result).toHaveProperty('currentVersion', 2);
    expect(result).toHaveProperty('diff');
  });

  it('throws on finalized spec', async () => {
    const { specId } = await createSpecWithContent('# V1');

    // Manually finalize
    const specDir = getSpecDir(specId);
    const meta = JSON.parse(await fs.readFile(path.join(specDir, 'meta.json'), 'utf-8'));
    meta.status = 'finalized';
    await fs.writeFile(path.join(specDir, 'meta.json'), JSON.stringify(meta));

    await expect(
      updateSpec({
        specId,
        participantName: 'alice',
        content: '# V2',
        message: 'nope',
        expectedVersion: 1,
      }),
    ).rejects.toThrow('Cannot update a finalized spec');
  });
});
