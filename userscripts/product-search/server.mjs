import { randomUUID } from 'node:crypto';
import { runInGrantedTab } from './one-shot.mjs';
import { connect, discover, requireMcp } from './connection.mjs';
import { inputSchema, parseInput } from './input.mjs';

const { Server } = requireMcp('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = requireMcp('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = requireMcp('@modelcontextprotocol/sdk/types.js');
const sites = new Map([
  ['searchTaobao', { id: 'taobao', label: '淘宝', hosts: ['www.taobao.com', 's.taobao.com'] }],
  ['searchJd', { id: 'jd', label: '京东', hosts: ['www.jd.com', 'search.jd.com'] }],
]);

async function search(call, handler, params) {
  const site = sites.get(handler);
  if (!site) throw new Error('未知的商品搜索工具');
  const { tabs } = await call('tabs_list');
  const candidates = tabs.filter(t => site.hosts.includes(new URL(t.url).hostname));
  const tab = candidates.find(t => new URL(t.url).hash === '#product-search-mcp')
    || candidates.find(t => new URL(t.url).hostname === site.hosts[0]) || candidates[0];
  if (!tab) throw new Error(`请在 Automation Script 中授权${site.label}首页并刷新`);
  const { scripts } = await call('scripts_list', { query: `${site.label}商品搜索（MCP）` });
  const script = scripts.find(s => s.enabled && s.namespace === 'local.automation-script.product-search'
    && s.name === `${site.label}商品搜索（MCP）`);
  if (!script) throw new Error(`请先安装并启用${site.label}商品搜索脚本`);
  const target = { tabId: tab.tabId, scriptId: script.id };
  const discovery = await discover(call, tab.tabId);
  const callId = randomUUID();
  const args = { ...target, callId, handler, params, timeoutMs: 25000 };
  if (discovery.legacyEnvelope) return runInGrantedTab(call, site, tab, params);
  const { result } = await call('script_call', args);
  if (result.status !== 'completed') throw new Error(result.error || result.status);
  return result.value;
}

const server = new Server({ name: 'chrome-product-search', version: '1.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: Array.from(sites, ([name, site]) => ({ name, description: `在当前 Chrome 搜索${site.label}商品和价格`,
    inputSchema, annotations: { readOnlyHint: true } })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  let browser;
  try {
    const args = params.arguments ?? {};
    parseInput(args);
    browser = await connect();
    const result = await search(browser.call, params.name, args);
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  } finally { await browser?.close(); }
});
await server.connect(new StdioServerTransport());
