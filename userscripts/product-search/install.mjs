// Install into the already-connected extension using the repository's MCP server.
import { readFile } from 'node:fs/promises';
import { connect, discover } from './connection.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import './build.mjs';

const { call, close } = await connect();
try {
  const status = await call('vm_status');
  if (!status.connected) {
    console.error('请在当前 Chrome 打开下面的私有授权链接并批准连接，然后重新运行本命令。');
    console.error(status.connectUrl);
    process.exitCode = 1;
  } else {
    if (status.readonly) throw new Error('当前 MCP 为只读模式，安装需要可写连接');
    const missing = ['script_handlers', 'script_call'].filter(name => !status.tools.includes(name));
    if (missing.length) {
      const identity = [status.client?.name, status.client?.version].filter(Boolean).join(' ');
      console.error(`当前连接的 ${identity} 缺少 ${missing.join('、')}。请在 Chrome 启用本项目 dist-mv3 中的 Automation Script，开启「允许运行用户脚本」，然后使用下方私有授权链接。`);
      console.error(status.connectUrl);
      process.exitCode = 1;
    } else {
      await install();
    }
  }
} finally {
  await close();
}

async function install() {
  const { scripts } = await call('scripts_list');
  const { tabs } = await call('tabs_list');
  for (const [id, label, hosts] of [
    ['taobao', '淘宝', ['www.taobao.com', 's.taobao.com']],
    ['jd', '京东', ['www.jd.com', 'search.jd.com']],
  ]) {
    const code = await readFile(new URL(`../../tmp/product-search/${id}-product-search.user.js`, import.meta.url), 'utf8');
    const current = scripts.find(s => s.namespace === 'local.automation-script.product-search' && s.name === `${label}商品搜索（MCP）`);
    const { script } = await call('scripts_write', { code, ...(current && { id: current.id }), enabled: true });
    console.log(`${label}已安装，scriptId=${script.id}`);
    const matches = tabs.filter(tab => hosts.includes(new URL(tab.url).hostname));
    if (!matches.length) {
      console.log(`请在扩展的 MCP 设置中授权${label}首页并刷新。`);
    }
    for (const tab of matches) {
      await call('tab_reload', { tabId: tab.tabId });
      const handler = id === 'taobao' ? 'searchTaobao' : 'searchJd';
      const deadline = Date.now() + 10000;
      let ready = false;
      do {
        const discovery = await discover(call, tab.tabId);
        ready = discovery.scripts?.some(entry => entry.scriptId === script.id && entry.frameId === 0
          && entry.handlers.some(h => h.name === handler)) || discovery.handlers?.some(entry => entry.scriptId === script.id && entry.frameId === 0);
        if (discovery.legacyEnvelope) {
          const injected = await call('tab_scripts', { tabId: tab.tabId });
          ready = injected.scripts.some(s => s.id === script.id && s.frameId === 0 && s.status === 'injected');
          if (ready) console.log(`${label}使用商品 MCP 兼容模式，请保留已授权首页的 #product-search-mcp 标记。`);
        }
        if (!ready) await delay(400);
      } while (!ready && Date.now() < deadline);
      if (ready) console.log(`${handler} 已就绪，tabId=${tab.tabId}`);
      else {
        console.error(`${label}脚本已安装，入口尚未注册。请在 Chrome 扩展详情开启「允许运行用户脚本」后刷新标签页。`);
        process.exitCode = 1;
      }
    }
  }
}
