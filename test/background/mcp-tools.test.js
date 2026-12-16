import { createClient } from '@violentmonkey/mcp-client';
import browser from '@/common/browser';
import { keepAlive } from '@/common';
import { commands } from '@/background/utils/init';
import { getScriptById } from '@/background/utils/db';
import { requestMcpConnection } from '@/background/utils/mcp';
import { startDocument } from '@/background/utils/mcp-execution';
import { hasGrant } from '@/background/utils/mcp-grants';
import { setTestOptions } from '@/background/utils/options';
import storage from '@/background/utils/storage';

jest.mock('@violentmonkey/mcp-client', () => ({
  createClient: jest.fn(),
  ErrorCode: { Denied: 403, NotFound: 404, InvalidParams: 400, Internal: 500 },
  ToolCallError: class extends Error {
    constructor(code, message) { super(message); this.code = code; }
  },
}), { virtual: true }); // upstream only exposes an ESM import condition
jest.mock('@/common', () => ({ ...jest.requireActual('@/common'), keepAlive: jest.fn() }));
jest.mock('@/background/utils/init', () => {
  const handlers = {};
  return {
    commands: handlers,
    addOwnCommands: obj => Object.assign(handlers, obj),
    addPublicCommands: obj => Object.assign(handlers, obj),
  };
});
jest.mock('@/background/utils/db', () => ({
  getScriptById: jest.fn(id => ({ props: { id }, config: { enabled: 1 } })),
}));
jest.mock('@/background/utils/tabs', () => ({
  tabsOnRemoved: { addListener: jest.fn() },
  getTabUrl: tab => tab.url,
  injectableRe: /^https?:/,
}));
jest.mock('@/background/utils/script', () => ({}));
jest.mock('@/background/utils/storage', () => {
  const data = {};
  return {
    __esModule: true,
    default: {
      base: {
        data,
        getOne: async key => data[key],
        setOne: async (key, value) => { data[key] = value; },
        remove: async (key) => { delete data[key]; },
      },
    },
  };
});
jest.mock('@/background/utils/options', () => {
  const values = {};
  const hooks = [];
  const defaults = jest.requireActual('@/common/options-defaults').default;
  return {
    values,
    getOption: key => values[key] ?? defaults[key],
    hookOptionsInit: (cb) => { hooks.push(cb); },
    /** Sets options as the settings page would and fires the hooks */
    setTestOptions(changes) {
      Object.assign(values, changes);
      for (const cb of hooks) cb(changes);
    },
  };
});
jest.mock('@/background/utils/tester', () => ({}));

let tools;
let mcp;
let token;
const sender = { tab: { id: 7 }, frameId: 0 };
const sum = { name: 'sum', description: 'Echoes params', schema: '{"type":"object"}' };
const call = opts => tools.script_call({ tabId: 7, scriptId: 1, handler: 'sum', ...opts });

beforeEach(() => {
  tools = {};
  let onStatus;
  createClient.mockReturnValue({
    handle: (name, fn) => { tools[name] = fn; },
    on: (event, fn) => { onStatus = fn; },
    connect: () => onStatus('open'),
    close: () => onStatus('closed'),
  });
  browser.tabs.get = jest.fn(async id => ({ id, url: 'https://example.com/' }));
  browser.tabs.sendMessage = jest.fn(async (tabId, { data: { id, token: t, args } }) => {
    commands.McpReturn({ id, callId: args.callId, token: t, json: JSON.stringify(args.params) }, sender);
    return true;
  });
  requestMcpConnection('http://127.0.0.1:5678/automation-script-connect?token=test');
  commands.McpApprove();
  commands.McpGrantTab(7);
  mcp = startDocument(7, 0);
  ({ token } = mcp);
  commands.McpRegister({ id: 1, token, handlers: [sum] }, sender);
});
afterEach(() => {
  commands.McpDisconnect();
  setTestOptions({ mcpAutoConnect: false, mcpAutoGrant: false });
});

test('a connect link needs approval unless auto-connect is on, which also remembers the server', async () => {
  commands.McpDisconnect();
  requestMcpConnection('http://127.0.0.1:5679/automation-script-connect?token=first');
  expect(commands.McpGetState()).toMatchObject({ status: 'idle', pending: { port: 5679 } });
  commands.McpReject();

  setTestOptions({ mcpAutoConnect: true });
  requestMcpConnection('http://127.0.0.1:5679/automation-script-connect?token=second');
  expect(commands.McpGetState()).toMatchObject({ status: 'open', pending: null, port: 5679 });
  await Promise.resolve();
  expect(storage.base.data.mcpServer).toEqual({ port: 5679, token: 'second' });

  commands.McpDisconnect();
  await Promise.resolve();
  expect(storage.base.data.mcpServer).toBeUndefined();
});

