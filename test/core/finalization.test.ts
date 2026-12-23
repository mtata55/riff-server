import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { finalize, exportSpec } from '../../src/core/finalization.js';
import { readMeta, getSpecDir } from '../../src/store/spec-store.js';
import { createSpecWithContent } from '../helpers.js';

describe('finalize', () => {
  it('sets status to finalized and writes spec.md and spec.json', async () => {
    const { specId } = await createSpecWithContent('# The Spec');

    const { finalizedAt } = await finalize({ specId, participantName: 'alice' });
    expect(finalizedAt).toBeTruthy();

    const meta = await readMeta(specId);
    expect(meta.status).toBe('finalized');
    expect(meta.finalizedBy).toBe('alice');
    expect(meta.finalizedAt).toBe(finalizedAt);

    const specDir = getSpecDir(specId);
    const md = await fs.readFile(path.join(specDir, 'finalized', 'spec.md'), 'utf-8');
    expect(md).toContain('# The Spec');
    expect(md).toContain('Finalized by alice');

    const json = JSON.parse(await fs.readFile(path.join(specDir, 'finalized', 'spec.json'), 'utf-8'));
    expect(json.specId).toBe(specId);
    expect(json.finalizedBy).toBe('alice');
    expect(json.content).toBe('# The Spec');
  });

  it('throws on already finalized spec', async () => {
    const { specId } = await createSpecWithContent('# Content');
    await finalize({ specId, participantName: 'alice' });

    await expect(
      finalize({ specId, participantName: 'bob' }),
    ).rejects.toThrow('Spec is already finalized');
  });
});

describe('exportSpec', () => {
  it('exports finalized markdown', async () => {
    const { specId } = await createSpecWithContent('# Export Test');
    await finalize({ specId, participantName: 'alice' });

    const result = await exportSpec({ specId, format: 'markdown', include: 'all' }) as { format: string; content: string };
    expect(result.format).toBe('markdown');
    expect(result.content).toContain('# Export Test');
  });

  it('exports finalized json with content filter', async () => {
    const { specId } = await createSpecWithContent('# JSON Export');
    await finalize({ specId, participantName: 'alice' });

    const result = await exportSpec({ specId, format: 'json', include: 'content' }) as Record<string, unknown>;
    expect(result.format).toBe('json');
    expect(result.content).toBe('# JSON Export');
    expect(result).not.toHaveProperty('editHistory');
  });

  it('exports drafting spec as json', async () => {
    const { specId } = await createSpecWithContent('# Draft');

    const result = await exportSpec({ specId, format: 'json', include: 'content' }) as Record<string, unknown>;
    expect(result.status).toBe('drafting');
    expect(result.content).toBe('# Draft');
  });
});
