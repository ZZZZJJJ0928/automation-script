import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const src = new URL('./', import.meta.url);
const out = new URL('../../tmp/product-search/', src);
await mkdir(out, { recursive: true });
const schema = (await readFile(new URL('input.mjs', src), 'utf8')).replace(/^export /gm, '');
const runtime = await readFile(new URL('runtime.js', src), 'utf8');
for (const id of ['taobao', 'jd']) {
  const adapter = await readFile(new URL(`${id}.js`, src), 'utf8');
  const name = id === 'taobao' ? '淘宝' : '京东';
  const matches = id === 'taobao'
    ? ['https://www.taobao.com/*', 'https://s.taobao.com/search*']
    : ['https://www.jd.com/*', 'https://search.jd.com/Search*'];
  const grants = ['GM_mcp', 'GM_registerMcpHandler', 'GM_openInTab', 'GM_getValue', 'GM.setValue', 'GM.deleteValue',
    'GM_addValueChangeListener', 'GM_removeValueChangeListener'];
  const code = [
    '// ==UserScript==',
    `// @name         ${name}商品搜索（MCP）`,
    '// @namespace    local.automation-script.product-search',
    '// @version      1.1.0',
    `// @description  按商品名称、品牌或型号搜索${name}，返回商品详情、展示价格及其条件。`,
    ...matches.map(url => `// @match        ${url}`),
    '// @run-at       document-start',
    '// @inject-into  auto',
    '// @noframes',
    ...grants.map(grant => `// @grant        ${grant}`),
    '// ==/UserScript==', '', '(() => {', "  'use strict';",
    ...[schema, runtime, adapter].map(source => source.trim().split('\n')
      .map(line => line ? `  ${line}` : '').join('\n')),
    '  start(site);', '})();', '',
  ].join('\n');
  const file = new URL(`${id}-product-search.user.js`, out);
  await writeFile(file, code);
  console.log(fileURLToPath(file));
}
