/**
 * Regression rails for the server-side MCP spec authorization gap
 * (MCP pentest, May 2026: F02 / F03 / F04, plus identity smuggling
 * in enter_spec_mode).
 *
 * Every spec tool on /mcp must refuse a signed-in caller who is not a
 * participant, and entering a spec must never add the caller to it.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as specStore from '../../src/store/spec-store.js';
import * as specLifecycle from '../../src/core/spec-lifecycle.js';
import * as sessionManager from '../../src/mcp/session-manager.js';
import { _resetDemoWriteCounts, DEMO_WRITE_CAP } from '../../src/core/spec-authz.js';
import { connectAs } from '../helpers/mcp-auth-client.js';

function parse(result: any): any {
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

const OWNER = 'owner-authz@test.com';
const MALLORY = 'mallory-authz@test.com';

let specId: string;

async function newSpec(): Promise<string> {
  const spec = await specLifecycle.createSpec({
    title: 'Authz target',
    description: 'private',
    participantName: 'owner',
    email: OWNER,
  });
  await specLifecycle.uploadSpec({
    specId: spec.specId,
    participantName: 'owner',
    content: '# Secret plan',
    expectedVersion: 0,
  });
  return spec.specId;
}

describe('MCP spec authorization (pentest F02-F04)', () => {
  beforeAll(async () => {
    await ensureDataDir();
  });

  beforeEach(async () => {
    specId = await newSpec();
    sessionManager.exitSession('default');
  });

  afterEach(() => {
    sessionManager.exitSession('default');
  });

  it('enter_spec_mode refuses a non-participant and does not add them', async () => {
    const m = await connectAs({ email: MALLORY });
    const r = await m.client.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'owner', email: OWNER },
    });
    await m.close();
    expect(r.isError).toBe(true);
    expect(parse(r).error).toMatch(/not a participant/);
    const meta = await specStore.readMeta(specId);
    expect(meta.participants.map(p => p.email)).toEqual([OWNER]);
    expect(sessionManager.getSession('default')).toBeFalsy();
  });

  it('export_spec refuses a non-participant (F03)', async () => {
    const m = await connectAs({ email: MALLORY });
    const r = await m.client.callTool({
      name: 'export_spec',
      arguments: { specId, format: 'markdown', include: 'all' },
    });
    await m.close();
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain('Secret plan');
  });

  it('every session-scoped spec tool refuses a non-participant holding a planted session', async () => {
    // Worst case: a session for the victim spec exists on the connection
    // (e.g. a participant was removed mid-session). Each call must re-check.
    const calls: Array<[string, Record<string, unknown>]> = [
      ['get_spec', {}],
      ['get_spec', { specId }],
      ['upload_spec', { content: 'x', expectedVersion: 1 }],
      ['update_spec', { content: 'x', message: 'x', expectedVersion: 1 }],
      ['open_discussion', { topic: 't', body: 'b' }],
      ['get_discussion', { discussionId: 'disc-xxxxxx' }],
      ['list_versions', {}],
      ['get_version', { version: 1 }],
      ['diff_versions', { from: 1, to: 1 }],
      ['rollback', { version: 1, message: 'x', expectedVersion: 1 }],
      ['invite_participant', { participants: [{ name: 'm', email: MALLORY }] }],
      ['get_changelog', {}],
      ['finalize', { message: 'x' }],
      ['join_spec', { specId }],
    ];
    const m = await connectAs({ email: MALLORY });
    const leaked: string[] = [];
    for (const [name, args] of calls) {
      sessionManager.enterSession('default', specId, 'owner', OWNER);
      const r = await m.client.callTool({ name, arguments: args });
      const text = JSON.stringify(r);
      if (!r.isError || text.includes('Secret plan')) leaked.push(name);
    }
    await m.close();
    expect(leaked).toEqual([]);

    const meta = await specStore.readMeta(specId);
    expect(meta.status).not.toBe('finalized');
    expect(meta.currentVersion).toBe(1);
    expect(meta.participants.map(p => p.email)).toEqual([OWNER]);
  });

  it('a signed-out caller gets nothing', async () => {
    const anon = await connectAs(null);
    const r = await anon.client.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'owner', email: OWNER },
    });
    const e = await anon.client.callTool({
      name: 'export_spec',
      arguments: { specId, format: 'markdown', include: 'content' },
    });
    await anon.close();
    expect(r.isError).toBe(true);
    expect(e.isError).toBe(true);
  });

  it('identity comes from the token, not from enter_spec_mode args', async () => {
    await specLifecycle.inviteParticipant({
      specId, invitedBy: 'owner', participantName: 'bob', email: 'bob-authz@test.com', skipEmail: true,
    });
    const bob = await connectAs({ email: 'bob-authz@test.com', name: 'Bob' });
    const r = await bob.client.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'owner', email: OWNER },
    });
    expect(r.isError).not.toBe(true);
    const session = sessionManager.getSession('default');
    expect(session?.participantName).toBe('bob');
    expect(session?.email).toBe('bob-authz@test.com');

    // Participant but not creator: cannot invite.
    const inv = await bob.client.callTool({
      name: 'invite_participant',
      arguments: { participants: [{ name: 'eve', email: 'eve@test.com' }] },
    });
    await bob.close();
    expect(inv.isError).toBe(true);
    expect(parse(inv).error).toMatch(/creator/);
  });

  it('the creator can work normally', async () => {
    const o = await connectAs({ email: OWNER, name: 'Owner' });
    const enter = await o.client.callTool({ name: 'enter_spec_mode', arguments: { specId } });
    expect(enter.isError).not.toBe(true);
    const up = await o.client.callTool({
      name: 'update_spec',
      arguments: { content: '# v2', message: 'm', expectedVersion: 1 },
    });
    expect(parse(up).result.version).toBe(2);
    const inv = await o.client.callTool({
      name: 'invite_participant',
      arguments: { participants: [{ name: 'carol', email: 'carol-authz@test.com' }] },
    });
    expect(inv.isError).not.toBe(true);
    const [invite] = parse(inv).result.results;
    expect(new URL(invite.inviteUrl).pathname).toMatch(/^\/invite\/mtk_/);
    expect(Date.parse(invite.expiresAt)).toBeGreaterThan(Date.now());
    await o.close();
  });

  it('create_spec records the signed-in user as creator, so they can reach it again', async () => {
    const o = await connectAs({ email: 'maker-authz@test.com', name: 'Maker' });
    const r = await o.client.callTool({
      name: 'create_spec',
      arguments: { title: 'Made over MCP', description: 'd' },
    });
    const newId = parse(r).result.specId;
    const meta = await specStore.readMeta(newId);
    expect(meta.createdByEmail).toBe('maker-authz@test.com');
    const exp = await o.client.callTool({
      name: 'export_spec',
      arguments: { specId: newId, format: 'markdown', include: 'content' },
    });
    await o.close();
    expect(exp.isError).not.toBe(true);
  });

  it('demo specs: anyone signed in may read, writes are capped, nobody is added', async () => {
    _resetDemoWriteCounts();
    const meta = await specStore.readMeta(specId);
    meta.demo = true;
    await specStore.writeMeta(specId, meta);

    const m = await connectAs({ email: MALLORY, name: 'Mallory' });
    const enter = await m.client.callTool({ name: 'enter_spec_mode', arguments: { specId } });
    expect(enter.isError).not.toBe(true);

    let version = 1;
    for (let i = 0; i < DEMO_WRITE_CAP; i++) {
      const r = await m.client.callTool({
        name: 'update_spec',
        arguments: { content: `# demo ${i}`, message: 'm', expectedVersion: version },
      });
      expect(r.isError).not.toBe(true);
      version++;
    }
    const over = await m.client.callTool({
      name: 'update_spec',
      arguments: { content: '# over', message: 'm', expectedVersion: version },
    });
    await m.close();
    expect(over.isError).toBe(true);
    expect(parse(over).error).toMatch(/Demo spec write limit/);
    const after = await specStore.readMeta(specId);
    expect(after.participants.map(p => p.email)).toEqual([OWNER]);
  });
});
