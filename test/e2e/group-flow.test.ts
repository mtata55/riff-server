/**
 * E2E tests for group messaging REST endpoints.
 *
 * Tests the full lifecycle: create group → send messages → read inbox → manage members → noted → triage.
 * Uses supertest against the real Express app with Bearer JWT auth.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import { upsertUser } from '../../src/store/user-registry.js';
import { mintTestJwt } from '../helpers.js';

let counter = 0;
function email(prefix: string): string {
  return `${prefix}-${Date.now()}-${counter++}@test.com`;
}

async function mkUser(addr: string, name: string): Promise<string> {
  await upsertUser(addr, name);
  return (await mintTestJwt({ email: addr, name })).token;
}

function auth(jwt: string): [string, string] {
  return ['Authorization', `Bearer ${jwt}`];
}

describe('e2e: group flow', () => {
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    await ensureDataDir();
    app = createApp();
  });

  afterAll(() => {
    delete process.env.GOOGLE_CLIENT_ID;
  });

  describe('group creation', () => {
    it('POST /api/groups creates a group and returns it', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');

      const res = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'API Design', purpose: 'REST vs GraphQL', members: [bob] });

      expect(res.status).toBe(201);
      expect(res.body.group.id).toMatch(/^grp-/);
      expect(res.body.group.name).toBe('API Design');
      expect(res.body.group.purpose).toBe('REST vs GraphQL');
      expect(res.body.group.members).toHaveLength(2);
      expect(res.body.group.members.map((m: any) => m.email)).toContain(alice);
      expect(res.body.group.members.map((m: any) => m.email)).toContain(bob);
    });

    it('POST /api/groups rejects empty name', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const res = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: '', members: [] });

      expect(res.status).toBe(400);
    });

    it('GET /api/groups lists groups for a user', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Listed Group', members: [] });
      expect(createRes.status).toBe(201);

      const res = await request(app)
        .get('/api/groups')
        .set(...auth(aliceJwt));

      expect(res.status).toBe(200);
      expect(res.body.groups.length).toBeGreaterThanOrEqual(1);
      expect(res.body.groups.some((g: any) => g.name === 'Listed Group')).toBe(true);
    });

    it('GET /api/groups/:id returns group meta', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Meta Group', members: [] });

      const groupId = createRes.body.group.id;
      const res = await request(app)
        .get(`/api/groups/${groupId}`)
        .set(...auth(aliceJwt));

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(groupId);
      expect(res.body.name).toBe('Meta Group');
    });
  });

  describe('messaging', () => {
    it('POST /api/groups/:id/messages sends a message', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Msg Group', members: [] });
      const groupId = createRes.body.group.id;

      const res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Hello group!', intent: 'fyi' });

      expect(res.status).toBe(201);
      expect(res.body.message.id).toMatch(/^gm-/);
      expect(res.body.message.body).toBe('Hello group!');
      expect(res.body.message.from).toBe(alice);
      expect(res.body.message.groupId).toBe(groupId);
    });

    it('POST /api/groups/:id/messages rejects non-member', async () => {
      const alice = email('alice');
      const intruder = email('intruder');
      const aliceJwt = await mkUser(alice, 'Alice');
      const intruderJwt = await mkUser(intruder, 'Intruder');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Private', members: [] });
      const groupId = createRes.body.group.id;

      const res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(intruderJwt))
        .send({ body: 'Sneaky', intent: 'fyi' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not a member/);
    });

    it('GET /api/groups/:id/messages returns messages', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Inbox Group', members: [] });
      const groupId = createRes.body.group.id;

      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Message 1', intent: 'fyi' });
      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Message 2', intent: 'request' });

      const res = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=false`)
        .set(...auth(aliceJwt));

      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(2);
      expect(res.body.totalMessages).toBe(2);
      expect(res.body.groupName).toBe('Inbox Group');
    });
  });

  describe('GET /api/groups/messages/:messageId (group_read)', () => {
    it('returns the full untruncated message body', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Read Single', members: [bob] });
      const groupId = createRes.body.group.id;

      const longBody = 'y'.repeat(2500);
      const sendRes = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: longBody, intent: 'fyi' });
      const messageId = sendRes.body.message.id;

      const res = await request(app)
        .get(`/api/groups/messages/${messageId}?groupId=${groupId}`)
        .set(...auth(bobJwt));

      expect(res.status).toBe(200);
      expect(res.body.message.id).toBe(messageId);
      expect(res.body.message.body).toBe(longBody);
      expect(res.body.message.body.length).toBe(2500);
      expect(res.body.groupId).toBe(groupId);
      expect(res.body.groupName).toBe('Read Single');
    });

    it('finds the message without groupId by scanning member groups', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');

      const c1 = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'ScanA', members: [bob] });
      const c2 = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'ScanB', members: [bob] });

      await request(app)
        .post(`/api/groups/${c1.body.group.id}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'in A', intent: 'fyi' });
      const target = await request(app)
        .post(`/api/groups/${c2.body.group.id}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'in B', intent: 'fyi' });

      const res = await request(app)
        .get(`/api/groups/messages/${target.body.message.id}`)
        .set(...auth(bobJwt));

      expect(res.status).toBe(200);
      expect(res.body.groupId).toBe(c2.body.group.id);
      expect(res.body.message.body).toBe('in B');
    });

    it('rejects non-members with "not a member"', async () => {
      const alice = email('alice');
      const eve = email('eve');
      const aliceJwt = await mkUser(alice, 'Alice');
      const eveJwt = await mkUser(eve, 'Eve');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Closed Door', members: [] });
      const groupId = createRes.body.group.id;
      const sendRes = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'private', intent: 'fyi' });

      const res = await request(app)
        .get(`/api/groups/messages/${sendRes.body.message.id}?groupId=${groupId}`)
        .set(...auth(eveJwt));

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/not a member/);
    });

    it('returns 400 when message ID does not exist', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'NoSuch', members: [] });

      const res = await request(app)
        .get(`/api/groups/messages/gm-doesnotexist?groupId=${createRes.body.group.id}`)
        .set(...auth(aliceJwt));

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/Message not found/);
    });

    it('does not advance the read watermark', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Watermark E2E', members: [bob] });
      const groupId = createRes.body.group.id;
      const sendRes = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'still unread', intent: 'fyi' });
      const messageId = sendRes.body.message.id;

      await request(app)
        .get(`/api/groups/messages/${messageId}?groupId=${groupId}`)
        .set(...auth(bobJwt));

      const inbox = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=true`)
        .set(...auth(bobJwt));
      expect(inbox.body.unreadForYou).toBe(1);
      expect(inbox.body.messages.some((m: { id: string }) => m.id === messageId)).toBe(true);
    });
  });

  describe('read watermark', () => {
    it('markRead=false does not advance watermark', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Watermark', members: [bob] });
      const groupId = createRes.body.group.id;

      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Peek at this', intent: 'fyi' });

      // Bob peeks (markRead=false is default)
      await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=false`)
        .set(...auth(bobJwt));

      // Bob's unread should still be > 0
      const res = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=true`)
        .set(...auth(bobJwt));

      expect(res.body.unreadForYou).toBeGreaterThan(0);
    });

    it('markRead=true advances watermark', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'MarkRead', members: [bob] });
      const groupId = createRes.body.group.id;

      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Read this', intent: 'fyi' });

      // Bob reads with markRead=true
      await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=false&markRead=true`)
        .set(...auth(bobJwt));

      // Bob's unread should now be 0
      const res = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=true`)
        .set(...auth(bobJwt));

      expect(res.body.unreadForYou).toBe(0);
    });
  });

  describe('members', () => {
    it('GET /api/groups/:id/members lists members', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Members', members: [bob] });
      const groupId = createRes.body.group.id;

      const res = await request(app)
        .get(`/api/groups/${groupId}/members`)
        .set(...auth(aliceJwt));

      expect(res.status).toBe(200);
      expect(res.body.members).toHaveLength(2);
    });

    it('POST /api/groups/:id/members adds a member', async () => {
      const alice = email('alice');
      const carol = email('carol');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'AddTest', members: [] });
      const groupId = createRes.body.group.id;

      const res = await request(app)
        .post(`/api/groups/${groupId}/members`)
        .set(...auth(aliceJwt))
        .send({ email: carol });

      expect(res.status).toBe(200);
      expect(res.body.added).toBe(true);

      // Verify member was added
      const listRes = await request(app)
        .get(`/api/groups/${groupId}/members`)
        .set(...auth(aliceJwt));
      expect(listRes.body.members).toHaveLength(2);
      expect(listRes.body.members.some((m: any) => m.email === carol)).toBe(true);
    });

    it('DELETE /api/groups/:id/members/:email allows self-removal', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'LeaveTest', members: [bob] });
      const groupId = createRes.body.group.id;

      // PST-2026-012: destructive action requires confirm:true
      const res = await request(app)
        .delete(`/api/groups/${groupId}/members/${encodeURIComponent(bob)}`)
        .set(...auth(bobJwt))
        .send({ confirm: true });

      expect(res.status).toBe(200);
      expect(res.body.removed).toBe(true);
    });

    it('DELETE /api/groups/:id/members/:email rejects removing others', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      await mkUser(bob, 'Bob');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'NoKick', members: [bob] });
      const groupId = createRes.body.group.id;

      // Alice tries to remove Bob (with confirm, so the confirm gate
      // lets the call through to the self-removal check below)
      const res = await request(app)
        .delete(`/api/groups/${groupId}/members/${encodeURIComponent(bob)}`)
        .set(...auth(aliceJwt))
        .send({ confirm: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/only remove yourself/);
    });

    it('DELETE /api/groups/:id/members/:email rejects without confirm (PST-2026-012)', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'ConfirmGate', members: [] });
      const groupId = createRes.body.group.id;

      // No confirm in the body — the handler gate fires before any
      // business logic runs.
      const res = await request(app)
        .delete(`/api/groups/${groupId}/members/${encodeURIComponent(alice)}`)
        .set(...auth(aliceJwt));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('confirm_required');
    });
  });

  describe('noted', () => {
    it('POST /api/groups/:id/noted marks thread as noted', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'NoteTest', members: [] });
      const groupId = createRes.body.group.id;

      const msgRes = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Note me', intent: 'fyi' });
      const threadId = msgRes.body.message.threadId;

      const res = await request(app)
        .post(`/api/groups/${groupId}/noted`)
        .set(...auth(aliceJwt))
        .send({ threadId });

      expect(res.status).toBe(200);
      expect(res.body.noted).toBe(true);
    });

    it('POST /api/groups/:id/noted rejects missing threadId', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'NoThread', members: [] });
      const groupId = createRes.body.group.id;

      const res = await request(app)
        .post(`/api/groups/${groupId}/noted`)
        .set(...auth(aliceJwt))
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/threadId/);
    });
  });

  describe('triage integration', () => {
    it('GET /api/dm/triage includes groups field', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');

      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'TriageTest', members: [bob] });
      const groupId = createRes.body.group.id;

      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Triage me', intent: 'request', mentions: [bob] });

      const res = await request(app)
        .get('/api/dm/triage')
        .set(...auth(bobJwt));

      expect(res.status).toBe(200);
      expect(res.body.groups).toBeDefined();
      expect(res.body.groups.total).toBeGreaterThanOrEqual(1);
      expect(res.body.groups.withUnread).toBeGreaterThanOrEqual(1);
      expect(res.body.groups.mentions).toBeGreaterThanOrEqual(1);
      // Status line should mention groups
      expect(res.body.statusLine).toMatch(/group/i);
    });
  });

  describe('golden path: full lifecycle', () => {
    it('create → send → inbox → reply → noted → triage', async () => {
      const alice = email('alice');
      const bob = email('bob');
      const carol = email('carol');
      const aliceJwt = await mkUser(alice, 'Alice');
      const bobJwt = await mkUser(bob, 'Bob');
      const carolJwt = await mkUser(carol, 'Carol');

      // 1. Alice creates a group
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'Sprint Planning', purpose: 'Estimate tickets', members: [bob, carol] });
      expect(createRes.status).toBe(201);
      const groupId = createRes.body.group.id;
      expect(createRes.body.group.members).toHaveLength(3);

      // 2. Alice sends opening message
      const msg1Res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: '5 tickets need t-shirt estimates', intent: 'request', mentions: [bob, carol] });
      expect(msg1Res.status).toBe(201);
      const threadId = msg1Res.body.message.threadId;

      // 3. Bob replies in thread
      const msg2Res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(bobJwt))
        .send({ body: 'PORTAL-201 is S, PORTAL-202 is M', intent: 'fyi', replyTo: msg1Res.body.message.id });
      expect(msg2Res.status).toBe(201);
      expect(msg2Res.body.message.threadId).toBe(threadId);

      // 4. Carol replies
      const msg3Res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(carolJwt))
        .send({ body: 'Agree on 201. 202 is S for frontend.', intent: 'fyi', replyTo: msg1Res.body.message.id });
      expect(msg3Res.status).toBe(201);

      // 5. Alice catches up (unread only, then marks read)
      const inboxRes = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=true&markRead=true`)
        .set(...auth(aliceJwt));
      expect(inboxRes.status).toBe(200);
      // Alice sent the first message, so she should see Bob's and Carol's as unread
      expect(inboxRes.body.messages.length).toBeGreaterThanOrEqual(2);

      // 6. After marking read, unread should be 0 for Alice
      const rereadRes = await request(app)
        .get(`/api/groups/${groupId}/messages?unreadOnly=true`)
        .set(...auth(aliceJwt));
      expect(rereadRes.body.unreadForYou).toBe(0);

      // 7. Alice notes the thread
      const noteRes = await request(app)
        .post(`/api/groups/${groupId}/noted`)
        .set(...auth(aliceJwt))
        .send({ threadId });
      expect(noteRes.status).toBe(200);

      // 8. Bob sends another message — should re-surface the thread for Alice
      await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(bobJwt))
        .send({ body: 'PORTAL-205 is XL', intent: 'fyi', replyTo: msg1Res.body.message.id });

      // 9. Check triage for Alice — should show the group with unread
      const triageRes = await request(app)
        .get('/api/dm/triage')
        .set(...auth(aliceJwt));
      expect(triageRes.status).toBe(200);
      expect(triageRes.body.groups).toBeDefined();
      expect(triageRes.body.groups.withUnread).toBeGreaterThanOrEqual(1);

      // 10. Verify group appears in list
      const listRes = await request(app)
        .get('/api/groups')
        .set(...auth(aliceJwt));
      expect(listRes.status).toBe(200);
      expect(listRes.body.groups.some((g: any) => g.id === groupId)).toBe(true);
    });
  });

  describe('archived group', () => {
    it('rejects sends to archived group via REST', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'ArchiveTest', members: [] });
      const groupId = createRes.body.group.id;

      // Archive via direct store manipulation (no REST endpoint for archival in V1)
      const { updateMeta } = await import('../../src/store/group-store.js');
      await updateMeta(groupId, g => ({ ...g, status: 'archived' as const }));

      const res = await request(app)
        .post(`/api/groups/${groupId}/messages`)
        .set(...auth(aliceJwt))
        .send({ body: 'Too late', intent: 'fyi' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/archived/);
    });
  });

  describe('spec bridge', () => {
    it('POST /api/specs with sourceGroupId records provenance', async () => {
      const alice = email('alice');
      const aliceJwt = await mkUser(alice, 'Alice');
      const createRes = await request(app)
        .post('/api/groups')
        .set(...auth(aliceJwt))
        .send({ name: 'SpecBridge', members: [] });
      const groupId = createRes.body.group.id;

      // Create a spec linked to the group
      const specRes = await request(app)
        .post('/api/specs')
        .set(...auth(aliceJwt))
        .send({
          title: 'API Design Decision',
          description: 'REST for 12 endpoints, composite for aggregation',
          sourceGroupId: groupId,
        });

      expect(specRes.status).toBe(201);
      const specId = specRes.body.specId;

      // Check changelog for provenance
      const changelogRes = await request(app)
        .get(`/api/specs/${specId}/changelog`)
        .set(...auth(aliceJwt));

      expect(changelogRes.status).toBe(200);
      const events = changelogRes.body.events || changelogRes.body;
      const createEvent = (Array.isArray(events) ? events : []).find((e: any) => e.type === 'spec_created');
      expect(createEvent).toBeDefined();
      expect(createEvent.summary).toContain(groupId);
    });
  });
});
