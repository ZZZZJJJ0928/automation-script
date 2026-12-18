const form = document.querySelector('#search-form');
const results = document.querySelector('#results');
const runStatus = document.querySelector('#run-status');
const formError = document.querySelector('#form-error');
const submit = document.querySelector('#submit');
const storageKey = 'automation-script.product-search.last-run.v1';
const sites = {
  taobao: { title: '淘宝', mark: '淘', tool: 'searchTaobao' },
  jd: { title: '京东', mark: '京', tool: 'searchJd' },
};
const states = {
  no_results: '平台未找到符合条件的商品。',
  login_required: '平台要求登录。',
  verification_required: '平台要求验证。',
  search_unavailable: '暂时无法读取搜索结果。',
};
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}
function webUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}
function link(url, title, className) {
  const safe = webUrl(url);
  const el = element(safe ? 'a' : 'span', className, title);
  if (safe) { el.href = safe; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
  return el;
}
function itemRow(item) {
  const row = element('article', 'row');
  const image = webUrl(item.imageUrl);
  if (image) {
    const thumb = element('img', 'thumb');
    thumb.alt = ''; thumb.loading = 'lazy'; thumb.referrerPolicy = 'no-referrer';
    thumb.addEventListener('error', () => thumb.remove(), { once: true });
    thumb.src = image;
    row.append(thumb);
  }
  const body = element('div', 'product');
  body.append(link(item.url, item.title, 'title'));
  const pricing = element('div', 'price-line');
  let price = item.priceText ?? (item.price == null ? null : String(item.price));
  if (price && /^\d/.test(price) && item.currency === 'CNY') price = '¥' + price;
  pricing.append(element('strong', 'price', price || '未展示价格'));
  if (item.priceLabel) pricing.append(element('span', 'price-label', item.priceLabel));
  body.append(pricing);
  const meta = [item.shop, item.sales, item.location].filter(Boolean);
  if (meta.length) body.append(element('p', 'shop', meta.join(' · ')));
  row.append(body);
  return row;
}
function createPanel(id, notice) {
  const site = sites[id];
  const panel = document.querySelector('#panel').content.firstElementChild.cloneNode(true);
  panel.classList.add(id);
  panel.querySelector('h3').textContent = site.title;
  panel.querySelector('.platform-mark').textContent = site.mark;
  panel.querySelector('.tool-name').textContent = site.tool;
  const listing = panel.querySelector('.listing');
  listing.append(element('p', 'notice', notice));
  const raw = panel.querySelector('.raw');
  const buttons = panel.querySelectorAll('[data-view]');
  for (const button of buttons) button.addEventListener('click', () => {
    const showRaw = button.dataset.view === 'raw';
    raw.hidden = !showRaw;
    listing.hidden = showRaw;
    for (const b of buttons) b.setAttribute('aria-pressed', String(b === button));
  });
  const pre = raw.querySelector('pre');
  const copy = raw.querySelector('.copy');
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(pre.textContent); copy.textContent = '已复制'; }
    catch { copy.textContent = '请选中下方 JSON 复制'; }
    setTimeout(() => { copy.textContent = '复制 JSON'; }, 2000);
  });
  results.append(panel);
  return (response, fromMcp) => {
    const value = response.structuredContent;
    if (fromMcp) {
      pre.textContent = JSON.stringify(response, null, 2);
      panel.querySelector('[data-view="raw"]').disabled = false;
    }
    listing.replaceChildren();
    if (value?.status === 'ok' && Array.isArray(value.items)) {
      listing.append(...value.items.map(itemRow));
      panel.querySelector('.count').textContent = value.items.length + ' 件商品';
    } else {
      const text = response.error || (response.isError && response.content?.[0]?.text)
        || value?.message || states[value?.status] || '没有可显示的结果。';
      listing.append(element('p', 'notice', text));
    }
    if (value) {
      const footer = panel.querySelector('.meta');
      const source = { network: '网络响应', page: '页面读取' }[value.source];
      const when = new Date(value.observedAt);
      footer.append(element('span', '', [source, Number.isFinite(when.getTime()) && timeFormat.format(when)].filter(Boolean).join(' · ')));
      if (webUrl(value.searchUrl)) footer.append(link(value.searchUrl, '打开平台搜索页 ↗'));
      footer.hidden = false;
    }
  };
}
function mount(ids, notice) {
  results.replaceChildren();
  results.classList.toggle('single', ids.length === 1);
  return Object.fromEntries(ids.map(id => [id, createPanel(id, notice)]));
}
function showSummary(query, replies) {
  const count = Object.values(replies).reduce((total, r) => total + (r.response.structuredContent?.items?.length || 0), 0);
  runStatus.textContent = '“' + query + '” · 共 ' + count + ' 件';
}
async function callTool(id, args) {
  try {
    const result = await fetch('/api/' + id, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    return { response: await result.json(), fromMcp: result.ok };
  } catch { return { response: { error: '无法连接本机控制台服务，请确认服务正在运行。' }, fromMcp: false }; }
}
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  const data = new FormData(form);
  const args = {};
  for (const key of ['name', 'brand', 'model', 'specification', 'keywords']) {
    const value = data.get(key).trim();
    if (value) args[key] = value;
  }
  const query = [...new Set(Object.values(args))].join(' ');
  formError.hidden = Boolean(query);
  if (!query) {
    formError.textContent = '请至少填写商品名称、品牌、型号、规格或关键词中的一项。';
    form.elements.name.focus();
    return;
  }
  args.limit = Number(data.get('limit'));
  const platform = data.get('platform');
  const ids = platform === 'both' ? Object.keys(sites) : [platform];
  const panels = mount(ids, '正在调用浏览器脚本…');
  submit.disabled = true;
  document.querySelector('#submit-label').textContent = '搜索中…';
  runStatus.textContent = '正在搜索“' + query + '”';
  const replies = {};
  try {
    await Promise.all(ids.map(async id => {
      const reply = await callTool(id, args);
      replies[id] = reply;
      panels[id](reply.response, reply.fromMcp);
    }));
    showSummary(query, replies);
    try { localStorage.setItem(storageKey, JSON.stringify({ platform, args, query, replies })); } catch {}
  } finally {
    submit.disabled = false;
    document.querySelector('#submit-label').textContent = '搜索商品';
  }
});
function restore() {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (!saved) return false;
  const ids = saved.platform === 'both' ? Object.keys(sites) : [saved.platform];
  if (!ids.every(id => Object.hasOwn(sites, id) && saved.replies?.[id]?.response)) return false;
  for (const key of ['name', 'brand', 'model', 'specification', 'keywords']) form.elements[key].value = saved.args[key] || '';
  form.elements.limit.value = saved.args.limit;
  form.elements.platform.value = saved.platform;
  if (saved.args.specification || saved.args.keywords) form.querySelector('details').open = true;
  const panels = mount(ids, '');
  for (const id of ids) panels[id](saved.replies[id].response, saved.replies[id].fromMcp);
  showSummary(saved.query, saved.replies);
  runStatus.textContent = '上次查询 · ' + runStatus.textContent;
  return true;
}
let restored = false;
try { restored = restore(); } catch {}
if (!restored) mount(Object.keys(sites), '输入商品信息后，点击搜索商品。');
