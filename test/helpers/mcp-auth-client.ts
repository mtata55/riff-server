import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { createMcpServer } from '../../src/mcp-server.js';

/**
 * Connect a real MCP client to a real MCP server as a signed-in user.
 * Mirrors what `POST /mcp` attaches after verifying the Bearer token
 * (src/index.ts): `extra.authInfo.extra = { name, email }`.
 * Pass `null` to connect with no identity at all.
 */
export async function connectAs(
  user: { email: string; name?: string } | null,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  if (user) {
    const authInfo: AuthInfo = {
      token: 'test',
      clientId: user.email,
      scopes: [],
      extra: { name: user.name ?? user.email.split('@')[0], email: user.email },
    };
    const send = clientTransport.send.bind(clientTransport);
    clientTransport.send = (message, options) => send(message, { ...options, authInfo });
  }

  const client = new Client({ name: 'test-client', version: '1.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}