test('turning auto-connect off forgets the remembered server', async () => {
  setTestOptions({ mcpAutoConnect: true });
  await Promise.resolve();
  expect(storage.base.data.mcpServer).toEqual({ port: 5678, token: 'test' });
  setTestOptions({ mcpAutoConnect: false });
  await Promise.resolve();
  expect(storage.base.data.mcpServer).toBeUndefined();
});

test('auto-grant grants every open web page once connected, and not other tabs', async () => {
  browser.tabs.query = jest.fn(async () => [
    { id: 11, url: 'https://a.example/' },
    { id: 12, url: 'http://b.example/page' },
    { id: 13, url: 'chrome://settings/' },
  ]);
  commands.McpDisconnect();
  setTestOptions({ mcpAutoGrant: true });
  requestMcpConnection('http://127.0.0.1:5678/automation-script-connect?token=test');
  commands.McpApprove();
  await new Promise(r => setTimeout(r));
  expect([11, 12, 13].map(hasGrant)).toEqual([true, true, false]);
  const { tabs } = await tools.tabs_list();
  expect(tabs.map(t => t.tabId).sort()).toEqual([11, 12]);
});

test('enabling auto-grant while connected grants the open pages', async () => {
  browser.tabs.query = jest.fn(async () => [{ id: 21, url: 'https://c.example/' }]);
  expect(hasGrant(21)).toBe(false);
  setTestOptions({ mcpAutoGrant: true });
  await new Promise(r => setTimeout(r));
  expect(hasGrant(21)).toBe(true);
});

test('only the loopback Automation Script connect URL starts an authorization', () => {
  for (const url of [
    'https://violentmonkey.github.io/mcp_connect.html?port=5678&token=test',
    'http://127.0.0.1:5678/other?token=test',
    'http://localhost:5678/automation-script-connect?token=test',
    'http://127.0.0.1:5678/automation-script-connect',
    'http://127.0.0.1/automation-script-connect?token=test',
  ]) expect(requestMcpConnection(url)).toBe(false);
  expect(requestMcpConnection('http://127.0.0.1:5678/automation-script-connect?token=test')).toBe(true);
});

test('tool call dispatches to the named handler and returns the matching structured result', async () => {
  const { result } = await call({ params: { rows: [0, false] } });
  expect(result).toMatchObject({
    kind: 'call', status: 'completed', scriptId: 1, handler: 'sum', value: { rows: [0, false] },
  });
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(7, {
    cmd: 'McpCall',
    data: { id: 1, token, args: { callId: result.callId, handler: 'sum', params: { rows: [0, false] } } },
  }, { frameId: 0 });
  expect(await tools.script_results({ tabId: 7, callId: result.callId }))
  .toMatchObject({ entries: [result] });
  expect(await tools.script_handlers({ tabId: 7 })).toEqual({
    scripts: [{
      scriptId: 1,
      frameId: 0,
      handlers: [{ name: 'sum', description: 'Echoes params', inputSchema: { type: 'object' } }],
    }],
  });
});

test('reports and unregistering go through the authorized channel', async () => {
  const { result } = await call({});
  expect(commands.McpReport({ id: 1, token, callId: result.callId, json: '"later"' }, sender)).toBe(true);
  expect(commands.McpReport({ id: 1, token, json: '"event"' }, sender)).toBe(true);
  const { entries } = await tools.script_results({ tabId: 7, scriptId: 1 });
  expect(entries.map(e => [e.kind, e.callId, e.value])).toEqual([
    ['call', result.callId, null], ['report', result.callId, 'later'], ['report', undefined, 'event'],
  ]);
  commands.McpUnregister({ id: 1, token, names: ['sum'] }, sender);
  expect(await tools.script_handlers({ tabId: 7 })).toEqual({ scripts: [] });
  await expect(call({})).rejects.toMatchObject({ code: 404 });
});

test('wait=false returns immediately and repeated IDs do not dispatch again', async () => {
  browser.tabs.sendMessage.mockResolvedValue(true);
  const args = { callId: 'queued', wait: false };
  expect((await call(args)).result.status).toBe('pending');
  expect((await call(args)).result.status).toBe('pending');
  expect(browser.tabs.sendMessage).toHaveBeenCalledTimes(1);
  commands.McpReturn({ id: 1, token, callId: 'queued', json: 'false' }, sender);
  expect((await call({ ...args, wait: true })).result.value).toBe(false);
});

test('MV3 keeps the worker alive while a new call is pending', async () => {
  browser.tabs.sendMessage.mockResolvedValue(true);
  __.MV3 = true;
  try {
    await call({ callId: 'kept', wait: false });
    await call({ callId: 'kept', wait: false });
  } finally {
    delete __.MV3;
  }
  expect(keepAlive).toHaveBeenCalledTimes(1);
  expect(keepAlive).toHaveBeenCalledWith(expect.any(Promise));
});

