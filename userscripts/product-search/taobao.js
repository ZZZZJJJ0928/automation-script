function taobaoLink(id, url) {
  let host = 'item.taobao.com';
  try {
    if (new URL(url, 'https://item.taobao.com').hostname === 'detail.tmall.com') host = 'detail.tmall.com';
  } catch { /* Sponsored cards may only provide a tracking link. */ }
  return `https://${host}/item.htm?id=${id}`;
}

function taobaoNetwork(response, limit) {
  const status = String(response?.ret?.[0] || '');
  if (/NEED_LOGIN|SESSION_EXPIRED/.test(status)) return { status: 'login_required' };
  if (/USER_VALIDATE|RGV587|验证码|滑块/.test(status)) return { status: 'verification_required' };
  const data = response?.data;
  if (!status.startsWith('SUCCESS') || !Array.isArray(data?.itemsArray)) return null;
  if (!data.itemsArray.length && (data.noResultMod || String(data.mainInfo?.totalResults) === '0')) {
    return { status: 'no_results', source: 'network', items: [] };
  }
  const items = selectItems(data.itemsArray.map(row => {
    if (!row) return null;
    const id = clean(row.item_id || row.nid);
    const price = row.priceShow || {};
    return { id, title: plainTitle(row.title), url: taobaoLink(id, row.auctionURL),
      imageUrl: imageUrl(row.pic_path || row.imageUrl || row.uprightImg),
      ...priceFields(price.price ?? row.price, price.suffixText || price.priceDesc),
      brand: clean(row.brandName), shop: clean(row.shopInfo?.title || row.nick),
      sales: clean(row.realSales), location: clean(row.procity),
      details: [clean(row.subTitle), clean(row.sellingPoint)].filter(Boolean) };
  }), limit);
  return items.length ? { status: 'ok', source: 'network', items } : null;
}

const site = {
  label: '淘宝', handler: 'searchTaobao', origin: 'https://s.taobao.com', path: '/search', param: 'q',
  async search({ query, limit }) {
    const client = unsafeWindow.lib?.mtop;
    if (typeof client?.request !== 'function') return null;
    let timer;
    try {
      const response = await Promise.race([
        client.request({ api: 'mtop.relationrecommend.wirelessrecommend.recommend', v: '2.0',
          type: 'POST', timeout: 4500, data: { appId: '34385', params: JSON.stringify({
            q: encodeURIComponent(query), m: 'pc', vm: 'nw', tab: 'all', page: 1, n: 48,
            pageSize: 48, sort: '_coefp', qSource: 'url',
          }) } }),
        new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
      ]);
      return taobaoNetwork(response, limit);
    } catch (error) {
      return taobaoNetwork(error, limit);
    } finally { clearTimeout(timer); }
  },
  empty() {
    const message = textAt(document, '[class*="recommendTitle--"], [class*="noResult"], [class*="emptyTips"]');
    return /没有找到|没有搜到|未找到|暂无.*商品/.test(message || '');
  },
  readCards() {
    return Array.from(document.querySelectorAll('#content_items_wrapper a[id^="item_id_"]'), card => {
      const id = card.id.slice('item_id_'.length);
      return { id, title: textAt(card, '[class*="title--"], [class*="Title--"]'),
        url: taobaoLink(id, card.getAttribute('href')),
        imageUrl: cardImage(card, 'img[class*="mainImg--"], img[class*="mainPic--"]'),
        ...priceFields(textAt(card, '[class*="innerPriceWrapper--"]'),
          textAt(card, '[class*="suffixText--"], [class*="priceDesc--"]')),
        brand: null, shop: textAt(card, '[class*="shopNameText--"]'),
        sales: textAt(card, '[class*="realSales--"]'),
        location: clean(Array.from(card.querySelectorAll('[class*="procity--"]'), el => el.textContent).join(' ')),
        details: Array.from(card.querySelectorAll('[class*="abstractInnerWrapper--"]'), el => clean(el.textContent))
          .filter(Boolean).slice(0, 8) };
    });
  },
};
