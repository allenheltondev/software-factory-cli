// Checks a deployed MCP endpoint with the official client (docs/mcp-server.md):
//
//   UPDRAFT_MCP_URL=https://updraft.<domain>/api/mcp UPDRAFT_MCP_KEY=updraft_mcp_... npm run mcp-smoke -w @updraft-cloud/server
//
// Connects, calls whoami and whats_running, lists the tools, and checks that a key with no write
// scope is offered no tool that starts, stops or changes anything. Use a short-lived
// all:read key, and revoke it after.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.env.UPDRAFT_MCP_URL;
const key = process.env.UPDRAFT_MCP_KEY;
if (!url || !key) {
  console.error('Set UPDRAFT_MCP_URL and UPDRAFT_MCP_KEY');
  process.exit(2);
}

const client = new Client({ name: 'updraft-mcp-smoke', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
const text = (r: Awaited<ReturnType<typeof client.callTool>>) => (r.content as { type: string; text?: string }[])[0]?.text ?? '';

const who = await client.callTool({ name: 'whoami', arguments: {} });
if (who.isError) throw new Error(`whoami failed: ${text(who)}`);
const { scopes } = JSON.parse(text(who)) as { scopes: string[] };
console.log(`whoami: ${text(who)}`);

const { tools } = await client.listTools();
console.log(`tools (${tools.length}): ${tools.map((t) => t.name).join(', ')}`);
const writing = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
if (!scopes.some((s) => s.endsWith(':write')) && writing.length > 0) throw new Error(`a read-only key was offered: ${writing.join(', ')}`);

if (tools.some((t) => t.name === 'whats_running')) {
  const running = await client.callTool({ name: 'whats_running', arguments: {} });
  if (running.isError) throw new Error(`whats_running failed: ${text(running)}`);
  console.log(`whats_running: ${text(running).slice(0, 500)}`);
}
await client.close();
console.log('ok');
