import { createServer } from 'node:http';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function runInGrantedTab(call, site, tab, params) {
  if (new URL(tab.url).hash !== '#product-search-mcp') {
    throw new Error(`请在已授权的${site.label}首页网址末尾添加 #product-search-mcp，再调用搜索。`);
  }
  const id = randomUUID();
  const key = randomBytes(32).toString('hex');
  const deadline = Date.now() + 30000;
  let claimed = false, finish, scriptId, timer;
  const done = new Promise(resolve => { finish = resolve; });
  const server = createServer(async (req, res) => {
    const reply = status => { res.writeHead(status, { 'Cache-Control': 'no-store' }); res.end(); };
    if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + key
        || (req.headers.origin && !req.headers.origin.startsWith('chrome-extension://'))) return reply(403);
    if (req.url === '/claim') {
      if (claimed) return reply(409);
      claimed = true;
      return reply(200);
    }
    if (!claimed || req.url !== '/result') return reply(404);
    try {
      let bytes = 0;
      const parts = [];
      for await (const part of req) {
        bytes += part.length;
        if (bytes > 512000) return reply(413);
        parts.push(part);
      }
      const payload = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (!(typeof payload.error === 'string' || (payload.value?.platform === site.label
          && Array.isArray(payload.value.items)))) return reply(400);
      reply(200);
      finish(payload);
    } catch { reply(400); }
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const job = { id, key, endpoint, deadline, home: tab.url, params };
    const [script, runner] = await Promise.all([
      readFile(new URL(`../../tmp/product-search/${site.id}-product-search.user.js`, import.meta.url), 'utf8'),
      readFile(new URL('one-shot.js', import.meta.url), 'utf8'),
    ]);
    const code = script.replace(/^\/\/ @name .*$/m, '// @name         商品查询 ' + id)
      .replace('// ==/UserScript==', '// @grant        GM_xmlhttpRequest\n// @grant        window.close\n// @connect      127.0.0.1\n// ==/UserScript==')
      .replace('  start(site);', () => runner + '\n  runOnce(site, ' + JSON.stringify(job) + ').catch(console.error);');
    const saved = await call('scripts_write', { code, enabled: true });
    scriptId = saved.script.id;
    timer = setTimeout(() => finish({ error: '等待浏览器搜索结果超时' }), Math.max(1, deadline - Date.now()));
    await call('tab_reload', { tabId: tab.tabId });
    const result = await done;
    if (result.error) throw new Error(result.error);
    return result.value;
  } finally {
    clearTimeout(timer);
    // Let Chrome receive the HTTP acknowledgement before closing active sockets.
    server.close();
    if (scriptId) await call('scripts_delete', { id: scriptId });
  }
}
