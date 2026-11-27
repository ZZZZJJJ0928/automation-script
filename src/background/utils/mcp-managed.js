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
 *   "tabs": [{"url": "https://mail.google.com/mail/u/0/#inbox"}]
 * }
 */
import browser from '@/common/browser';

/** @type {{port:number, token:string, origins:Set<string>, tabs:string[]} | null} */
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
  const tabs = (value.tabs || []).map(t => t?.url).filter(url => origins.has(originOf(url)));
  return { port, token, origins, tabs };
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

/** Opens one background tab per managed URL whose origin has none. */
export async function ensureManagedTabs() {
  if (!managed?.tabs.length) return;
  const tabs = await browser.tabs.query({});
  const open = new Set(tabs.map(t => originOf(t.url || t.pendingUrl || '')));
  for (const url of managed.tabs) {
    if (open.has(originOf(url))) continue;
    open.add(originOf(url));
    await browser.tabs.create({ url, active: false }).catch(() => {});
  }
}
