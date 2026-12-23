/**
 * MCP DM tool integration tests.
 *
 * Identity is set per-call by seeding sessionManager directly with the
 * sessionId the InMemoryTransport hands to the server (`'default'`).
 * The senderEmail/participantEmail input parameters were removed in
 * v1.0.3 (PST-2026-018) so this is now the only way to drive caller
 * identity in tests without a real OAuth bearer token.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp-server.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as sessionManager from '../../src/mcp/session-manager.js';

function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

const ts = Date.now();
const ALICE = `alice-mcp-${ts}@test.com`;
const BOB = `bob-mcp-${ts}@test.com`;

// Seed the 'default' MCP session with the given email so resolveCallerEmail
// returns it. The specId / participantName are placeholders — DM tools don't
// require spec mode, only an identity.
function setIdentity(email: string) {
  sessionManager.enterSession('default', 'placeholder-spec', email.split('@')[0], email);
}

describe('MCP DM tools', () => {
  let client: Client;
  let messageId: string;

  beforeAll(async () => {
    await ensureDataDir();

    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  it('dm_send creates a message', async () => {
    setIdentity(ALICE);
    const result = await client.callTool({
      name: 'dm_send',
      arguments: { to: BOB, body: 'Hello from MCP', intent: 'fyi' },
    });
    const data = parseToolResult(result);
    expect(data.result.message.id).toBeTruthy();
    expect(data.result.message.from).toBe(ALICE);
    expect(data.result.message.to).toBe(BOB);
    messageId = data.result.message.id;
  });

  it('dm_inbox returns the message', async () => {
    setIdentity(BOB);
    const result = await client.callTool({ name: 'dm_inbox', arguments: {} });
    const data = parseToolResult(result);
    expect(data.result.messages.length).toBeGreaterThanOrEqual(1);
    expect(data.result.totalUnread).toBeGreaterThanOrEqual(1);
  });

  it('dm_read marks as read and returns thread', async () => {
    setIdentity(BOB);
    const result = await client.callTool({
      name: 'dm_read',
      arguments: { messageId },
    });
    const data = parseToolResult(result);
    expect(data.result.message.readAt).toBeTruthy();
    expect(data.result.thread.length).toBeGreaterThanOrEqual(1);
  });

  it('dm_reply sends reply to correct recipient', async () => {
    setIdentity(BOB);
    const result = await client.callTool({
      name: 'dm_reply',
      arguments: { messageId, body: 'Reply from Bob' },
    });
    const data = parseToolResult(result);
    expect(data.result.message.to).toBe(ALICE);
    expect(data.result.message.threadId).toBeTruthy();
  });

  it('dm_delete removes from inbox', async () => {
    setIdentity(BOB);
    const result = await client.callTool({
      name: 'dm_delete',
      arguments: { messageId },
    });
    const data = parseToolResult(result);
    expect(data.result.deleted).toBe(true);
  });

  it('dm_lookup finds users after dm_send upserted them', async () => {
    setIdentity(ALICE);
    const result = await client.callTool({
      name: 'dm_lookup',
      arguments: { query: `alice-mcp-${ts}`, limit: 5 },
    });
    const data = parseToolResult(result);
    expect(data.results.length).toBeGreaterThanOrEqual(1);
    expect(data.results[0].email).toBe(ALICE);
  });

  it('dm_send without identity returns error', async () => {
    sessionManager.exitSession('default');
    const result = await client.callTool({
      name: 'dm_send',
      arguments: { to: BOB, body: 'No sender' },
    });
    const data = parseToolResult(result);
    expect(data.error).toContain('identity');
  });

  it('dm_send self-riff returns error', async () => {
    setIdentity(ALICE);
    const result = await client.callTool({
      name: 'dm_send',
      arguments: { to: ALICE, body: 'Self' },
    });
    const data = parseToolResult(result);
    expect(data.error).toContain('yourself');
  });

  it('dm_inbox returns totalUnread correctly after reading', async () => {
    setIdentity(ALICE);
    const sendResult = await client.callTool({
      name: 'dm_send',
      arguments: { to: BOB, body: 'Unread test' },
    });
    const newMsgId = parseToolResult(sendResult).result.message.id;

    setIdentity(BOB);
    const beforeRead = await client.callTool({
      name: 'dm_inbox',
      arguments: { unreadOnly: true },
    });
    const beforeData = parseToolResult(beforeRead);
    const unreadBefore = beforeData.result.totalUnread;

    await client.callTool({
      name: 'dm_read',
      arguments: { messageId: newMsgId },
    });

    const afterRead = await client.callTool({
      name: 'dm_inbox',
      arguments: {},
    });
    const afterData = parseToolResult(afterRead);
    expect(afterData.result.totalUnread).toBe(unreadBefore - 1);
  });
});
