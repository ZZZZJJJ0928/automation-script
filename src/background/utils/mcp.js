import { ErrorCode, createClient, ToolCallError } from '@violentmonkey/mcp-client';
import browser from '@/common/browser';
import { i18n, keepAlive } from '@/common';
import { extensionOptionsPage } from '@/common/safe-globals';
import { kMcpAutoConnect, kMcpAutoGrant } from '@/common/options-defaults';
import { getScriptRunAt } from '@/common/script';
import {
  getScriptById, getScripts, parseScript, removeScripts, updateScriptInfo,
} from './db';
import { addOwnCommands, addPublicCommands } from './init';
import { getOption, hookOptionsInit } from './options';
import { grantTab, hasGrant, listGrants, revokeTab } from './mcp-grants';
import {
  ensureManagedAlarm, ensureManagedTabs, forgetManagedTab, getManaged, grantManagedTabs, loadManaged, MANAGED_ALARM,
  closeManagedTab, isManagedOrigin, noteManagedReplaced, openManagedTab,
  replaceManagedTab, watchManagedInjection,
} from './mcp-managed';
import {
  addReport, beginCall, clearExecution, dropExecutionTab, failCall, getHandlers, getResults,
  assertDocument, registerHandlers, restoreDocument, settleCall, unregisterHandlers,
} from './mcp-execution';
import { clearFiles, dropFileTab, getFiles, getFileStorage, saveMcpFile } from './mcp-files';
import {
  addLogs, clear as clearObserved, dropTab, getLogs, getScripts as getTabScripts,
  isCapturing, reserveLoad, setActive,
} from './mcp-observe';
import { aliveScripts, getDefaultCustom, parseMeta, removedScripts } from './script';
import storage, { S_CODE } from './storage';
import { getTabUrl, injectableRe, tabsOnRemoved } from './tabs';
import { testScriptDetailed } from './tester';

const HOST = '127.0.0.1';
/** The local MCP server prints `http://127.0.0.1:<port>${MCP_CONNECT_PATH}?token=…`; see mcp/server.mjs */
const MCP_CONNECT_PATH = '/automation-script-connect';
/** Match pattern for the connect URL; a pattern without a port matches every port */
export const MCP_CONNECT_URL = `http://${HOST}${MCP_CONNECT_PATH}*`;

/** @type {{ port: number, token: string } | null} */
let pending = null;
let client = null;
let status = 'idle';
let current = null;
/** Storage key of the server remembered for auto-connect: { port, token } */
const SERVER_KEY = 'mcpServer';

const isAutoConnect = () => !!getOption(kMcpAutoConnect);
const isAutoGrant = () => !!getOption(kMcpAutoGrant);

/** Whether an agent may read this tab: the server is up and the user granted the tab */
const isObserving = tabId => status === 'open' && hasGrant(tabId);
const getObservedTab = src => {
  const tabId = src?.tab?.id;
  if (!isObserving(tabId)) throw new Error('Tab is not authorized for MCP');
  return tabId;
};

addOwnCommands({
  McpGetState: () => ({
    status,
    pending: pending && { port: pending.port },
    port: current?.port,
  }),
  McpApprove() {
    if (!pending) return;
    approve(pending);
    pending = null;
  },
  McpReject() {
    pending = null;
  },
  McpDisconnect() {
    // An explicit disconnect also forgets the server, or the next startup would reconnect
    forgetServer();
    client?.close();
    client = current = null;
    status = 'idle';
    dropGrants();
    clearObserved();
    clearExecution();
    clearFiles();
  },
  /** Open tabs and whether the agent may act on them, for the settings page */
  async McpGetTabs() {
    const tabs = await browser.tabs.query({});
    return tabs
    .filter(tab => injectableRe.test(getTabUrl(tab)))
    .map(({ id, title, url }) => ({
      tabId: id,
      title: title || '',
      url: url || '',
      granted: hasGrant(id),
      capturing: isCapturing(id),
    }));
  },
  /** Only possible while an agent is connected, a grant is useless without one */
  McpGrantTab(tabId) {
    if (status !== 'open') return false;
    grantTab(tabId);
    return true;
  },
  McpRevokeTab(tabId) {
    revokeTab(tabId);
    dropTab(tabId);
    dropExecutionTab(tabId);
    dropFileTab(tabId);
  },
});

