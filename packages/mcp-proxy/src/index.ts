import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DaemonClient } from './client.js';
import { createKezarMcpServer } from './server.js';

export * from './client.js';
export * from './server.js';

async function main(): Promise<void> {
  const client = new DaemonClient();
  const server = createKezarMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Kezar MCP server listening on stdio');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith('index.ts');
if (isMain) {
  main().catch((err) => {
    console.error('Kezar MCP fatal error:', err);
    process.exit(1);
  });
}
