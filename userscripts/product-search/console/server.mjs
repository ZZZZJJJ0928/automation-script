import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { requireMcp } from '../connection.mjs';
import { parseInput } from '../input.mjs';

const { Client } = requireMcp('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = requireMcp('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'product-search-console', version: '1.0.0' });
const port = Number(process.env.PRODUCT_SEARCH_CONSOLE_PORT || 5688);
const host = '127.0.0.1';
const origin = `http://${host}:${port}`;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const toolPaths = new Map([['/api/taobao', 'searchTaobao'], ['/api/jd', 'searchJd']]);
const busy = new Set();

async function readInput(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 8192) throw new Error('搜索条件过长');
    parts.push(part);
  }
  let params;
  try { params = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new Error('搜索参数需要使用 JSON 对象'); }
  parseInput(params);
  return params;
}

const http = createServer(async (req, res) => {
  const send = (status, body, type = 'application/json') => {
    res.writeHead(status, {
      'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; img-src https:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  if (req.headers.host !== host + ':' + port) return send(403, { error: '仅限本机访问' });
  try {
    if (req.method === 'GET' && staticFiles.has(req.url)) {
      const [file, type] = staticFiles.get(req.url);
      return send(200, await readFile(new URL(file, import.meta.url)), type);
    }
    const name = toolPaths.get(req.url);
    if (!name) return send(404, { error: '地址无效' });
    if (req.method !== 'POST') return send(405, { error: '请使用 POST 调用搜索' });
    if (req.headers.origin !== origin) return send(403, { error: '请从本机控制台发起搜索' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return send(415, { error: '请发送 JSON' });
    }
    let params;
    try { params = await readInput(req); }
    catch (error) { return send(400, { error: error.message }); }
    if (busy.has(name)) return send(409, { error: '该平台正在执行其他查询，请稍后重试。' });
    busy.add(name);
    try { return send(200, await client.callTool({ name, arguments: params })); }
    finally { busy.delete(name); }
  } catch (error) {
    return send(502, { error: error.message });
  }
});

try {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('../server.mjs', import.meta.url))],
  }));
  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, resolve);
  });
  console.log('商品搜索控制台 ' + origin);
} catch (error) {
  await client.close();
  throw error;
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  http.close();
  await client.close();
});
