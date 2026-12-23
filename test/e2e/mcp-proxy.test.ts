/**
 * MCP proxy end-to-end tests.
 *
 * Tests the full pipeline: MCP Client → stdio proxy → REST API → core logic.
 * This catches issues that InMemoryTransport tests miss:
 * - Missing tools in the proxy
 * - REST route registration/ordering
 * - Proxy ↔ REST payload serialization
 *
 * v1.0.3 rewrite: identity now flows through real OAuth bearer tokens
 * minted by `test/helpers/auth-fixture.ts`. Each spawned proxy has its own
 * HOME so its keystore points at a different identity. We spawn TWO proxies
 * (alice + bob) so DM tests can verify cross-identity behavior end to end.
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
  return text ? JSON.parse(text) : null;
}

const ts = Date.now();
const ALICE = `alice-proxy-${ts}@test.com`;
const BOB = `bob-proxy-${ts}@test.com`;

describe('MCP proxy e2e', () => {
  let aliceClient: Client;
  let bobClient: Client;
  let httpServer: Server;
  let specId: string;

  beforeAll(async () => {
    await ensureDataDir();

    // Start real Express server on a random port. createApp() loads dotenv
    // which would normally pick GOOGLE_CLIENT_ID from .env — test/setup.ts
    // overrides that with a test value so the auth path engages.
    const app = createApp();
    httpServer = app.listen(0);
    const port = (httpServer.address() as AddressInfo).port;
    const serverUrl = `http://localhost:${port}`;

    // Mint two real OAuth credentials. Each lives under its own HOME so the
    // spawned proxies have isolated keystores. Spec data is shared via
    // RIFF_DATA_DIR (set in test/setup.ts).
    const aliceHome = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-alice-'));
    const bobHome = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-bob-'));
    await mintProxyCredentials({ serverUrl, email: ALICE, homeDir: aliceHome });
    await mintProxyCredentials({ serverUrl, email: BOB, homeDir: bobHome });

    // Create a spec for spec-mode tests, owned by Alice (so requireSpecAccess
    // lets her in via her email participant entry).
    const spec = await specLifecycle.createSpec({
      title: 'Proxy E2E Test',
      description: 'Testing the full proxy pipeline',
      participantName: 'alice',
      email: ALICE,
    });
    specId = spec.specId;

    // Spawn two mcp-proxy children, each with its own HOME.
    const aliceTransport = new StdioClientTransport({
      command: 'node',
      args: [PROXY_BIN, serverUrl],
      env: { ...process.env, HOME: aliceHome },
    });
    aliceClient = new Client({ name: 'proxy-test-alice', version: '1.0' });
    await aliceClient.connect(aliceTransport);

    const bobTransport = new StdioClientTransport({
      command: 'node',
      args: [PROXY_BIN, serverUrl],
      env: { ...process.env, HOME: bobHome },
    });
    bobClient = new Client({ name: 'proxy-test-bob', version: '1.0' });
    await bobClient.connect(bobTransport);
  }, 15000);

  afterAll(async () => {
    await aliceClient?.close();
    await bobClient?.close();
    httpServer?.close();
  });

  // === Tool Discovery ===

  it('proxy exposes all 41 tools (21 spec + 7 DM + 7 group + 3 contacts + 2 media + 1 prefs)', async () => {
    const { tools } = await aliceClient.listTools();
    expect(tools.length).toBe(41);

    const names = tools.map(t => t.name);
    expect(names).toContain('enter_spec_mode');
    expect(names).toContain('create_spec');
    expect(names).toContain('list_specs');
    expect(names).toContain('get_spec');
    expect(names).toContain('update_spec');
    expect(names).toContain('export_spec');
    expect(names).toContain('dm_send');
    expect(names).toContain('dm_inbox');
    expect(names).toContain('dm_read');
    expect(names).toContain('dm_reply');
    expect(names).toContain('dm_delete');
    expect(names).toContain('dm_lookup');
    expect(names).toContain('dm_triage');
    expect(names).toContain('group_create');
    expect(names).toContain('group_send');
    expect(names).toContain('group_inbox');
    expect(names).toContain('group_read');
    expect(names).toContain('group_members');
    expect(names).toContain('group_noted');
    expect(names).toContain('group_list');
    expect(names).toContain('media_get');
    expect(names).toContain('media_upload');
  });

  // === Spec Tools Through Proxy ===

  it('list_specs returns specs through proxy', async () => {
    const result = await aliceClient.callTool({ name: 'list_specs', arguments: {} });
    const data = parseToolResult(result);
    expect(data.specs).toBeDefined();
    expect(Array.isArray(data.specs)).toBe(true);
  });

  it('enter_spec_mode → get_spec → exit_spec_mode lifecycle', async () => {
    const enterResult = await aliceClient.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'alice' },
    });
    const enterData = parseToolResult(enterResult);
    expect(enterData.banner).toContain('SPEC MODE');

    const getResult = await aliceClient.callTool({ name: 'get_spec', arguments: {} });
    const getData = parseToolResult(getResult);
    expect(getData.meta.title).toBe('Proxy E2E Test');

    const exitResult = await aliceClient.callTool({ name: 'exit_spec_mode', arguments: {} });
    const exitData = parseToolResult(exitResult);
    expect(exitData.message).toContain('Exited spec mode');
  });

  it('get_spec fails without spec mode', async () => {
    const result = await aliceClient.callTool({ name: 'get_spec', arguments: {} });
    const data = parseToolResult(result);
    expect(data.error).toContain('Not in spec mode');
  });

  // === DM Tools Through Proxy ===

  let messageId: string;

  it('dm_send creates a message through proxy → REST → core', async () => {
    const result = await aliceClient.callTool({
      name: 'dm_send',
      arguments: { to: BOB, body: 'Hello through proxy', intent: 'fyi' },
    });
    const data = parseToolResult(result);
    expect(data.message).toBeDefined();
    expect(data.message.from).toBe(ALICE);
    expect(data.message.to).toBe(BOB);
    expect(data.message.body).toBe('Hello through proxy');
    messageId = data.message.id;
  });

  it('dm_inbox returns the message through proxy', async () => {
    const result = await bobClient.callTool({ name: 'dm_inbox', arguments: {} });
    const data = parseToolResult(result);
    expect(data.messages.length).toBeGreaterThanOrEqual(1);
    expect(data.totalUnread).toBeGreaterThanOrEqual(1);
    const msg = data.messages.find((m: any) => m.id === messageId);
    expect(msg).toBeTruthy();
    expect(msg.body).toBe('Hello through proxy');
  });

  it('dm_read marks as read and returns thread', async () => {
    const result = await bobClient.callTool({
      name: 'dm_read',
      arguments: { messageId },
    });
    const data = parseToolResult(result);
    expect(data.message.readAt).toBeTruthy();
    expect(data.thread.length).toBeGreaterThanOrEqual(1);
  });

  it('dm_reply sends reply back through proxy', async () => {
    const result = await bobClient.callTool({
      name: 'dm_reply',
      arguments: { messageId, body: 'Reply through proxy' },
    });
    const data = parseToolResult(result);
    expect(data.message.to).toBe(ALICE);
    expect(data.message.threadId).toBeTruthy();
    expect(data.message.body).toBe('Reply through proxy');
  });

  it('dm_lookup finds users registered by dm_send', async () => {
    const result = await aliceClient.callTool({
      name: 'dm_lookup',
      arguments: { query: `alice-proxy-${ts}`, limit: 5 },
    });
    const data = parseToolResult(result);
    expect(data.results).toBeDefined();
    expect(Array.isArray(data.results)).toBe(true);
  });

  it('dm_delete removes message from inbox', async () => {
    const result = await bobClient.callTool({
      name: 'dm_delete',
      arguments: { messageId },
    });
    const data = parseToolResult(result);
    expect(data.deleted).toBe(true);

    const inboxResult = await bobClient.callTool({ name: 'dm_inbox', arguments: {} });
    const inboxData = parseToolResult(inboxResult);
    const deleted = inboxData.messages.find((m: any) => m.id === messageId);
    expect(deleted).toBeUndefined();
  });

  it('dm_send rejects self-riff through proxy', async () => {
    const result = await aliceClient.callTool({
      name: 'dm_send',
      arguments: { to: ALICE, body: 'self' },
    });
    const data = parseToolResult(result);
    expect(data.error).toContain('yourself');
  });

  // === Group Tools Through Proxy ===

  let proxyGroupId: string;
  let proxyGroupMsgId: string;

  it('group_create creates a group through proxy → REST → core', async () => {
    const result = await aliceClient.callTool({
      name: 'group_create',
      arguments: { name: 'Proxy Group Test', members: [BOB] },
    });
    const data = parseToolResult(result);
    expect(data.group).toBeDefined();
    expect(data.group.id).toMatch(/^grp-/);
    expect(data.group.name).toBe('Proxy Group Test');
    expect(data.group.members.length).toBe(2);
    proxyGroupId = data.group.id;
  });

  it('group_send sends a message through proxy', async () => {
    const result = await aliceClient.callTool({
      name: 'group_send',
      arguments: { groupId: proxyGroupId, body: 'Hello from proxy', intent: 'request', mentions: [BOB] },
    });
    const data = parseToolResult(result);
    expect(data.message).toBeDefined();
    expect(data.message.id).toMatch(/^gm-/);
    expect(data.message.body).toBe('Hello from proxy');
    proxyGroupMsgId = data.message.id;
  });

  it('group_inbox returns messages through proxy', async () => {
    const result = await bobClient.callTool({
      name: 'group_inbox',
      arguments: { groupId: proxyGroupId, unreadOnly: false },
    });
    const data = parseToolResult(result);
    expect(data.messages.length).toBeGreaterThanOrEqual(1);
    expect(data.groupName).toBe('Proxy Group Test');
    expect(data.mentionsForYou).toBeGreaterThanOrEqual(1);
  });

  it('group_members lists members through proxy', async () => {
    const result = await aliceClient.callTool({
      name: 'group_members',
      arguments: { groupId: proxyGroupId, action: 'list' },
    });
    const data = parseToolResult(result);
    expect(data.members).toHaveLength(2);
  });

  it('group_noted marks thread through proxy', async () => {
    const result = await bobClient.callTool({
      name: 'group_noted',
      arguments: { groupId: proxyGroupId, threadId: proxyGroupMsgId },
    });
    const data = parseToolResult(result);
    expect(data.noted).toBe(true);
  });

  // === Cross-cutting: Spec + DM in same session ===

  it('DM tools work while in spec mode', async () => {
    await aliceClient.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'alice' },
    });

    const result = await aliceClient.callTool({
      name: 'dm_send',
      arguments: { to: BOB, body: 'Sent while in spec mode' },
    });
    const data = parseToolResult(result);
    expect(data.message.body).toBe('Sent while in spec mode');

    await aliceClient.callTool({ name: 'exit_spec_mode', arguments: {} });
  });
});
