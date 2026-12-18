// Used only when the installed extension and the service use different handler formats.
async function runOnce(site, job) {
  const page = new URL(location.href);
  if (Date.now() > job.deadline) return;
  const request = parseInput(job.params);
  const searchUrl = searchAddress(site, request.query);
  function send(path, value) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({ method: 'POST', url: job.endpoint + path, anonymous: true,
        headers: { Authorization: 'Bearer ' + job.key, 'Content-Type': 'application/json' },
        data: JSON.stringify(value), timeout: 4000,
        onload: r => resolve(r.status === 200), onerror: reject, ontimeout: reject });
    });
  }
  function report(result) {
    return send('/result', { value: { platform: site.label, query: request.query, searchUrl,
      observedAt: new Date().toISOString(), items: [], ...result,
      ...(messages[result.status] && { message: messages[result.status] }) } });
  }
  if (page.href === job.home) {
    if (!await send('/claim', {})) return;
    if (site.search) {
      // The storefront loads its own client after document-start.
      if (document.readyState === 'loading') {
        await Promise.race([
          new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true })),
          new Promise(resolve => setTimeout(resolve, 2500)),
        ]);
      }
      const direct = await site.search(request);
      if (direct) { await report(direct); return; }
    }
    GM_openInTab(searchUrl + '#product-job-' + job.id, { active: false });
    return;
  }
  if (page.origin !== site.origin || page.pathname !== site.path || page.hash !== '#product-job-' + job.id
      || page.searchParams.get(site.param) !== request.query) return;
  try {
    const result = await readSearchPage(site, request, job.deadline - 2000);
    await report(result);
  } catch (error) {
    await send('/result', { error: String(error?.message || error) });
  } finally { window.close(); }
}
