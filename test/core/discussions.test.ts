import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import {
  openDiscussion,
  reply,
  resolveDiscussion,
  getDiscussion,
} from '../../src/core/discussions.js';
import { getSpecDir } from '../../src/store/spec-store.js';
import { createTestSpec } from '../helpers.js';

describe('openDiscussion', () => {
  it('creates discussion with initial reply', async () => {
    const { specId } = await createTestSpec();
    const { discussion } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'API design',
      body: 'Should we use REST or GraphQL?',
      heading: 'Architecture',
    });

    expect(discussion.id).toMatch(/^disc-/);
    expect(discussion.topic).toBe('API design');
    expect(discussion.heading).toBe('Architecture');
    expect(discussion.status).toBe('open');
    expect(discussion.openedBy).toBe('alice');
    expect(discussion.replies).toHaveLength(1);
    expect(discussion.replies[0].body).toBe('Should we use REST or GraphQL?');
  });

  it('throws on finalized spec', async () => {
    const { specId } = await createTestSpec();
    const specDir = getSpecDir(specId);
    const meta = JSON.parse(await fs.readFile(`${specDir}/meta.json`, 'utf-8'));
    meta.status = 'finalized';
    await fs.writeFile(`${specDir}/meta.json`, JSON.stringify(meta));

    await expect(
      openDiscussion({ specId, participantName: 'alice', topic: 'x', body: 'y' }),
    ).rejects.toThrow('Cannot open discussion on a finalized spec');
  });
});

describe('reply', () => {
  it('adds reply to existing discussion', async () => {
    const { specId } = await createTestSpec();
    const { discussion } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Design',
      body: 'Thoughts?',
    });

    const result = await reply({
      specId,
      discussionId: discussion.id,
      participantName: 'bob',
      body: 'I agree',
    });

    expect(result.reply.id).toMatch(/^reply-/);
    expect(result.reply.participantName).toBe('bob');
    expect(result.reply.body).toBe('I agree');
  });

  it('throws on resolved discussion', async () => {
    const { specId } = await createTestSpec();
    const { discussion } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Design',
      body: 'Thoughts?',
    });
    await resolveDiscussion({
      specId,
      discussionId: discussion.id,
      participantName: 'alice',
      resolution: 'Agreed',
    });

    await expect(
      reply({ specId, discussionId: discussion.id, participantName: 'bob', body: 'late' }),
    ).rejects.toThrow('Cannot reply to a resolved discussion');
  });

  it('throws on nonexistent discussion', async () => {
    const { specId } = await createTestSpec();
    await expect(
      reply({ specId, discussionId: 'disc-nonexistent', participantName: 'bob', body: 'hi' }),
    ).rejects.toThrow('Discussion disc-nonexistent not found');
  });
});

describe('resolveDiscussion', () => {
  it('sets status, resolvedBy, and resolution', async () => {
    const { specId } = await createTestSpec();
    const { discussion: opened } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Auth',
      body: 'Use JWT?',
    });

    const { discussion } = await resolveDiscussion({
      specId,
      discussionId: opened.id,
      participantName: 'bob',
      resolution: 'Yes, JWT with refresh tokens',
    });

    expect(discussion.status).toBe('resolved');
    expect(discussion.resolvedBy).toBe('bob');
    expect(discussion.resolution).toBe('Yes, JWT with refresh tokens');
    expect(discussion.resolvedAt).toBeTruthy();
  });

  it('throws on already resolved discussion', async () => {
    const { specId } = await createTestSpec();
    const { discussion } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Auth',
      body: 'Use JWT?',
    });
    await resolveDiscussion({
      specId,
      discussionId: discussion.id,
      participantName: 'alice',
    });

    await expect(
      resolveDiscussion({ specId, discussionId: discussion.id, participantName: 'bob' }),
    ).rejects.toThrow('Discussion is already resolved');
  });
});

describe('getDiscussion', () => {
  it('returns full thread', async () => {
    const { specId } = await createTestSpec();
    const { discussion: opened } = await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Caching',
      body: 'Redis or Memcached?',
    });

    const result = await getDiscussion({ specId, discussionId: opened.id });
    expect(result).not.toBeNull();
    expect(result!.topic).toBe('Caching');
    expect(result!.replies).toHaveLength(1);
  });

  it('returns null for nonexistent discussion', async () => {
    const { specId } = await createTestSpec();
    const result = await getDiscussion({ specId, discussionId: 'disc-nope' });
    expect(result).toBeNull();
  });
});