/** Connects to an approved server and remembers it when auto-connect is on. */
function approve(server) {
  connect(server);
  if (isAutoConnect() && !getManaged()) storage.base.setOne(SERVER_KEY, server).catch(() => {});
}

function forgetServer() {
  return storage.base.remove(SERVER_KEY).catch(() => {});
}

/**
 * Grants every open web page while auto-grant is on. Documents that loaded before
 * the grant have no script channel until they reload (the agent can use tab_reload),
 * so they are not reloaded here: that could lose what the user typed.
 */
async function autoGrantTabs() {
  if (status !== 'open' || !isAutoGrant()) return;
  for (const tab of await browser.tabs.query({})) {
    if (tab.id >= 0 && injectableRe.test(getTabUrl(tab))) grantTab(tab.id);
  }
}

hookOptionsInit((changes, firstRun) => {
  if (firstRun) {
    // Startup, including an MV3 service worker restart: reconnect to the remembered server.
    loadManaged().then(async value => {
      if (value || client || !isAutoConnect()) return;
      const server = await storage.base.getOne(SERVER_KEY);
      if (!client && server?.port > 0 && server.token) connect(server);
    }).catch(() => {});
    return;
  }
  if (kMcpAutoGrant in changes && changes[kMcpAutoGrant]) autoGrantTabs().catch(() => {});
  if (kMcpAutoConnect in changes) {
    if (!changes[kMcpAutoConnect]) forgetServer();
    else if (current?.port && current.token && !getManaged()) {
      storage.base.setOne(SERVER_KEY, { port: current.port, token: current.token }).catch(() => {});
    }
  }
});

/** Forgets every grant, since no agent can act on those tabs anymore */
function dropGrants() {
  for (const tabId of listGrants()) {
    revokeTab(tabId);
    dropTab(tabId);
    dropExecutionTab(tabId);
    dropFileTab(tabId);
  }
}

tabsOnRemoved.addListener((tabId) => {
  revokeTab(tabId);
  dropTab(tabId);
  dropExecutionTab(tabId);
  dropFileTab(tabId);
});

/** Script calls, results and logs forwarded by authorized content scripts. */
addPublicCommands({
  McpRestoreDocument({ sessionId, pageId, scripts }, src) {
    const tabId = getObservedTab(src);
    if (src.documentLifecycle && src.documentLifecycle !== 'active') {
      throw new Error('Only an active document can restore its MCP channel');
    }
    if (Array.isArray(scripts)) {
      scripts = scripts.filter(s => {
        const script = getScriptById(s?.id);
        return script && !script.config.removed && script.config.enabled;
      });
    }
    return { token: restoreDocument(tabId, src.frameId || 0, { sessionId, pageId, scripts }) };
  },
  McpRegister({ id, token, handlers }, src) {
    const tabId = getObservedTab(src);
    getAliveScript(id);
    return registerHandlers(tabId, src.frameId || 0, token, id, handlers);
  },
  McpUnregister({ id, token, names }, src) {
    return unregisterHandlers(getObservedTab(src), src.frameId || 0, token, id, names);
  },
  McpReport(data, src) {
    const tabId = getObservedTab(src);
    getAliveScript(data.id);
    return addReport(tabId, src.frameId || 0, data.token, data);
  },
  McpReturn(data, src) {
    const tabId = getObservedTab(src);
    getAliveScript(data.id);
    return settleCall(tabId, src.frameId || 0, data.token, data);
  },
  McpSaveFile(data, src) {
    const tabId = src?.tab?.id;
    const frameId = src?.frameId || 0;
    // Rechecked when the download starts and ends, as access may be revoked meanwhile.
    return saveMcpFile(tabId, frameId, data, () => {
      getObservedTab(src);
      if (!getAliveScript(data.id).config.enabled) throw new Error('Script is disabled');
      assertDocument(tabId, frameId, data.token);
    });
  },
  ScriptLog({ entries, dropped }, src) {
    const tabId = src?.tab?.id;
    if (tabId == null || !entries?.length && !dropped) return;
    if (!isObserving(tabId)) return;
    addLogs(tabId, entries, dropped);
  },
});

