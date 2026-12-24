/**
 * Managed MCP mode for an operator-installed build. A root-owned
 * `sparkclaw-managed.json` inside the unpacked extension directory names the
 * local MCP server and the page origins an agent may act on, so the product
 * browser needs no person to approve the connection or grant tabs.
 * Absent the file, the extension behaves exactly as upstream.
 *
 * {
 *   "schema_version": 1,
 *   "mcp": {"port": 5678, "token": "..."},
 *   "grant_origins": ["https://mail.google.com"],
 *   "tabs": [{"url": "https://mail.google.com/mail/u/0/#inbox"},
 *            {"url": "https://www.jd.com/", "open": "on_demand"}]
 * }
 *
 * A tab without "open" is opened with the browser and reopened when it goes
 * missing. An "on_demand" tab is opened only when an agent asks for it with
 * the tab_open tool, so a site the owner does not use shows no window and no
 * sign-in page.
 */
import browser from '@/common/browser';

/** @type {{port:number, token:string, origins:Set<string>, tabs:string[], onDemand:Set<string>} | null} */
let managed = null;
let loaded = null;

const originOf = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
};

function parse(value) {
  if (!value || value.schema_version !== 1) return null;
  const { port, token } = value.mcp || {};
  if (!(Number.isInteger(port) && port > 0 && port < 65536) || typeof token !== 'string' || !/^[\w-]{16,256}$/.test(token)) return null;
  const origins = new Set((value.grant_origins || []).map(originOf).filter(Boolean));
  const entries = (value.tabs || []).filter(t => origins.has(originOf(t?.url)));
  const tabs = entries.map(t => t.url);
  const onDemand = new Set(entries.filter(t => t.open === 'on_demand').map(t => originOf(t.url)));
  return { port, token, origins, tabs, onDemand };
}

/** Reads the managed file once per service worker. */
export function loadManaged() {
  if (typeof fetch !== 'function') return Promise.resolve(null);
  loaded ??= fetch(browser.runtime.getURL('sparkclaw-managed.json'), { cache: 'no-store' })
  .then(r => r.ok ? r.json() : null)
  .catch(() => null)
  .then(value => { managed = parse(value); return managed; });
  return loaded;
}

export const getManaged = () => managed;

export const MANAGED_ALARM = 'sparkclawManagedTabs';

/**
 * Creates the one-minute repair alarm of a managed build. An install or update
 * clears every alarm (on-installed.js), which calls this again afterwards.
 */
export function ensureManagedAlarm() {
  if (!managed || !globalThis.chrome?.alarms) return;
  chrome.alarms.get(MANAGED_ALARM).then(alarm => {
    if (!alarm) chrome.alarms.create(MANAGED_ALARM, { periodInMinutes: 1 });
  }).catch(() => {});
}

/** For tests: forget the cached file. */
export function resetManaged() {
  managed = null;
  loaded = null;
  opened = null;
  ensuring = Promise.resolve();
}

/** Whether a document at url may be granted without a person. */
export const isManagedOrigin = (url) => !!managed && managed.origins.has(originOf(url));

/**
 * Grants every open tab on a managed origin. Tabs whose document started
 * before the grant are reloaded, because the MCP channel travels with the
 * injection.
 */
export async function grantManagedTabs(hasGrant, grantTab) {
  if (!managed) return;
  const tabs = await browser.tabs.query({});
  for (const tab of tabs) {
    if (tab.id == null || !isManagedOrigin(tab.url || '') || hasGrant(tab.id)) continue;
    grantTab(tab.id);
    // A loading document is granted when it asks for its injection; a
    // complete one predates the grant and needs a reload for its channel.
    if (tab.status === 'complete') browser.tabs.reload(tab.id).catch(() => {});
  }
}

/** Session key of the tabs opened below: {origin: tabId} */
const OPENED_KEY = 'sparkclawManagedOpened';
const sessionStore = () => globalThis.chrome?.storage?.session;
/** origin -> id of the tab opened for its managed URL; null until read from the session */
let opened = null;
let ensuring = Promise.resolve();

async function readOpened() {
  if (!opened) {
    const stored = await sessionStore()?.get(OPENED_KEY).catch(() => null);
    opened = new Map(Object.entries(stored?.[OPENED_KEY] || {}));
  }
  return opened;
}

/**
 * A remembered tab got a new id: the browser swapped it (prerender), or a
 * repair below replaced it by a new tab. The new tab is the one opened for
 * the managed URL from then on, so it is still found and can still be closed.
 */
