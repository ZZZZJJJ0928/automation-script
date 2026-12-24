import { Server as HttpServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { startServer as startUpstreamServer } from '@violentmonkey/mcp';
import { tools, toolNames } from '@violentmonkey/mcp-protocol/schemas';
import { z } from 'zod';

const tabId = z.number().int().nonnegative();
const scriptId = z.number().int().positive();
const savedFile = z.object({
  fileId: z.string(),
  downloadId: z.number().int().nonnegative(),
  scriptId,
  frameId: z.number().int().nonnegative(),
  name: z.string(),
  path: z.string(),
  requestedPath: z.string(),
  size: z.number().int().nonnegative(),
  mimeType: z.string(),
  status: z.literal('completed'),
  savedAt: z.number(),
});

// script_handlers, script_call and script_results come from upstream 0.2.0.
// It exports a shared, mutable schema registry: extend it before creating a server
// so discovery, handshake filtering and validation all agree. The exact dependency
// pins and the transport integration test guard this adapter.
export const fileTools = {
  file_storage: {
    title: 'Read file storage configuration',
    description: 'Read the configured relative GM.mcp.saveFile directory and the browser download root inferred from its most recent completed save (null until known). Local consumers can follow directory changes without reading tab or file contents. Does not change settings.',
    input: z.object({}),
    output: z.object({ directory: z.string(), downloadDirectory: z.string().nullable() }),
    annotations: { readOnlyHint: true },
  },
  script_files: {
    title: 'Read saved script files',
    description: 'List completed GM.mcp.saveFile saves in a granted tab. Returns fileId, actual absolute path on the browser machine, byte size and MIME type. Files are saved under the browser download location using the file save directory configured in extension settings (default: automation-script), followed by the script-supplied directory. Metadata is retained in memory for 5 minutes, up to 100 files per tab; disconnect/revocation clears metadata, not saved files. Does not read file contents.',
    input: z.object({
      tabId,
      scriptId: scriptId.optional(),
      fileId: z.string().min(1).max(128).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.object({ files: z.array(savedFile) }),
    annotations: { readOnlyHint: true },
  },
};

// A managed (operator-installed) build can replace a mail tab whose document no
// longer answers (reloads keep a hung renderer) and open a managed site on
// demand. Refused for other tabs and origins.
export const tabTools = {
  tab_replace: {
    title: 'Replace managed tab',
    description: 'Close a granted tab of a managed origin and open its origin\'s managed URL in a new tab, for a document that no longer answers (a reload keeps a hung renderer). At most once per origin in 10 minutes. Returns the new tabId; its scripts register once the new document loads. Refused for unmanaged tabs.',
    input: z.object({ tabId }),
    output: z.object({ tabId: z.number().int(), url: z.string() }),
    annotations: { destructiveHint: true },
  },
  tab_open: {
    title: 'Open managed tab',
    description: 'Open the managed URL of a managed origin when the agent needs that site, or return the tab already there. A managed build opens "on_demand" sites only through this tool, so a site the owner does not use shows no window. Returns tabId, the tab\'s current url, opened (a new window was created), granted, and managed: false means the site sent the tab to a sign-in page on another origin, which the owner has to complete by hand; call again afterwards. Refused for URLs outside the managed origins.',
    input: z.object({ url: z.string().url().max(2048) }),
    output: z.object({ tabId: z.number().int(), url: z.string(), opened: z.boolean(), granted: z.boolean(), managed: z.boolean() }),
    annotations: {},
  },
  tab_close: {
    title: 'Close on-demand tab',
    description: 'Close a granted tab that tab_open opened for an "on_demand" managed URL, when a one-off read is finished and the page need not stay open. Leave a page that is operated continuously open instead: it saves the load and connection time of the next call. The site session stays in the browser profile, so a later tab_open is signed in. Refused for tabs the owner opened, tabs of other managed URLs and unmanaged tabs.',
    input: z.object({ tabId }),
    output: z.object({ tabId: z.number().int(), closed: z.boolean() }),
    annotations: { destructiveHint: true },
  },
};

for (const [name, definition] of Object.entries({ ...fileTools, ...tabTools })) {
  tools[name] = definition;
  if (!toolNames.includes(name)) toolNames.push(name);
}

// Upstream 0.2.0 hard-codes https://violentmonkey.github.io/mcp_connect.html as the connect URL,
// so a real Violentmonkey could claim the token. The extension intercepts this loopback URL instead;
// keep CONNECT_PATH in step with MCP_CONNECT_PATH in src/background/utils/mcp.js.
export const CONNECT_PATH = '/automation-script-connect';

export function connectUrl(port, token) {
  const url = new URL(CONNECT_PATH, `http://127.0.0.1:${port}`);
  url.searchParams.set('token', token);
  return url.href;
}

function ownConnectUrl(upstreamUrl) {
  const { searchParams } = new URL(upstreamUrl);
  return connectUrl(searchParams.get('port'), searchParams.get('token'));
}

// vm_status is registered inside upstream's private server factory; rewrite its result where it is registered.
const registerTool = McpServer.prototype.registerTool;
McpServer.prototype.registerTool = function (name, config, handler) {
  if (name !== 'vm_status') return registerTool.call(this, name, config, handler);
  return registerTool.call(this, name, {
    ...config,
    title: 'Automation Script status',
    description: 'Check whether Automation Script is connected. If not, returns a private URL the user must open in Chrome to authorize the connection.',
  }, async (...args) => {
    const result = await handler(...args);
    const structuredContent = { ...result.structuredContent, connectUrl: ownConnectUrl(result.structuredContent.connectUrl) };
    return { ...result, structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }] };
  });
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CONNECT_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Automation Script 授权连接</title>
<style>
body { font: 16px/1.6 system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; color: #222; }
code { background: #f2f2f2; padding: 0 .3em; border-radius: 3px; }
@media (prefers-color-scheme: dark) { body { background: #1b1b1b; color: #ddd; } code { background: #333; } }
</style>
</head>
<body>
<h1>Automation Script 授权连接</h1>
<p>正常情况下，Automation Script 扩展会接管这个链接，并立即转到扩展的授权页。如果你只是一闪而过地看到本页，无需处理。</p>
<p>如果停留在本页，说明浏览器中没有扩展接管这个链接。请检查：</p>
<ol>
<li>在 <code>chrome://extensions</code> 中启用了本项目 <code>dist-mv3</code> 目录加载的 Automation Script，并已开启「允许运行用户脚本」。</li>
<li>扩展与 MCP 服务来自同一版本的本项目。更新任一方后，重新加载扩展并重启 MCP 服务。</li>
<li>不要同时启用原版暴力猴（Violentmonkey）或其他同类扩展。</li>
</ol>
<p>处理后，重新打开 MCP 服务输出的授权链接。链接含有连接令牌，只在自己的浏览器中打开，不要发给他人。</p>
</body>
</html>
`;

function hostname(header = '') {
  return /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(header)?.[1]?.toLowerCase();
}

// Upstream exposes neither its HTTP server nor its routes. Answer the connect path before them so a browser
// whose extension did not intercept the link gets guidance instead of "Not Found". The page never echoes the token.
const emit = HttpServer.prototype.emit;
HttpServer.prototype.emit = function (event, req, res) {
  if (event !== 'request' || new URL(req.url, 'http://127.0.0.1').pathname !== CONNECT_PATH) {
    return emit.apply(this, arguments);
  }
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  if (!LOOPBACK_HOSTS.has(hostname(req.headers.host))) {
    res.writeHead(403, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden host');
  } else if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...headers, Allow: 'GET, HEAD' }).end();
  } else {
    res.writeHead(200, {
      ...headers, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    }).end(req.method === 'HEAD' ? undefined : CONNECT_PAGE);
  }
  return true;
};

export async function startServer(options) {
  const service = await startUpstreamServer(options);
  service.connectUrl = ownConnectUrl(service.connectUrl);
  return service;
}
