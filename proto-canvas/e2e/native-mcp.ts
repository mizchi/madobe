import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

export async function startNativeMcp() {
  const port = 8300 + Math.floor(Math.random() * 500);
  const client = new Client({ name: 'e2e-native', version: '0.0.1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../mcp/server.ts', import.meta.url))],
    env: { ...process.env, MCP_WS_PORT: String(port) } as Record<string, string>,
  }));
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => client.close(),
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean };
      const text = r.content[0].text;
      let value: Record<string, unknown> = {};
      try { value = JSON.parse(text); } catch { /* MCP failures can return plain text. */ }
      return { isError: !!r.isError, value, text };
    },
  };
}
