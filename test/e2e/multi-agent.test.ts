/**
 * Cross-agent MCP end-to-end tests.
 *
 * Spawns three separate MCP proxy instances — representing Claude, Gemini, and
 * Codex users — each with its own identity, all connecting to the same server.
 * Proves that agents using any MCP-compatible client can collaborate via DMs,
 * specs, and group messaging.
 *
 * Architecture:
 *   Client 1 (Claude/Alice)  ──┐
 *   Client 2 (Gemini/Bob)    ──┼── Express Server (port 0)
 *   Client 3 (Codex/Carol)   ──┘
 *
 * Each client connects through its own mcp-proxy child process via stdio,
 * exactly as real Claude Code / Gemini CLI / Codex CLI would.
 *
 * v1.0.3 rewrite: identity flows through real OAuth bearer tokens minted
 * by `test/helpers/auth-fixture.ts`. Each spawned proxy has its own HOME
 * so its keystore points at a different identity. Spec participants are
 * pre-invited in beforeAll because requireSpecAccess blocks self-join.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../../src/index.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as specLifecycle from '../../src/core/spec-lifecycle.js';
import { mintProxyCredentials } from '../helpers/auth-fixture.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';

// The published getriff client (devDependency, pinned): e2e tests exercise the
// server against what users actually run.
const PROXY_BIN = createRequire(import.meta.url).resolve('getriff/dist/mcp-proxy.js');


function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

const ts = Date.now();
const ALICE_EMAIL = `alice-multi-${ts}@test.com`;
const BOB_EMAIL = `bob-multi-${ts}@test.com`;
const CAROL_EMAIL = `carol-multi-${ts}@test.com`;

describe('Multi-agent MCP e2e', () => {
  let httpServer: Server;
  let alice: Client; // Represents Claude Code user
  let bob: Client;   // Represents Gemini CLI user
  let carol: Client; // Represents Codex CLI user
  let specId: string;

  beforeAll(async () => {
    await ensureDataDir();

    // Start real Express server on a random port.
    const app = createApp();
    httpServer = app.listen(0);
    const port = (httpServer.address() as AddressInfo).port;
    const url = `http://localhost:${port}`;

    // One isolated HOME per agent so each spawned proxy has its own keystore.
    const aliceHome = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-alice-'));
    const bobHome = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-bob-'));
    const carolHome = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-carol-'));

    // displayName matches the participantName the test passes to enter_spec_mode
    // so the auth-derived req.user.name lines up with the spec's participant entry.
    await mintProxyCredentials({ serverUrl: url, email: ALICE_EMAIL, displayName: 'alice', homeDir: aliceHome });
    await mintProxyCredentials({ serverUrl: url, email: BOB_EMAIL,   displayName: 'bob',   homeDir: bobHome   });
    await mintProxyCredentials({ serverUrl: url, email: CAROL_EMAIL, displayName: 'carol', homeDir: carolHome });

    // Create the collaboration spec with alice as creator. Pre-invite bob
    // and carol via the in-process API — requireSpecAccess blocks anyone
    // who isn't already a participant, so they can't self-join through
    // enter_spec_mode otherwise.
    const spec = await specLifecycle.createSpec({
      title: 'Multi-Agent Collab Test',
      description: 'Testing cross-agent collaboration',
      participantName: 'alice',
      email: ALICE_EMAIL,
    });
    specId = spec.specId;

    await specLifecycle.inviteParticipant({
      specId,
      invitedBy: 'alice',
      participantName: 'bob',
      email: BOB_EMAIL,
      skipEmail: true,
    });
    await specLifecycle.inviteParticipant({
      specId,
      invitedBy: 'alice',
      participantName: 'carol',
      email: CAROL_EMAIL,
      skipEmail: true,
    });

    // Spawn 3 independent proxy instances, each with its own HOME and --agent.
    const agentDefs = [
      { name: 'claude-agent', agentFlag: 'claude-code', home: aliceHome },
      { name: 'gemini-agent', agentFlag: 'gemini-cli',  home: bobHome },
      { name: 'codex-agent',  agentFlag: 'codex-cli',   home: carolHome },
    ];
    const clients: Client[] = [];

    for (const def of agentDefs) {
      const transport = new StdioClientTransport({
        command: 'node',
        args: [PROXY_BIN, url, '--agent', def.agentFlag],
        env: { ...process.env, HOME: def.home },
      });
      const c = new Client({ name: def.name, version: '1.0' });
      await c.connect(transport);
      clients.push(c);
    }

    [alice, bob, carol] = clients;
  }, 30000);

  afterAll(async () => {
    await Promise.all([
      alice?.close(),
      bob?.close(),
      carol?.close(),
    ]);
    httpServer?.close();
  });

  // === Tool Listing Parity ===

  it('all three clients expose identical tool lists', async () => {
    const [aliceTools, bobTools, carolTools] = await Promise.all([
      alice.listTools(),
      bob.listTools(),
      carol.listTools(),
    ]);

    const aliceNames = aliceTools.tools.map(t => t.name).sort();
    const bobNames = bobTools.tools.map(t => t.name).sort();
    const carolNames = carolTools.tools.map(t => t.name).sort();

    expect(aliceNames).toEqual(bobNames);
    expect(bobNames).toEqual(carolNames);
    expect(aliceNames.length).toBeGreaterThanOrEqual(33);
  });

  // === Cross-Agent DMs ===

  let aliceToBobMsgId: string;

  it('Alice (Claude) sends DM to Bob (Gemini)', async () => {
    const result = await alice.callTool({
      name: 'dm_send',
      arguments: {
        to: BOB_EMAIL,
        body: 'Hey Bob, reviewing the API spec — thoughts on REST vs GraphQL?',
        intent: 'request',
      },
    });
    const data = parseToolResult(result);
    expect(data.message).toBeDefined();
    expect(data.message.from).toBe(ALICE_EMAIL);
    expect(data.message.to).toBe(BOB_EMAIL);
    expect(data.message.sentVia).toBe('claude-code');
    aliceToBobMsgId = data.message.id;
  });

  it('Bob (Gemini) sees Alice\'s message in inbox with sentVia', async () => {
    const result = await bob.callTool({ name: 'dm_inbox', arguments: {} });
    const data = parseToolResult(result);
    const msg = data.messages.find((m: any) => m.id === aliceToBobMsgId);
    expect(msg).toBeTruthy();
    expect(msg.from).toBe(ALICE_EMAIL);
    expect(msg.body).toContain('REST vs GraphQL');
    expect(msg.sentVia).toBe('claude-code');
  });

  it('Bob (Gemini) replies to Alice (Claude)', async () => {
    const result = await bob.callTool({
      name: 'dm_reply',
      arguments: {
        messageId: aliceToBobMsgId,
        body: 'REST is simpler for this use case. Let me open a discussion on the spec.',
      },
    });
    const data = parseToolResult(result);
    expect(data.message.to).toBe(ALICE_EMAIL);
    expect(data.message.threadId).toBeTruthy();
    expect(data.message.sentVia).toBe('gemini-cli');
  });

  it('Alice (Claude) sees Bob\'s reply in inbox', async () => {
    const result = await alice.callTool({ name: 'dm_inbox', arguments: {} });
    const data = parseToolResult(result);
    expect(data.messages.length).toBeGreaterThanOrEqual(1);
    const reply = data.messages.find((m: any) => m.from === BOB_EMAIL);
    expect(reply).toBeTruthy();
    expect(reply.body).toContain('REST is simpler');
  });

  // === Cross-Agent Spec Collaboration ===

  it('Alice (Claude) enters spec mode and uploads content', async () => {
    const enterResult = await alice.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'alice' },
    });
    expect(parseToolResult(enterResult).banner).toContain('SPEC MODE');

    const uploadResult = await alice.callTool({
      name: 'upload_spec',
      arguments: {
        content: '# API Design\n\n## Approach\nREST-based API with resource URLs.\n\n## Endpoints\n- GET /specs\n- POST /specs',
        expectedVersion: 0,
      },
    });
    const uploadData = parseToolResult(uploadResult);
    expect(uploadData.version).toBe(1);

    await alice.callTool({ name: 'exit_spec_mode', arguments: {} });
  });

  it('Bob (Gemini) enters spec mode', async () => {
    const result = await bob.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'bob' },
    });
    const data = parseToolResult(result);
    expect(data.banner).toContain('SPEC MODE');
    expect(data.meta.title).toBe('Multi-Agent Collab Test');
  });

  it('Carol (Codex) enters spec mode', async () => {
    const result = await carol.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'carol' },
    });
    const data = parseToolResult(result);
    expect(data.banner).toContain('SPEC MODE');
    const names = data.meta.participants.map((p: any) => p.name);
    expect(names).toContain('alice');
    expect(names).toContain('bob');
    expect(names).toContain('carol');
  });

  let discussionId: string;

  it('Bob (Gemini) opens a discussion', async () => {
    const result = await bob.callTool({
      name: 'open_discussion',
      arguments: {
        topic: 'Should we add pagination?',
        body: 'The GET /specs endpoint should support cursor-based pagination for large datasets.',
      },
    });
    const data = parseToolResult(result);
    expect(data.discussion).toBeDefined();
    expect(data.discussion.id).toMatch(/^disc-/);
    expect(data.discussion.replies[0].sentVia).toBe('gemini-cli');
    discussionId = data.discussion.id;
  });

  it('Carol (Codex) replies to the discussion', async () => {
    const result = await carol.callTool({
      name: 'reply',
      arguments: {
        discussionId,
        body: 'Agree. Cursor-based is better than offset for real-time data. I can draft the schema.',
      },
    });
    const data = parseToolResult(result);
    expect(data.reply).toBeDefined();
    expect(data.reply.participantName).toBe('carol');
    expect(data.reply.sentVia).toBe('codex-cli');
  });

  it('Alice (Claude) reads the full discussion and resolves it', async () => {
    await alice.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'alice' },
    });

    const getResult = await alice.callTool({
      name: 'get_discussion',
      arguments: { discussionId },
    });
    const discussion = parseToolResult(getResult);
    expect(discussion.topic).toBe('Should we add pagination?');
    expect(discussion.replies.length).toBeGreaterThanOrEqual(1);

    const resolveResult = await alice.callTool({
      name: 'resolve_discussion',
      arguments: {
        discussionId,
        resolution: 'Accepted: cursor-based pagination on all list endpoints.',
      },
    });
    const resolved = parseToolResult(resolveResult);
    expect(resolved.discussion.status).toBe('resolved');
  });

  it('all three agents can read the changelog', async () => {
    const [aliceLog, bobLog, carolLog] = await Promise.all([
      alice.callTool({ name: 'get_changelog', arguments: {} }),
      bob.callTool({ name: 'get_changelog', arguments: {} }),
      carol.callTool({ name: 'get_changelog', arguments: {} }),
    ]);

    const aliceEvents = parseToolResult(aliceLog).events;
    const bobEvents = parseToolResult(bobLog).events;
    const carolEvents = parseToolResult(carolLog).events;

    expect(aliceEvents.length).toBe(bobEvents.length);
    expect(bobEvents.length).toBe(carolEvents.length);
    expect(aliceEvents.length).toBeGreaterThanOrEqual(3);
  });

  // === Version Conflict Across Agents ===

  it('version conflict: Bob updates, Carol gets conflict on stale version', async () => {
    await bob.callTool({ name: 'enter_spec_mode', arguments: { specId, participantName: 'bob' } });
    await carol.callTool({ name: 'enter_spec_mode', arguments: { specId, participantName: 'carol' } });

    const getResult = await bob.callTool({ name: 'get_spec', arguments: {} });
    const specData = parseToolResult(getResult);
    const versionBeforeUpdate = specData.meta.currentVersion;

    const bobUpdate = await bob.callTool({
      name: 'update_spec',
      arguments: {
        content: '# API Design\n\n## Approach\nREST-based API with cursor pagination.\n\n## Endpoints\n- GET /specs?cursor=xxx\n- POST /specs',
        message: 'Added cursor pagination parameter',
        expectedVersion: versionBeforeUpdate,
      },
    });
    const bobData = parseToolResult(bobUpdate);
    expect(bobData.version).toBeGreaterThan(versionBeforeUpdate);

    const carolUpdate = await carol.callTool({
      name: 'update_spec',
      arguments: {
        content: '# API Design\n\n## Different change\nSomething else entirely.',
        message: 'Carol\'s conflicting change',
        expectedVersion: versionBeforeUpdate,
      },
    });
    const carolData = parseToolResult(carolUpdate);
    expect(carolData.error).toBeDefined();
  });

  // === Cross-Agent Group Messaging ===

  let groupId: string;

  it('Alice (Claude) creates a group with Bob and Carol', async () => {
    await Promise.all([
      alice.callTool({ name: 'exit_spec_mode', arguments: {} }),
      bob.callTool({ name: 'exit_spec_mode', arguments: {} }),
      carol.callTool({ name: 'exit_spec_mode', arguments: {} }),
    ]);

    const result = await alice.callTool({
      name: 'group_create',
      arguments: {
        name: 'API Design Team',
        members: [BOB_EMAIL, CAROL_EMAIL],
      },
    });
    const data = parseToolResult(result);
    expect(data.group).toBeDefined();
    expect(data.group.members.length).toBe(3);
    groupId = data.group.id;
  });

  it('Bob (Gemini) sends a message to the group', async () => {
    const result = await bob.callTool({
      name: 'group_send',
      arguments: {
        groupId,
        body: 'I pushed the pagination changes. @carol can you review?',
        intent: 'request',
        mentions: [CAROL_EMAIL],
      },
    });
    const data = parseToolResult(result);
    expect(data.message).toBeDefined();
    expect(data.message.body).toContain('pagination');
    expect(data.message.sentVia).toBe('gemini-cli');
  });

  it('Carol (Codex) sees Bob\'s group message', async () => {
    const result = await carol.callTool({
      name: 'group_inbox',
      arguments: { groupId, unreadOnly: false },
    });
    const data = parseToolResult(result);
    expect(data.messages.length).toBeGreaterThanOrEqual(1);
    expect(data.groupName).toBe('API Design Team');
    expect(data.mentionsForYou).toBeGreaterThanOrEqual(1);
    const bobMsg = data.messages.find((m: any) => m.from === BOB_EMAIL);
    expect(bobMsg).toBeTruthy();
    expect(bobMsg.body).toContain('pagination');
    expect(bobMsg.sentVia).toBe('gemini-cli');
  });

  it('Alice (Claude) also sees Bob\'s group message', async () => {
    const result = await alice.callTool({
      name: 'group_inbox',
      arguments: { groupId, unreadOnly: false },
    });
    const data = parseToolResult(result);
    expect(data.messages.length).toBeGreaterThanOrEqual(1);
    const bobMsg = data.messages.find((m: any) => m.from === BOB_EMAIL);
    expect(bobMsg).toBeTruthy();
  });

  it('Carol (Codex) marks the group thread as noted', async () => {
    const inbox = await carol.callTool({
      name: 'group_inbox',
      arguments: { groupId, unreadOnly: false },
    });
    const inboxData = parseToolResult(inbox);
    const msgId = inboxData.messages[0].id;

    const result = await carol.callTool({
      name: 'group_noted',
      arguments: { groupId, threadId: msgId },
    });
    const data = parseToolResult(result);
    expect(data.noted).toBe(true);
  });
});
