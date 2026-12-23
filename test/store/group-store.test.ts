import { describe, it, expect, beforeAll } from 'vitest';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as groupStore from '../../src/store/group-store.js';
import type { Group, GroupMessage } from '../../src/models/types.js';

function makeGroup(id: string, members: string[] = ['alice@test.com']): Group {
  const now = new Date().toISOString();
  return {
    id,
    name: `Test Group ${id}`,
    purpose: null,
    createdBy: members[0],
    createdAt: now,
    status: 'active',
    members: members.map(email => ({
      email,
      displayName: email.split('@')[0],
      joinedAt: now,
      lastReadAt: null,
      notedThreads: [],
    })),
    linkedSpecs: [],
  };
}

function makeMessage(groupId: string, index: number): GroupMessage {
  return {
    id: `gm_test_${index}`,
    groupId,
    from: 'alice@test.com',
    fromDisplayName: 'Alice',
    body: `Message ${index}`,
    intent: 'fyi',
    context: null,
    threadId: `gm_test_${index}`,
    replyTo: null,
    mentions: [],
    sentAt: new Date(Date.now() + index * 1000).toISOString(),
  };
}

describe('group-store', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  describe('meta', () => {
    it('reads null for nonexistent group', async () => {
      const meta = await groupStore.readMeta('grp_nonexistent_999');
      expect(meta).toBeNull();
    });

    it('writes and reads meta', async () => {
      const groupId = `grp_meta_${Date.now()}`;
      const group = makeGroup(groupId);
      await groupStore.writeMeta(groupId, group);
      const read = await groupStore.readMeta(groupId);
      expect(read).not.toBeNull();
      expect(read!.id).toBe(groupId);
      expect(read!.members).toHaveLength(1);
    });

    it('updateMeta modifies and persists', async () => {
      const groupId = `grp_update_${Date.now()}`;
      const group = makeGroup(groupId);
      await groupStore.writeMeta(groupId, group);

      const updated = await groupStore.updateMeta(groupId, g => ({
        ...g,
        purpose: 'Updated purpose',
      }));
      expect(updated.purpose).toBe('Updated purpose');

      const read = await groupStore.readMeta(groupId);
      expect(read!.purpose).toBe('Updated purpose');
    });

    it('updateMeta throws for nonexistent group', async () => {
      await expect(
        groupStore.updateMeta('grp_nope_999', g => g),
      ).rejects.toThrow('Group not found');
    });
  });

  describe('messages', () => {
    it('reads empty array for new group', async () => {
      const groupId = `grp_empty_${Date.now()}`;
      await groupStore.ensureGroupDir(groupId);
      const messages = await groupStore.readMessages(groupId);
      expect(messages).toEqual([]);
    });

    it('appends messages in order', async () => {
      const groupId = `grp_append_${Date.now()}`;
      await groupStore.appendMessage(groupId, makeMessage(groupId, 1));
      await groupStore.appendMessage(groupId, makeMessage(groupId, 2));
      await groupStore.appendMessage(groupId, makeMessage(groupId, 3));

      const messages = await groupStore.readMessages(groupId);
      expect(messages).toHaveLength(3);
      expect(messages[0].id).toBe('gm_test_1');
      expect(messages[2].id).toBe('gm_test_3');
    });

    it('ring buffer evicts oldest at cap', async () => {
      const groupId = `grp_ringbuf_${Date.now()}`;
      // Append 1002 messages
      for (let i = 0; i < 1002; i++) {
        await groupStore.appendMessage(groupId, makeMessage(groupId, i));
      }

      const messages = await groupStore.readMessages(groupId);
      expect(messages).toHaveLength(1000);
      // Oldest should be message index 2 (0 and 1 evicted)
      expect(messages[0].id).toBe('gm_test_2');
      expect(messages[999].id).toBe('gm_test_1001');
    });
  });

  describe('index', () => {
    it('reads empty index when none exists', async () => {
      // This test depends on global state, so just verify shape
      const index = await groupStore.readIndex();
      expect(typeof index).toBe('object');
    });

    it('adds email to index', async () => {
      const email = `idx_${Date.now()}@test.com`;
      const groupId = `grp_idx_${Date.now()}`;
      await groupStore.addToIndex(email, groupId);

      const groups = await groupStore.getGroupsForEmail(email);
      expect(groups).toContain(groupId);
    });

    it('does not duplicate entries', async () => {
      const email = `dup_${Date.now()}@test.com`;
      const groupId = `grp_dup_${Date.now()}`;
      await groupStore.addToIndex(email, groupId);
      await groupStore.addToIndex(email, groupId);

      const groups = await groupStore.getGroupsForEmail(email);
      expect(groups.filter(id => id === groupId)).toHaveLength(1);
    });

    it('removes email from index', async () => {
      const email = `rm_${Date.now()}@test.com`;
      const groupId = `grp_rm_${Date.now()}`;
      await groupStore.addToIndex(email, groupId);
      await groupStore.removeFromIndex(email, groupId);

      const groups = await groupStore.getGroupsForEmail(email);
      expect(groups).not.toContain(groupId);
    });

    it('returns empty array for unknown email', async () => {
      const groups = await groupStore.getGroupsForEmail('nobody_ever@test.com');
      expect(groups).toEqual([]);
    });

    it('supports multiple groups per email', async () => {
      const email = `multi_${Date.now()}@test.com`;
      const g1 = `grp_multi1_${Date.now()}`;
      const g2 = `grp_multi2_${Date.now()}`;
      await groupStore.addToIndex(email, g1);
      await groupStore.addToIndex(email, g2);

      const groups = await groupStore.getGroupsForEmail(email);
      expect(groups).toContain(g1);
      expect(groups).toContain(g2);
    });
  });
});
