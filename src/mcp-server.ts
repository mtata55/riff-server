import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './mcp/tools.js';

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'riff',
    version: '1.0.0',
  });

  registerTools(server);

  // No resources are registered. Tools already cover every read path
  // (list_specs, get_spec, export_spec, list_versions), so resources would
  // duplicate functionality while cluttering the "+ → Add from Riff" picker
  // in Claude.ai / Cowork. With zero registrations the MCP SDK does not
  // advertise the `resources` capability in initialize, and the picker is
  // hidden entirely. Tool-only surface keeps the UX honest.

  return server;
}
