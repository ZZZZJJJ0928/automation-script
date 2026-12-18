import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import './build.mjs';

const require = createRequire(import.meta.url);
const { JSDOM } = createRequire(require.resolve('jest-environment-jsdom'))('jsdom');
const origin = { taobao: 'https://www.taobao.com', jd: 'https://www.jd.com' };

async function browser(site, { page = '', preload, client } = {}) {
  const script = await readFile(new URL(`../../tmp/product-search/${site}-product-search.user.js`, import.meta.url), 'utf8');
  const values = new Map();
  const listeners = new Map();
  const handlers = {};
  const workers = new Set();
  function load(url, html) {
    const { window } = new JSDOM(html, { url, runScripts: 'outside-only' });
    Object.assign(window, {
      unsafeWindow: window, lib: { mtop: client }, GM_mcp: { async register(defs) { Object.assign(handlers, defs); } },
      GM_getValue: key => values.get(key),
      GM: {
        async setValue(key, value) {
          const previous = values.get(key);
          values.set(key, value);
          listeners.get(key)?.(key, previous, value);
        },
        async deleteValue(key) { values.delete(key); },
      },
      GM_addValueChangeListener(key, callback) { listeners.set(key, callback); return key; },
      GM_removeValueChangeListener(key) { listeners.delete(key); },
      GM_openInTab(target) {
        const worker = load(target, page);
        workers.add(worker);
        return { close() { workers.delete(worker); worker.close(); } };
      },
    });
    if (preload && url.includes('#')) {
      const keyword = new URL(url).searchParams.get('keyword');
      window.__searchPromiseKey__ = 'pc_search_searchWare|' + JSON.stringify({ keyword });
      window.__searchPromise__ = Promise.resolve(preload);
    }
    window.eval(script);
    return window;
  }
  const main = load(origin[site], '');
  return { call: params => Object.values(handlers)[0].handle({ params }), close() {
    main.close();
    assert.equal(values.size, 0);
    assert.equal(listeners.size, 0);
    assert.equal(workers.size, 0);
  } };
}

test('淘宝直接使用站内接口，查询编码一次，商品去重并保留优惠标签', async () => {
  let request;
  const row = { item_id: '123', title: '<span>保温杯</span>', price: '99', priceShow: { price: '69.90', priceDesc: '补贴后' },
    shopInfo: { title: '示例店' }, auctionURL: '//detail.tmall.com/item.htm?id=123' };
  const app = await browser('taobao', { client: { async request(data) {
    request = data; return { ret: ['SUCCESS::调用成功'], data: { itemsArray: [row, row] } };
  } } });
  try {
    const result = await app.call({ name: '保温杯', brand: 'A&B', model: '500ml' });
    assert.equal(result.source, 'network');
    assert.equal(decodeURIComponent(JSON.parse(request.data.params).q), '保温杯 A&B 500ml');
    assert.equal(result.items.length, 1);
    const [item] = result.items;
    assert.equal(item.title, '保温杯');
    assert.equal(item.price, 69.9);
    assert.equal(item.priceLabel, '补贴后');
    assert.equal(item.url, 'https://detail.tmall.com/item.htm?id=123');
    assert.equal(item.brand, null);
  } finally { app.close(); }
});

test('京东读取当前关键词的预加载响应', async () => {
  const app = await browser('jd', { preload: { code: 0, data: { wareList: [
    { wareId: '999', wareName: '蓝牙鼠标', finalPrice: { estimatedPrice: '39', title: '新人价' }, jdPrice: '49' },
  ] } } });
  try {
    const result = await app.call({ name: '鼠标' });
    assert.equal(result.source, 'network');
    assert.equal(result.items[0].price, 39);
    assert.equal(result.items[0].priceLabel, '新人价');
  } finally { app.close(); }
});

test('两站动态渲染回退只取商品卡，区分优惠、价格区间和销量，并隔离并发调用', async () => {
  const fixtures = [
    ['taobao', '<div id="content_items_wrapper"><a id="item_id_123"><div class="title--a">鼠标</div><span class="innerPriceWrapper--a">39.9</span><span class="priceDesc--a">券后</span><span class="realSales--a">1000+人购买</span></a></div>', 39.9, '券后'],
    ['jd', '<div class="_goodsContainer-box_ab"><div class="plugin_goodsContainer"><div class="plugin_goodsCardWrapper" data-sku="123"><div class="_goods_title_container_ab">鼠标</div><div>券减￥100</div><span class="_price_ab">¥39–49</span><span>到手价</span><span class="_gray_ab">¥99</span></div></div></div>', null, '到手价'],
  ];
  for (const [site, page, price, label] of fixtures) {
    const app = await browser(site, { page });
    try {
      const results = await Promise.all(['鼠标', '无线鼠标'].map(name => app.call({ name, limit: 1 })));
      for (const [index, result] of results.entries()) {
        assert.equal(result.query, ['鼠标', '无线鼠标'][index]);
        assert.equal(result.source, 'page');
        assert.equal(result.items[0].price, price);
        assert.equal(result.items[0].priceLabel, label);
        assert.equal(result.items[0].id, '123');
      }
    } finally { app.close(); }
  }
});

test('无效输入、登录、验证和已确认的空结果分别处理', async () => {
  const app = await browser('taobao', { client: { async request() { throw { ret: ['FAIL_SYS_SESSION_EXPIRED'] }; } } });
  try {
    for (const invalid of [{}, { brand: '  ' }, { name: 7 }, { name: '杯', limit: 0 }]) {
      await assert.rejects(app.call(invalid));
    }
    assert.equal((await app.call({ brand: '测试' })).status, 'login_required');
  } finally { app.close(); }
  for (const [page, status] of [['<title>安全验证</title>', 'verification_required'],
    ['<div class="_no-data-wrap_xyz"><h5>暂未找到相关商品</h5></div><div class="plugin_goodsCardWrapper" data-sku="222">推荐商品</div>', 'no_results']]) {
    const jd = await browser('jd', { page });
    try { assert.equal((await jd.call({ name: '鼠标' })).status, status); }
    finally { jd.close(); }
  }
});