export function noteManagedReplaced(toId, fromId) {
  const run = async () => {
    const known = await readOpened();
    let changed = false;
    for (const [origin, id] of known) {
      if (id === fromId) changed = !!known.set(origin, toId);
    }
    if (changed) await sessionStore()?.set({ [OPENED_KEY]: Object.fromEntries(known) }).catch(() => {});
  };
  ensuring = ensuring.then(run, run);
  return ensuring;
}

/**
 * Opens one window per managed URL whose origin has no tab, and moves every
 * other managed tab into a window of its own. A background tab's document is
 * hidden and runs no animation frames, so a mail client there neither renders
 * fully nor commits edits (seen on work2: QQ Mail reverted a reply subject);
 * the active tab of a normal window stays visible. The window is maximized:
 * in a default-sized window Outlook collapses its folder pane, which carries
 * the mailbox address the scripts verify.
 *
 * A signed-out site sends its managed URL to a sign-in page on another origin
 * (Gmail, JD), so that origin never gets a tab. The tab opened for it is
 * remembered for the browser session, across worker restarts, and no second
 * window is opened while it exists (seen on a signed-out host: a new Gmail and
 * JD window with every repair). Runs one at a time for the same reason.
 */
export function ensureManagedTabs() {
  ensuring = ensuring.then(ensureManagedTabsOnce, ensureManagedTabsOnce);
  return ensuring;
}

async function ensureManagedTabsOnce() {
  if (!managed) return;
  const tabs = await browser.tabs.query({});
  const open = new Set(tabs.map(t => originOf(t.url || t.pendingUrl || '')));
  const ids = new Set(tabs.map(t => t.id));
  const known = await readOpened();
  let changed = false;
  for (const [origin, tabId] of known) {
    if (!ids.has(tabId)) changed = known.delete(origin);
  }
  const maximize = win => win?.id != null && browser.windows.update(win.id, { state: 'maximized' }).catch(() => {});
  for (const url of managed.tabs) {
    const origin = originOf(url);
    if (open.has(origin) || known.has(origin) || managed.onDemand.has(origin)) continue;
    open.add(origin);
    const win = await browser.windows.create({ url, focused: false, state: 'normal' }).catch(() => null);
    const tabId = win?.tabs?.[0]?.id;
    if (tabId != null) changed = !!known.set(origin, tabId);
    await maximize(win);
  }
  if (changed) await sessionStore()?.set({ [OPENED_KEY]: Object.fromEntries(known) }).catch(() => {});
  for (const tab of tabs) {
    if (tab.id == null || !isManagedOrigin(tab.url || tab.pendingUrl || '')) continue;
    const alone = tabs.every(other => other.windowId !== tab.windowId || other.id === tab.id);
    if (!alone) {
      await maximize(await browser.windows.create({ tabId: tab.id, focused: false, state: 'normal' }).catch(() => null));
      continue;
    }
    const win = await browser.windows.get(tab.windowId).catch(() => null);
    if (win && win.state !== 'maximized') await maximize(win);
  }
}

/**
 * Opens the managed URL of url's origin when an agent needs that site, and
 * returns the tab already there otherwise: a tab on the origin, or the tab
 * opened for it earlier that the site sent to its sign-in page (its url then
 * tells the agent the owner has to sign in). The window is brought forward
 * only when it is new, so the owner sees the page that needs them.
 * @returns {Promise<{tab?: chrome.tabs.Tab, opened?: boolean, error?: 'unmanaged'|'failed'}>}
 */
export function openManagedTab(url) {
  const run = () => openManagedTabOnce(url);
  const result = ensuring.then(run, run);
  ensuring = result.catch(() => {});
  return result;
}

async function openManagedTabOnce(url) {
  const origin = originOf(url);
  const target = origin && managed?.tabs.find(item => originOf(item) === origin);
  if (!target) return { error: 'unmanaged' };
  const tabs = await browser.tabs.query({});
  const existing = tabs.find(t => t.id != null && originOf(t.url || t.pendingUrl || '') === origin);
  if (existing) return { tab: existing, opened: false };
  const known = await readOpened();
  const redirected = tabs.find(t => t.id != null && t.id === known.get(origin));
  if (redirected) return { tab: redirected, opened: false };
  const win = await browser.windows.create({ url: target, focused: true, state: 'normal' }).catch(() => null);
  const tab = win?.tabs?.[0];
  if (tab?.id == null) return { error: 'failed' };
  known.set(origin, tab.id);
  await sessionStore()?.set({ [OPENED_KEY]: Object.fromEntries(known) }).catch(() => {});
  if (win.id != null) await browser.windows.update(win.id, { state: 'maximized' }).catch(() => {});
  return { tab, opened: true };
}

