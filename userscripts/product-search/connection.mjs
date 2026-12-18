import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

export const requireMcp = createRequire(new URL('../../mcp/package.json', import.meta.url));
const { Client } = requireMcp('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = requireMcp('@modelcontextprotocol/sdk/client/streamableHttp.js');

export async function connect() {
  const file = new URL('../../tmp/mcp-service/state.json', import.meta.url);
  const local = await readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
  const endpoint = new URL(process.env.AUTOMATION_SCRIPT_MCP_URL || local.endpoint || 'http://127.0.0.1:5678/mcp');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new Error('请使用本机 MCP 地址');
  const token = process.env.AUTOMATION_SCRIPT_MCP_TOKEN || local.token;
  if (!token) throw new Error('请设置 AUTOMATION_SCRIPT_MCP_TOKEN');
  const client = new Client({ name: 'product-search', version: '1.1.0' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return {
    close: () => client.close(),
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    },
  };
}

// Match only the known legacy response; auth, transport and unrelated errors must propagate.
function missingField(error, field) {
  return error.message.startsWith('[502] Invalid response') && error.message.includes(`"${field}"`)
    && error.message.includes('undefined');
}

export async function discover(call, tabId) {
  try { return await call('script_handlers', { tabId }); }
  catch (error) {
    if (missingField(error, 'scripts')) return { legacyEnvelope: true };
    throw error;
  }
}
