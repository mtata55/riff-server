/**
 * MCP tool integration tests.
 *
 * Uses InMemoryTransport to connect a real MCP Client to the real MCP Server
 * with all registered tools. Tests the full tool call flow without HTTP.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp-server.js';
import { ensureDataDir } from '../../src/store/spec-store.js';
import * as specLifecycle from '../../src/core/spec-lifecycle.js';
import { connectAs } from '../helpers/mcp-auth-client.js';

function parseToolResult(result: any): any {
  const text = result.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

describe('MCP tools', () => {
  let client: Client;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    await ensureDataDir();
  });

  beforeEach(async () => {
    // Fresh client+server pair for each test group
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    client = new Client({ name: 'test-client', version: '1.0' });

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    cleanup = async () => {
      await client.close();
      await server.close();
    };
  });

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  // --- list_specs (no session required) ---

  it('list_specs works without entering spec mode', async () => {
    const result = await client.callTool({ name: 'list_specs', arguments: {} });
    const data = parseToolResult(result);
    expect(data.specs).toBeDefined();
    expect(Array.isArray(data.specs)).toBe(true);
  });

  // --- export_spec (no session required) ---

  it('export_spec works without entering spec mode, for a participant', async () => {
    // Create a spec via the core API so we have something to export
    const spec = await specLifecycle.createSpec({
      title: 'Export Test',
      description: 'For export',
      participantName: 'alice',
      email: 'alice-export@test.com',
    });
    await specLifecycle.uploadSpec({
      specId: spec.specId,
      participantName: 'alice',
      content: '# Export Me\n\nThis is content.',
      expectedVersion: 0,
    });

    const alice = await connectAs({ email: 'alice-export@test.com' });
    const result = await alice.client.callTool({
      name: 'export_spec',
      arguments: { specId: spec.specId, format: 'markdown', include: 'content' },
    });
    await alice.close();
    const data = parseToolResult(result);
    expect(data.content).toContain('# Export Me');
  });

  // --- Session gating ---

  it('get_spec fails without entering spec mode', async () => {
    const result = await client.callTool({ name: 'get_spec', arguments: {} });
    const data = parseToolResult(result);
    expect(data.error).toContain('Not in spec mode');
  });

  it('update_spec fails without entering spec mode', async () => {
    const result = await client.callTool({
      name: 'update_spec',
      arguments: { content: 'test', message: 'test', expectedVersion: 0 },
    });
    const data = parseToolResult(result);
    expect(data.error).toContain('Not in spec mode');
  });

  it('open_discussion fails without entering spec mode', async () => {
    const result = await client.callTool({
      name: 'open_discussion',
      arguments: { topic: 'test', body: 'test' },
    });
    const data = parseToolResult(result);
    expect(data.error).toContain('Not in spec mode');
  });
});

// --- Full lifecycle through MCP tools ---

describe('MCP tools: spec lifecycle', () => {
  let client: Client;
  let specId: string;
  let discId: string;

  beforeAll(async () => {
    await ensureDataDir();

    // Create a spec first so enter_spec_mode has something to enter
    const spec = await specLifecycle.createSpec({
      title: 'MCP Lifecycle Test',
      description: 'Testing the full MCP tool flow',
      participantName: 'alice',
      email: 'alice@test.com',
    });
    specId = spec.specId;

    ({ client } = await connectAs({ email: 'alice@test.com', name: 'alice' }));
  });

  it('enter_spec_mode returns banner and spec state', async () => {
    const result = await client.callTool({
      name: 'enter_spec_mode',
      arguments: { specId, participantName: 'alice', email: 'alice@test.com' },
    });
    const data = parseToolResult(result);
    expect(data.banner).toContain('SPEC MODE');
    expect(data.banner).toContain(specId);
    expect(data.meta.title).toBe('MCP Lifecycle Test');
    expect(data.instructions).toBeTruthy();
  });

  it('get_spec returns spec content after entering spec mode', async () => {
    const result = await client.callTool({ name: 'get_spec', arguments: {} });
    const data = parseToolResult(result);
    expect(data.result.meta.title).toBe('MCP Lifecycle Test');
  });

  it('upload_spec uploads content and increments version', async () => {
    const result = await client.callTool({
      name: 'upload_spec',
      arguments: { content: '# MCP Test\n\nUploaded via MCP tool.', expectedVersion: 0 },
    });
    const data = parseToolResult(result);
    expect(data.result.version).toBe(1);
  });

  it('update_spec updates content with version check', async () => {
    const result = await client.callTool({
      name: 'update_spec',
      arguments: {
        content: '# MCP Test\n\nUpdated via MCP tool.',
        message: 'MCP update',
        expectedVersion: 1,
      },
    });
    const data = parseToolResult(result);
    expect(data.result.version).toBe(2);
  });

  it('update_spec returns conflict on version mismatch', async () => {
    const result = await client.callTool({
      name: 'update_spec',
      arguments: {
        content: '# stale',
        message: 'should conflict',
        expectedVersion: 1, // stale — current is 2
      },
    });
    const data = parseToolResult(result);
    expect(data.conflict).toBe(true);
    expect(data.currentVersion).toBe(2);
  });

  it('open_discussion creates a discussion', async () => {
    const result = await client.callTool({
      name: 'open_discussion',
      arguments: { topic: 'MCP Discussion', body: 'Opened via MCP.' },
    });
    const data = parseToolResult(result);
    discId = data.result.discussion.id;
    expect(discId).toBeTruthy();
    expect(data.result.discussion.topic).toBe('MCP Discussion');
  });

  it('get_discussion returns the discussion thread', async () => {
    const result = await client.callTool({
      name: 'get_discussion',
      arguments: { discussionId: discId },
    });
    const data = parseToolResult(result);
    // getDiscussion returns the Discussion directly (not wrapped in { discussion })
    expect(data.result.topic).toBe('MCP Discussion');
    expect(data.result.replies).toHaveLength(1);
  });

  it('reply adds a reply to the discussion', async () => {
    const result = await client.callTool({
      name: 'reply',
      arguments: { discussionId: discId, body: 'Reply via MCP.' },
    });
    const data = parseToolResult(result);
    expect(data.result.reply.body).toBe('Reply via MCP.');
  });

  it('resolve_discussion resolves the discussion', async () => {
    const result = await client.callTool({
      name: 'resolve_discussion',
      arguments: { discussionId: discId, resolution: 'Resolved via MCP.' },
    });
    const data = parseToolResult(result);
    expect(data.result.discussion.status).toBe('resolved');
  });

  it('list_versions shows version history', async () => {
    const result = await client.callTool({
      name: 'list_versions',
      arguments: {},
    });
    const data = parseToolResult(result);
    expect(data.result.versions.length).toBeGreaterThanOrEqual(2);
  });

  it('get_version returns content at a specific version', async () => {
    const result = await client.callTool({
      name: 'get_version',
      arguments: { version: 1 },
    });
    const data = parseToolResult(result);
    expect(data.result.content).toContain('Uploaded via MCP tool');
  });

  it('diff_versions shows changes between versions', async () => {
    const result = await client.callTool({
      name: 'diff_versions',
      arguments: { from: 1, to: 2 },
    });
    const data = parseToolResult(result);
    expect(data.result.diff).toBeTruthy();
  });

  it('get_changelog returns activity log', async () => {
    const result = await client.callTool({
      name: 'get_changelog',
      arguments: {},
    });
    const data = parseToolResult(result);
    expect(data.result.events.length).toBeGreaterThanOrEqual(1);
  });

  it('create_spec creates a new spec from within spec mode', async () => {
    const result = await client.callTool({
      name: 'create_spec',
      arguments: { title: 'Created via MCP', description: 'New spec from tool' },
    });
    const data = parseToolResult(result);
    expect(data.result.specId).toBeTruthy();
  });

  it('exit_spec_mode exits cleanly', async () => {
    const result = await client.callTool({ name: 'exit_spec_mode', arguments: {} });
    const data = parseToolResult(result);
    expect(data.message).toContain('Exited spec mode');
  });

  it('tools fail after exiting spec mode', async () => {
    const result = await client.callTool({ name: 'get_spec', arguments: {} });
    const data = parseToolResult(result);
    expect(data.error).toContain('Not in spec mode');
  });
});