/** Called when the user navigates to the connect URL. */
export function requestMcpConnection(url) {
  url = new URL(url);
  if (url.protocol !== 'http:' || url.hostname !== HOST || url.pathname !== MCP_CONNECT_PATH) return false;
  const port = +url.port;
  const token = url.searchParams.get('token');
  if (!(port > 0 && port < 65536) || !token) return false;
  pending = { port, token };
  if (isAutoConnect()) {
    approve(pending);
    pending = null;
  }
  return true;
}

export function openMcpAuthorization(tabId) {
  return browser.tabs.update(tabId, { url: `${extensionOptionsPage}#settings/mcp` });
}

function connect({ port, token }) {
  client?.close();
  current = { port, token };
  client = createClient({
    host: HOST,
    port,
    token,
    info: { name: 'Automation Script', version: __.VM_VER },
  });
  registerTools(client);
  client.on('status', (s) => {
    status = s;
    // Observe pages from the moment a connection is attempted so a blip doesn't lose data
    setActive(s === 'open' || s === 'connecting');
    if (s === 'closed') {
      dropGrants();
      clearObserved();
      clearExecution();
      clearFiles();
    }
    if (s === 'open') autoGrantTabs().catch(() => {});
    if (s === 'open' && getManaged()) {
      ensureManagedAlarm();
      grantManagedTabs(hasGrant, grantTab).then(ensureManagedTabs).catch(() => {});
    }
  });
  client.connect();
}

// An operator-installed build connects without approval and keeps its mail
// tabs granted and open; see mcp-managed.js.
function repairManaged() {
  return loadManaged().then(value => {
    if (value && status === 'open') return grantManagedTabs(hasGrant, grantTab).then(ensureManagedTabs);
  }).catch(() => {});
}
loadManaged().then(value => {
  if (!value) return;
  if (!client) connect({ port: value.port, token: value.token });
  ensureManagedAlarm();
});
// Registered synchronously so an alarm can wake the worker into a listener.
globalThis.chrome?.alarms?.onAlarm.addListener(({ name }) => {
  if (name === MANAGED_ALARM) repairManaged();
});
if (!globalThis.chrome?.alarms) setInterval(repairManaged, 60e3);
tabsOnRemoved.addListener((tabId) => {
  forgetManagedTab(tabId);
  setTimeout(repairManaged, 3000);
});
watchManagedInjection(() => status === 'open');
browser.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
  noteManagedReplaced(addedTabId, removedTabId).catch(() => {});
  setTimeout(repairManaged, 1000);
});

function getAliveScript(id) {
  const script = getScriptById(id);
  if (!script || script.config.removed) {
    throw new ToolCallError(ErrorCode.NotFound, `Script ${id} not found`);
  }
  return script;
}

function toSummary({ props, meta, config }) {
  return {
    id: props.id,
    name: meta.name,
    namespace: meta.namespace || undefined,
    version: meta.version || undefined,
    enabled: !!config.enabled,
    matches: meta.match || [],
  };
}