/**
 * Closes a tab this extension opened for an on-demand managed URL, when the
 * agent is done with a one-off read and the page need not stay. A page that is
 * operated continuously (mail, a feed) is simply never closed by its agent.
 * A tab the owner opened themselves, or one of a URL that is not on demand,
 * is refused, and so is a tab on a sign-in page, which the owner still needs.
 * @returns {Promise<{closed?: boolean, error?: 'unmanaged'}>}
 */
export function closeManagedTab(tabId) {
  const run = () => closeManagedTabOnce(tabId);
  const result = ensuring.then(run, run);
  ensuring = result.catch(() => {});
  return result;
}

async function closeManagedTabOnce(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  const origin = originOf(tab?.url || tab?.pendingUrl || '');
  const known = await readOpened();
  if (!tab || !managed?.onDemand.has(origin) || known.get(origin) !== tabId) return { error: 'unmanaged' };
  await browser.tabs.remove(tabId).catch(() => {});
  known.delete(origin);
  await sessionStore()?.set({ [OPENED_KEY]: Object.fromEntries(known) }).catch(() => {});
  return { closed: true };
}

/** How long after a managed document completes its injector must have reached us */
const INJECTION_GRACE = 5e3;
/** At most one replacement per origin in this period, so a broken site can't loop */
const REPLACE_INTERVAL = 10 * 60e3;
/** tabId -> documentId of the last top document whose injector asked for scripts */
const injectedDocs = new Map();
/** origin -> time of the last replacement */
const replacedAt = new Map();

/** Called by GetInjected for a top document. */
export function noteManagedInjection(tabId, documentId) {
  if (managed && documentId) injectedDocs.set(tabId, documentId);
}

export function forgetManagedTab(tabId) {
  injectedDocs.delete(tabId);
}

/**
 * A managed tab can load a document in which no extension content script gets a
 * working runtime (seen on a restored QQ Mail tab: reloads never recover it,
 * a new tab does). Such a document is replaced by a new tab on the same URL.
 */
export async function checkManagedInjection(tabId, documentId, isOpen) {
  if (!managed || !isOpen() || injectedDocs.get(tabId) === documentId) return false;
  const tab = await browser.tabs.get(tabId).catch(() => null);
  const url = tab?.url || '';
  if (!tab || !isManagedOrigin(url)) return false;
  const frame = await browser.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  if (frame?.documentId !== documentId) return false; // navigated on
  const origin = originOf(url);
  if (Date.now() - (replacedAt.get(origin) || 0) < REPLACE_INTERVAL) return false;
  replacedAt.set(origin, Date.now());
  const created = await browser.tabs.create({ url, active: false, windowId: tab.windowId, index: tab.index + 1 }).catch(() => {});
  if (created?.id != null) await noteManagedReplaced(created.id, tabId);
  await browser.tabs.remove(tabId).catch(() => {});
  return true;
}

/**
 * Replaces a managed tab by a new tab on its origin's managed URL, as an agent
 * asks for a document that no longer answers. A page whose main thread never
 * yields keeps its renderer on a reload (seen on a QQ Mail tab: one renderer at
 * 100 % CPU for a day, reloads never recovered it, a new tab did). Shares the
 * per-origin limit with the injection repair above, so the two cannot loop.
 * @returns {Promise<{tab?: chrome.tabs.Tab, error?: 'unmanaged'|'throttled'}>}
 */
export async function replaceManagedTab(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  const url = tab?.url || tab?.pendingUrl || '';
  if (!tab || !isManagedOrigin(url)) return { error: 'unmanaged' };
  const origin = originOf(url);
  if (Date.now() - (replacedAt.get(origin) || 0) < REPLACE_INTERVAL) return { error: 'throttled' };
  replacedAt.set(origin, Date.now());
  // The configured URL, not the hung document's own state, opens the new one.
  const target = managed.tabs.find(item => originOf(item) === origin) || url;
  const created = await browser.tabs.create({ url: target, active: true, windowId: tab.windowId, index: tab.index + 1 });
  if (created?.id != null) await noteManagedReplaced(created.id, tabId);
  await browser.tabs.remove(tabId).catch(() => {});
  return { tab: created };
}

/** Cross-document loads only: same-document navigations don't complete a new document. */
export function watchManagedInjection(isOpen) {
  browser.webNavigation?.onCompleted.addListener(({ tabId, frameId, documentId, url }) => {
    if (frameId || !documentId || !isManagedOrigin(url || '')) return;
    setTimeout(() => checkManagedInjection(tabId, documentId, isOpen).catch(() => {}), INJECTION_GRACE);
  });
}

/** For tests */
export function resetManagedInjection() {
  injectedDocs.clear();
  replacedAt.clear();
}
