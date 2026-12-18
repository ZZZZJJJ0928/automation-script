function jdNetwork(response, limit) {
  const data = response?.data;
  if (response?.code !== 0 || !Array.isArray(data?.wareList)) return null;
  if (!data.wareList.length && String(data.resultCount) === '0') {
    return { status: 'no_results', source: 'network', items: [] };
  }
  const items = selectItems(data.wareList.map(row => {
    if (!row) return null;
    const id = clean(row.wareId);
    const final = row.finalPrice;
    // A hidden price, auction or fuzzy price needs the card's displayed wording.
    if (row.auction || row.jdPriceFuzzy || row.hidePrice && row.hidePrice !== '0') return null;
    const display = clean(final?.estimatedPrice) ?? clean(row.jdPrice) ?? clean(row.realPrice);
    if (!display) return null;
    return { id, title: plainTitle(row.wareName), url: `https://item.jd.com/${id}.html`,
      imageUrl: imageUrl(row.imageurl),
      ...priceFields(display, final?.estimatedPrice ? final.title || '预计到手价' : null),
      brand: clean(row.brandName), shop: clean(row.shopName),
      sales: clean(row.totalSales), location: null,
      details: [clean(row.adwords) && plainTitle(row.adwords), clean(row.suitename)].filter(Boolean) };
  }), limit);
  // Preserve ranking when a special card needs the site's own price renderer.
  const ranked = data.wareList.filter(row => row?.wareId && row.wareName).slice(0, limit);
  if (!items.length || ranked.some((row, index) => String(row.wareId) !== items[index]?.id)) return null;
  return { status: 'ok', source: 'network', items };
}

const site = {
  label: '京东', handler: 'searchJd', origin: 'https://search.jd.com', path: '/Search', param: 'keyword',
  preload(query) {
    const key = unsafeWindow.__searchPromiseKey__;
    const prefix = 'pc_search_searchWare|';
    if (typeof key !== 'string' || !key.startsWith(prefix)) return null;
    try {
      if (JSON.parse(key.slice(prefix.length)).keyword === query) return unsafeWindow.__searchPromise__;
    } catch { /* A changed preload format falls back to rendered cards. */ }
    return null;
  },
  parseNetwork: jdNetwork,
  empty() {
    const message = textAt(document, '[class*="no-data-wrap"] h5, [class*="noDataCen"] h5, [class*="noResult"]');
    return /没有找到|未找到|暂无.*商品|没有搜索到/.test(message || '');
  },
  readCards() {
    return Array.from(document.querySelectorAll('[class*="_goodsContainer-box_"] > .plugin_goodsContainer .plugin_goodsCardWrapper[data-sku], #J_goodsList .gl-item[data-sku]'), card => {
      const id = card.getAttribute('data-sku');
      const price = card.querySelector('span[class^="_price_"], .p-price strong');
      const title = textAt(card, '[class*="_goods_title_container_"], .p-name em');
      const label = price?.nextElementSibling;
      // The first sibling is the condition; gray prices and coupon amounts have separate nodes.
      const priceLabel = label && !label.matches('[class*="_gray_"]') ? clean(label.textContent, 80) : null;
      return { id, title, url: `https://item.jd.com/${id}.html`,
        imageUrl: cardImage(card, 'img[class^="_img_"], .p-img img'),
        ...priceFields(price?.textContent, priceLabel),
        brand: null, shop: textAt(card, '[class^="_name_"] [class^="_limit_"], [class^="_name_"], .p-shop a'),
        sales: textAt(card, '[class^="_goods_volume_"] span'),
        location: null, details: [...new Set(Array.from(card.querySelectorAll('[class*="_common-wrap_"], .p-icons i'),
          el => clean(el.textContent)).filter(Boolean))].slice(0, 8) };
    });
  },
};
