// Bundled into each standalone userscript by build.mjs.
function clean(value, max = 500) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max) || null;
}

function plainTitle(value) {
  // The APIs use inline markup to highlight matches. Never insert it into the live page.
  return clean(clean(value, 2000)?.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&'));
}

function textAt(element, selector) {
  return clean(element.querySelector(selector)?.textContent);
}

function imageUrl(value) {
  const raw = clean(value, 1500);
  if (!raw || !/^(?:https?:)?\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw, 'https://localhost');
    return url.href;
  } catch { return null; }
}

function cardImage(card, selector) {
  const image = card.querySelector(selector);
  return imageUrl(image?.currentSrc) || imageUrl(image?.getAttribute('data-lazy-img'))
    || imageUrl(image?.getAttribute('src'));
}

function priceFields(value, label) {
  const priceText = clean(value, 80);
  const number = priceText?.replace(/^[¥￥]\s*/, '');
  const exact = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(number || '');
  return { price: exact ? Number(number.replace(/,/g, '')) : null,
    priceText, priceLabel: clean(label, 80), currency: 'CNY' };
}

function selectItems(items, limit) {
  const seen = new Set();
  return items.filter(item => {
    if (!item?.id || !item.title || !/^\d+$/.test(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  }).slice(0, limit);
}

function searchAddress(site, query) {
  const url = new URL(site.path, site.origin);
  url.search = site.param + '=' + encodeURIComponent(query);
  return url.href;
}

function accessState() {
  const visible = el => !!el && !!el.getClientRects().length;
  if (/安全验证|验证码|安全校验/.test(document.title) ||
      [...document.querySelectorAll('iframe[src*="punish"], iframe[src*="captcha"], #J_Checkcode, #nocaptcha')]
        .some(visible)) return 'verification_required';
  if (/用户登录|会员登录|欢迎登录/.test(document.title) ||
      [...document.querySelectorAll('iframe[src*="login.taobao.com"], iframe[src*="passport.jd.com"]')]
        .some(visible)) return 'login_required';
  return null;
}

const messages = {
  login_required: '请在 Chrome 打开 searchUrl，完成站点登录后重新调用。',
  verification_required: '请在 Chrome 打开 searchUrl，完成站点验证后重新调用。',
  search_unavailable: '未能确认搜索结果。请打开 searchUrl 检查页面是否已加载、需要登录或验证，然后重试。',
};

function readSearchPage(site, request, deadline) {
  return new Promise(resolve => {
    let timer, observer, pending, previousIds, lastChange = 0, finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      observer.disconnect();
      document.removeEventListener('load', check, true);
      resolve(result);
    };
    function check() {
      if (finished) return;
      const page = new URL(location.href);
      if (page.origin === site.origin && page.searchParams.get(site.param) === request.query) {
        // Some versions preload a first-party search response before rendering the cards.
        const preload = site.preload?.(request.query);
        if (preload && preload !== pending) {
          pending = preload;
          Promise.resolve(preload).then(response => {
            const result = site.parseNetwork(response, request.limit);
            if (result) finish(result);
          }).catch(() => {});
        }
        const blocked = accessState();
        if (blocked) return finish({ status: blocked });
        if (site.empty()) return finish({ status: 'no_results', source: 'page', items: [] });
        const items = selectItems(site.readCards(), request.limit);
        const ids = items.map(item => item.id).join(',');
        const now = Date.now();
        if (ids !== previousIds) { previousIds = ids; lastChange = now; }
        const settled = items.length >= request.limit || now - lastChange >= 800;
        if (items.length && ((settled && items.every(item => item.priceText)) || now >= deadline)) {
          return finish({ status: 'ok', source: 'page', items });
        }
      }
      if (Date.now() >= deadline) finish({ status: 'search_unavailable' });
    }
    observer = new MutationObserver(check);
    observer.observe(document, { childList: true, subtree: true, characterData: true });
    document.addEventListener('load', check, true);
    timer = setInterval(check, 350);
    check();
  });
}

async function openSearch(request, url) {
  const key = 'product-search-' + crypto.randomUUID();
  const deadline = Date.now() + 16000;
  await GM.setValue(key, { query: request.query, limit: request.limit, deadline });
  let listener, timer, tab;
  try {
    return await new Promise((resolve, reject) => {
      listener = GM_addValueChangeListener(key, (_key, _old, value) => {
        if (value?.result) resolve(value.result);
      });
      timer = setTimeout(() => resolve({ status: 'search_unavailable' }), 17500);
      try {
        tab = GM_openInTab(url + '#' + key, { active: false, insert: true });
        tab.onclose = () => resolve({ status: 'search_unavailable' });
      } catch (err) { reject(err); }
    });
  } finally {
    clearTimeout(timer);
    if (listener) GM_removeValueChangeListener(listener);
    tab?.close();
    await GM.deleteValue(key);
  }
}

async function search(site, params) {
  const request = parseInput(params);
  const searchUrl = searchAddress(site, request.query);
  let result = await site.search?.(request);
  if (!result) result = await openSearch(request, searchUrl);
  return { platform: site.label, query: request.query, searchUrl, observedAt: new Date().toISOString(),
    items: [], ...result, ...(messages[result.status] && { message: messages[result.status] }) };
}

function start(site) {
  const named = typeof GM_mcp !== 'undefined' && typeof GM_mcp.register === 'function';
  if (!named && typeof GM_registerMcpHandler !== 'function') return;
  const key = location.hash.slice(1);
  if (location.origin === site.origin && /^product-search-[0-9a-f-]{36}$/.test(key)) {
    const job = GM_getValue(key);
    if (job?.deadline > Date.now() && new URL(location.href).searchParams.get(site.param) === job.query) {
      readSearchPage(site, job, job.deadline).then(result => {
        if (GM_getValue(key)?.deadline === job.deadline) return GM.setValue(key, { result });
      }).catch(console.error);
    }
    return;
  }
  if (named) {
    GM_mcp.register({
      [site.handler]: {
        description: `搜索${site.label}商品。可只传名称，返回商品详情、展示价、价格条件和店铺。`,
        inputSchema, handle: ({ params }) => search(site, params),
      },
    }).catch(console.error);
    return;
  }
  GM_registerMcpHandler(params => search(site, params)).catch(console.error);
}