function registerTools(c) {
  c.handle('file_storage', () => getFileStorage());
  // Convert validation failures into protocol errors while keeping script failures
  // as structured execution results (with a callId the caller can query).
  const handleExecution = (name, fn) => c.handle(name, async (params) => {
    await getGrantedTab(params.tabId);
    try { return await fn(params); } catch (e) {
      throw new ToolCallError(e.code || ErrorCode.Internal, e.message || String(e));
    }
  });
  handleExecution('script_handlers', ({ tabId }) => getHandlers(tabId));
  handleExecution('script_results', ({ tabId, ...opts }) => getResults(tabId, opts));
  handleExecution('script_files', ({ tabId, ...opts }) => getFiles(tabId, opts));
  handleExecution('script_call', async ({ tabId, wait = true, ...opts }) => {
    const script = getAliveScript(opts.scriptId);
    if (!script.config.enabled) throw new ToolCallError(ErrorCode.Denied, 'Script is disabled');
    if (typeof wait !== 'boolean') throw new ToolCallError(ErrorCode.InvalidParams, 'wait must be boolean');
    const call = beginCall(tabId, opts);
    if (call.isNew) {
      // With wait=false nothing else may keep the worker alive until the call settles.
      if (__.MV3) keepAlive(call.promise);
      // Do not await transport delivery: the call timeout also covers a missing receiver.
      Promise.resolve().then(() => browser.tabs.sendMessage(tabId, { cmd: 'McpCall', data: call.message }, {
        frameId: call.result.frameId,
      })).then((accepted) => {
        if (!accepted) failCall(tabId, call.result.callId, 'Script document is no longer available');
      }, e => failCall(tabId, call.result.callId, e.message || e));
    }
    return { result: wait ? await call.promise : call.result };
  });
  c.handle('scripts_list', ({ query }) => {
    const q = query?.toLocaleLowerCase();
    return {
      scripts: getScripts()
      .filter(s => !q || (s.custom.name || s.meta.name || '').toLocaleLowerCase().includes(q))
      .map(toSummary),
    };
  });

  c.handle('scripts_get', async ({ id }) => {
    const script = getAliveScript(id);
    return { script: { ...toSummary(script), code: await storage[S_CODE].getOne(id) } };
  });

  c.handle('scripts_write', async ({ code, id, enabled }) => {
    if (id) getAliveScript(id);
    let result;
    try {
      result = await parseScript({
        code,
        id,
        message: '',
        bumpDate: true,
        reloadTab: true,
        ...enabled != null && { config: { enabled: enabled ? 1 : 0 } },
      });
    } catch (e) {
      throw new ToolCallError(ErrorCode.InvalidParams, String(e?.message || e));
    }
    return {
      script: toSummary(getScriptById(result.where.id)),
      created: !!result.isNew,
    };
  });

  c.handle('scripts_set_enabled', async ({ id, enabled }) => {
    const script = getAliveScript(id);
    await updateScriptInfo(id, {
      config: { enabled: enabled ? 1 : 0 },
      props: { lastModified: Date.now() },
    });
    return { script: toSummary(script) };
  });

  c.handle('scripts_delete', async ({ id }) => {
    getAliveScript(id);
    await markRemoved(id);
    await removeScripts([id]);
    return { id };
  });

  c.handle('tabs_list', async () => {
    const tabs = [];
    for (const tabId of listGrants()) {
      const tab = await getTab(tabId);
      if (tab) tabs.push({ tabId, url: getTabUrl(tab), title: tab.title || '' });
      else revokeTab(tabId); // the tab is gone, the grant died with it
    }
    return { tabs };
  });

  c.handle('tab_scripts', async ({ tabId }) => {
    const tab = await getGrantedTab(tabId);
    const { loadId, url, scripts } = getTabScripts(tabId);
    return { url: url || getTabUrl(tab), loadId, scripts: scripts.map(toTabScript) };
  });

  c.handle('tab_reload', async ({ tabId }) => {
    const tab = await getGrantedTab(tabId);
    // Reserve the id of the document this reload will create, before it exists
    const loadId = reserveLoad(tabId);
    await browser.tabs.reload(tabId);
    return { tabId, url: getTabUrl(tab), loadId };
  });

  c.handle('tab_replace', async ({ tabId }) => {
    await getGrantedTab(tabId);
    const { tab, error } = await replaceManagedTab(tabId);
    if (error === 'unmanaged') throw new ToolCallError(ErrorCode.Denied, `Tab ${tabId} is not a managed tab`);
    if (error === 'throttled') throw new ToolCallError(ErrorCode.Denied, `Tab ${tabId} was replaced too recently`);
    // The new document is granted when its injector asks, as any managed tab.
    return { tabId: tab.id, url: tab.pendingUrl || tab.url || '' };
  });

  c.handle('tab_open', async ({ url }) => {
    const { tab, opened, error } = await openManagedTab(url);
    if (error === 'unmanaged') throw new ToolCallError(ErrorCode.Denied, 'The URL is not on a managed origin');
    if (error) throw new ToolCallError(ErrorCode.Internal, 'The managed tab could not be opened');
    // A managed document is granted when its injector asks; one the site sent
    // to its sign-in page is on another origin and stays ungranted.
    const tabUrl = tab.url || tab.pendingUrl || '';
    return { tabId: tab.id, url: tabUrl, opened, granted: hasGrant(tab.id), managed: isManagedOrigin(tabUrl) };
  });

  c.handle('tab_close', async ({ tabId }) => {
    await getGrantedTab(tabId);
    const { error } = await closeManagedTab(tabId);
    if (error) throw new ToolCallError(ErrorCode.Denied, `Tab ${tabId} was not opened on demand`);
    return { tabId, closed: true };
  });

  c.handle('script_logs', ({ tabId, ...opts }) => {
    requireGrant(tabId);
    return getLogs(tabId, opts);
  });

  c.handle('scripts_test_match', ({ code, url }) => {
    try {
      new URL(url);
    } catch {
      throw new ToolCallError(ErrorCode.InvalidParams, `Invalid URL: ${url}`);
    }
    const meta = parseMeta(code);
    if (!meta) {
      throw new ToolCallError(ErrorCode.InvalidParams,
        `${i18n('msgInvalidScript')}\n${i18n('labelNoName')}`);
    }
    return testScriptDetailed(url, { meta, custom: getDefaultCustom() });
  });
}