test('authorization gates calls and reads, and revocation clears results', async () => {
  await expect(tools.script_call({ tabId: 8, scriptId: 1, handler: 'sum' })).rejects.toMatchObject({ code: 403 });
  await call({});
  commands.McpRevokeTab(7);
  await expect(tools.script_results({ tabId: 7 })).rejects.toMatchObject({ code: 403 });
  expect(() => commands.McpReport({ id: 1, token, json: '1' }, sender)).toThrow(/not authorized/);
  expect(() => commands.McpRegister({ id: 1, token, handlers: [sum] }, sender)).toThrow(/not authorized/);
  commands.McpGrantTab(7);
  expect((await tools.script_results({ tabId: 7 })).entries).toEqual([]);
});

test('delivery failures complete the call instead of hanging', async () => {
  browser.tabs.sendMessage.mockRejectedValue(new Error('Receiving end does not exist'));
  const { result } = await call({});
  expect(result).toMatchObject({ status: 'failed', error: 'Receiving end does not exist' });
});

test('a handler can save a file whose metadata is then queryable through MCP', async () => {
  browser.downloads = {
    download: jest.fn(async () => 42),
    search: jest.fn(async () => [{
      id: 42, state: 'complete', filename: '/Downloads/automation-script/report.txt', fileSize: 5,
    }]),
    cancel: jest.fn(async () => {}),
    onChanged: { addListener: jest.fn(), removeListener: jest.fn() },
    onErased: { addListener: jest.fn(), removeListener: jest.fn() },
  };
  browser.tabs.sendMessage.mockImplementation(async (tabId, { data: { id, token: t, args } }) => {
    const file = await commands.McpSaveFile({
      id, token: t, name: 'report.txt', dataUrl: 'data:text/plain;base64,aGVsbG8=',
    }, sender);
    commands.McpReturn({ id, token: t, callId: args.callId, json: JSON.stringify(file) }, sender);
    return true;
  });
  const { result } = await call({});
  expect(result).toMatchObject({
    status: 'completed', value: { fileId: expect.any(String), path: '/Downloads/automation-script/report.txt', size: 5 },
  });
  expect(await tools.script_files({ tabId: 7, fileId: result.value.fileId })).toEqual({ files: [result.value] });
  await expect(tools.script_files({ tabId: 8 })).rejects.toMatchObject({ code: 403 });
  expect(() => commands.McpSaveFile({ id: 1, token: 'stale' }, sender)).toThrow(/different document/);
  commands.McpRevokeTab(7);
  expect(() => commands.McpSaveFile({ id: 1, token }, sender)).toThrow(/not authorized/);
  commands.McpGrantTab(7);
  expect(await tools.script_files({ tabId: 7 })).toEqual({ files: [] });
});

test('file storage configuration is available without granting a tab and contains no script or file data', async () => {
  commands.McpRevokeTab(7);
  expect(await tools.file_storage({})).toEqual({ directory: 'automation-script', downloadDirectory: null });
});

test('restored pages can be called and cannot revive revoked or inactive channels', async () => {
  const data = { sessionId: mcp.sessionId, pageId: mcp.pageId, scripts: [{ id: 1, handlers: [sum] }] };
  startDocument(7, 0);
  expect(() => commands.McpRestoreDocument(data, { ...sender, documentLifecycle: 'cached' }))
  .toThrow(/active document/);
  const restored = commands.McpRestoreDocument(data, { ...sender, documentLifecycle: 'active' });
  expect(restored.token).not.toBe(token);
  const { result } = await call({ params: 'restored' });
  expect(result).toMatchObject({ status: 'completed', value: 'restored' });
  expect(() => commands.McpReport({ id: 1, token, json: '0' }, sender)).toThrow(/different document/);

  commands.McpRevokeTab(7);
  expect(() => commands.McpRestoreDocument(data, sender)).toThrow(/not authorized/);
  commands.McpGrantTab(7);
  startDocument(7, 0);
  expect(() => commands.McpRestoreDocument(data, sender)).toThrow(/authorization changed/);
});

test('restoration skips disabled/deleted handlers without blocking other scripts', async () => {
  startDocument(7, 0);
  getScriptById.mockReturnValueOnce({ config: { enabled: 1 } })
  .mockReturnValueOnce({ config: { enabled: 0 } })
  .mockReturnValueOnce({ config: { removed: 1 } })
  .mockReturnValueOnce(undefined);
  commands.McpRestoreDocument({
    sessionId: mcp.sessionId,
    pageId: mcp.pageId,
    scripts: [1, 2, 3, 4].map(id => ({ id, handlers: [sum] })),
  }, sender);
  expect((await tools.script_handlers({ tabId: 7 })).scripts.map(s => s.scriptId)).toEqual([1]);
});

test('tab_replace is refused for a tab outside the managed origins', async () => {
  await expect(tools.tab_replace({ tabId: 7 })).rejects.toMatchObject({ code: 403 });
  await expect(tools.tab_replace({ tabId: 8 })).rejects.toMatchObject({ code: 403 }); // not granted
});