/** @returns {Promise<chrome.tabs.Tab>} */
async function getTab(tabId) {
  return browser.tabs.get(tabId).catch(() => null);
}

function requireGrant(tabId) {
  if (!hasGrant(tabId)) {
    throw new ToolCallError(ErrorCode.Denied, `Tab ${tabId} is not granted to the agent`);
  }
}

async function getGrantedTab(tabId) {
  requireGrant(tabId);
  const tab = await getTab(tabId);
  if (!tab) throw new ToolCallError(ErrorCode.NotFound, `Tab ${tabId} not found`);
  return tab;
}

/** Fills in what the injection record doesn't know, e.g. for a script that ran unrecorded */
function toTabScript(record) {
  let { name, version, runAt } = record;
  if (!name || !runAt) {
    const script = getScriptById(record.id);
    name ||= script?.meta.name;
    version ||= script?.meta.version;
    runAt ||= script && getScriptRunAt(script);
  }
  const { id, frameId, error, codeHash } = record;
  return {
    id,
    name: name || '',
    version: version || undefined,
    runAt: runAt ? `document-${runAt}` : '',
    frameId,
    status: record.status,
    ...error && { error },
    ...codeHash && { codeHash },
  };
}

async function markRemoved(id) {
  await updateScriptInfo(id, { config: { removed: 1 }, props: { lastModified: Date.now() } });
  const i = aliveScripts.findIndex(s => s.props.id === id);
  if (i >= 0) removedScripts.push(...aliveScripts.splice(i, 1));
}
