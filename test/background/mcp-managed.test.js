import browser from '@/common/browser';
import {
  checkManagedInjection, ensureManagedTabs, grantManagedTabs, isManagedOrigin, loadManaged,
  closeManagedTab, noteManagedInjection, noteManagedReplaced, openManagedTab, replaceManagedTab, resetManaged, resetManagedInjection,
} from '@/background/utils/mcp-managed';

const file = {
  schema_version: 1,
  mcp: { port: 5678, token: 'a'.repeat(43) },
  grant_origins: ['https://mail.google.com', 'http://insecure.example', 'nonsense'],
  tabs: [{ url: 'https://mail.google.com/mail/u/0/#inbox' }, { url: 'https://other.example/' }],
};

afterEach(() => {
  delete global.fetch;
  delete browser.tabs.query;
  delete browser.tabs.reload;
  delete browser.tabs.create;
  delete browser.windows.create;
  delete browser.windows.get;
  delete browser.windows.update;
  delete browser.tabs.get;
  delete browser.tabs.remove;
  delete browser.webNavigation;
  resetManaged();
  resetManagedInjection();
});

test('managed file grants only its https origins', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => file }));
  const value = await loadManaged();
  expect(value.port).toBe(5678);
  expect(value.tabs).toEqual(['https://mail.google.com/mail/u/0/#inbox']);
  expect(isManagedOrigin('https://mail.google.com/mail/u/0/')).toBe(true);
  expect(isManagedOrigin('http://insecure.example/')).toBe(false);
  expect(isManagedOrigin('https://mail.google.com.evil.example/')).toBe(false);
});

test('missing or invalid file keeps upstream behaviour', async () => {
  global.fetch = jest.fn(async () => ({ ok: false }));
  expect(await loadManaged()).toBe(null);
  resetManaged();
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ ...file, mcp: { port: 0, token: 'x' } }) }));
  expect(await loadManaged()).toBe(null);
  expect(isManagedOrigin('https://mail.google.com/')).toBe(false);
});

test('repair grants managed tabs, reloads only complete ones and reopens a missing tab', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => file }));
  await loadManaged();
  const tabs = [
    { id: 1, url: 'https://mail.google.com/mail/u/0/', status: 'complete' },
    { id: 2, url: 'https://mail.google.com/mail/u/1/', status: 'loading' },
    { id: 3, url: 'https://mail.google.com/mail/u/2/', status: 'complete' },
    { id: 4, url: 'https://other.example/', status: 'complete' },
  ];
  browser.tabs.query = jest.fn(async () => tabs);
  browser.tabs.reload = jest.fn(async () => {});
  browser.windows.create = jest.fn(async options => ({ id: 100 + (options.tabId ?? 0) }));
  browser.windows.get = jest.fn(async id => ({ id, state: id === 9 ? 'minimized' : 'normal' }));
  browser.windows.update = jest.fn(async () => ({}));
  const granted = new Set([3]);
  await grantManagedTabs(id => granted.has(id), id => granted.add(id));
  expect([...granted].sort()).toEqual([1, 2, 3]);
  expect(browser.tabs.reload.mock.calls).toEqual([[1]]);
  // Tabs 1-4 share window 7: each managed tab moves into a window of its own.
  for (const tab of tabs) tab.windowId = 7;
  await ensureManagedTabs();
  expect(browser.windows.create.mock.calls).toEqual([1, 2, 3].map(tabId => [{ tabId, focused: false, state: 'normal' }]));
  expect(browser.windows.update.mock.calls).toEqual([101, 102, 103].map(id => [id, { state: 'maximized' }]));
  // A managed tab alone in a minimized window is maximized, not moved.
  browser.windows.create.mockClear();
  browser.windows.update.mockClear();
  browser.tabs.query = jest.fn(async () => [{ ...tabs[0], windowId: 9 }]);
  await ensureManagedTabs();
  expect(browser.windows.create).not.toHaveBeenCalled();
  expect(browser.windows.update.mock.calls).toEqual([[9, { state: 'maximized' }]]);
  // A managed URL without a tab gets a window.
  browser.tabs.query = jest.fn(async () => tabs.slice(3));
  await ensureManagedTabs();
  expect(browser.windows.create.mock.calls).toEqual([[{ url: 'https://mail.google.com/mail/u/0/#inbox', focused: false, state: 'normal' }]]);
});

test('a managed URL that left its origin for a sign-in page is not opened again', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => file }));
  await loadManaged();
  // Signed out: the opened tab ends on the sign-in origin, so the managed origin stays without a tab.
  let tabs = [];
  browser.tabs.query = jest.fn(async () => tabs);
  browser.windows.create = jest.fn(async () => ({ id: 50, tabs: [{ id: 8 }] }));
  browser.windows.update = jest.fn(async () => ({}));
  await ensureManagedTabs();
  expect(browser.windows.create).toHaveBeenCalledTimes(1);
  tabs = [{ id: 8, url: 'https://accounts.google.com/signin', windowId: 50 }];
  await Promise.all([ensureManagedTabs(), ensureManagedTabs()]);
  expect(browser.windows.create).toHaveBeenCalledTimes(1);
  // Closing that tab lets the next repair open the managed URL again.
  tabs = [];
  await ensureManagedTabs();
  expect(browser.windows.create).toHaveBeenCalledTimes(2);
});

test('a managed document without an injector is replaced once', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => file }));
  await loadManaged();
  const tab = { id: 5, url: 'https://mail.google.com/mail/u/0/', windowId: 1, index: 2 };
  browser.tabs.get = jest.fn(async () => tab);
  browser.tabs.create = jest.fn(async () => ({}));
  browser.tabs.remove = jest.fn(async () => {});
  browser.webNavigation = { getFrame: jest.fn(async () => ({ documentId: 'doc-b' })) };
  const open = () => true;
  noteManagedInjection(5, 'doc-a');
  expect(await checkManagedInjection(5, 'doc-a', open)).toBe(false); // injected
  expect(await checkManagedInjection(5, 'doc-old', open)).toBe(false); // navigated on
  expect(await checkManagedInjection(5, 'doc-b', () => false)).toBe(false); // not connected
  expect(await checkManagedInjection(5, 'doc-b', open)).toBe(true);
  expect(browser.tabs.create.mock.calls).toEqual([[{ url: tab.url, active: false, windowId: 1, index: 3 }]]);
  expect(browser.tabs.remove.mock.calls).toEqual([[5]]);
  expect(await checkManagedInjection(5, 'doc-b', open)).toBe(false); // rate limited
});

test('a hung managed tab is replaced by its managed URL, once per interval', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => file }));
  await loadManaged();
  const tab = { id: 5, url: 'https://mail.google.com/mail/u/0/#search/x', windowId: 1, index: 0 };
  browser.tabs.get = jest.fn(async id => (id === 5 ? tab : { id, url: 'https://other.example/', windowId: 2, index: 0 }));
  browser.tabs.create = jest.fn(async opts => ({ id: 9, pendingUrl: opts.url }));
  browser.tabs.remove = jest.fn(async () => {});
  expect(await replaceManagedTab(6)).toEqual({ error: 'unmanaged' });
  expect(await replaceManagedTab(5)).toEqual({ tab: { id: 9, pendingUrl: 'https://mail.google.com/mail/u/0/#inbox' } });
  expect(browser.tabs.create.mock.calls).toEqual([[{ url: 'https://mail.google.com/mail/u/0/#inbox', active: true, windowId: 1, index: 1 }]]);
  expect(browser.tabs.remove.mock.calls).toEqual([[5]]);
  expect(await replaceManagedTab(5)).toEqual({ error: 'throttled' });
  expect(browser.tabs.create).toHaveBeenCalledTimes(1);
});

const shops = {
  ...file,
  grant_origins: ['https://mail.google.com', 'https://www.jd.com'],
  tabs: [{ url: 'https://mail.google.com/mail/u/0/#inbox' }, { url: 'https://www.jd.com/', open: 'on_demand' }],
};

test('an on-demand managed URL is opened only when an agent asks for it', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => shops }));
  await loadManaged();
  const tabs = [];
  browser.tabs.query = jest.fn(async () => tabs);
  browser.windows.update = jest.fn(async () => {});
  browser.windows.create = jest.fn(async ({ url }) => {
    const tab = { id: 40 + tabs.length, url, windowId: 400 + tabs.length };
    tabs.push(tab);
    return { id: tab.windowId, tabs: [tab] };
  });
  browser.windows.get = jest.fn(async id => ({ id, state: 'maximized' }));
  await ensureManagedTabs();
  await ensureManagedTabs();
  expect(browser.windows.create.mock.calls.map(([o]) => o.url)).toEqual(['https://mail.google.com/mail/u/0/#inbox']);

  expect(await openManagedTab('https://evil.example/')).toEqual({ error: 'unmanaged' });
  const first = await openManagedTab('https://www.jd.com/search?q=1');
  expect(first).toMatchObject({ opened: true, tab: { url: 'https://www.jd.com/' } });
  expect(browser.windows.create).toHaveBeenLastCalledWith({ url: 'https://www.jd.com/', focused: true, state: 'normal' });
  expect(await openManagedTab('https://www.jd.com/')).toMatchObject({ opened: false, tab: { id: first.tab.id } });

  // The site sent the tab to its sign-in page: the same tab is returned, not a second window.
  first.tab.url = 'https://passport.jd.com/new/login.aspx';
  expect(await openManagedTab('https://www.jd.com/')).toMatchObject({ opened: false, tab: { id: first.tab.id, url: 'https://passport.jd.com/new/login.aspx' } });
  await ensureManagedTabs();
  expect(browser.windows.create).toHaveBeenCalledTimes(2);
});

test('only a tab opened on demand is closed after a one-off read', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => shops }));
  await loadManaged();
  const tabs = [{ id: 1, url: 'https://mail.google.com/mail/u/0/', windowId: 1 }];
  browser.tabs.query = jest.fn(async () => tabs);
  browser.tabs.get = jest.fn(async id => tabs.find(t => t.id === id) || Promise.reject(new Error('gone')));
  browser.tabs.remove = jest.fn(async id => { tabs.splice(tabs.findIndex(t => t.id === id), 1); });
  browser.windows.update = jest.fn(async () => {});
  browser.windows.create = jest.fn(async ({ url }) => {
    const tab = { id: 50, url, windowId: 500 };
    tabs.push(tab);
    return { id: 500, tabs: [tab] };
  });
  const { tab } = await openManagedTab('https://www.jd.com/');
  expect(await closeManagedTab(1)).toEqual({ error: 'unmanaged' }); // a page that stays
  expect(await closeManagedTab(99)).toEqual({ error: 'unmanaged' });
  tab.url = 'https://passport.jd.com/new/login.aspx';
  expect(await closeManagedTab(tab.id)).toEqual({ error: 'unmanaged' }); // the owner is signing in
  tab.url = 'https://www.jd.com/';
  expect(await closeManagedTab(tab.id)).toEqual({ closed: true });
  expect(browser.tabs.remove).toHaveBeenCalledWith(50);
  // Closed, not lost: the next need opens it again.
  expect(await openManagedTab('https://www.jd.com/')).toMatchObject({ opened: true });
});

test('an on-demand tab that got a new id is still the one opened on demand', async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => shops }));
  await loadManaged();
  const tabs = [];
  browser.tabs.query = jest.fn(async () => tabs);
  browser.tabs.get = jest.fn(async id => tabs.find(t => t.id === id) || Promise.reject(new Error('gone')));
  browser.tabs.remove = jest.fn(async id => { tabs.splice(tabs.findIndex(t => t.id === id), 1); });
  browser.tabs.create = jest.fn(async ({ url }) => {
    const tab = { id: 61, url, windowId: 600, index: 1 };
    tabs.push(tab);
    return tab;
  });
  browser.windows.update = jest.fn(async () => {});
  browser.windows.create = jest.fn(async ({ url }) => {
    const tab = { id: 60, url, windowId: 600, index: 0 };
    tabs.push(tab);
    return { id: 600, tabs: [tab] };
  });
  browser.webNavigation = { getFrame: jest.fn(async () => ({ documentId: 'doc-1' })) };
  await openManagedTab('https://www.jd.com/');
  // Seen on Chromium 159: the injection repair replaced the freshly opened tab.
  expect(await checkManagedInjection(60, 'doc-1', () => true)).toBe(true);
  expect(tabs.map(t => t.id)).toEqual([61]);
  expect(await closeManagedTab(61)).toEqual({ closed: true });
  // The browser swapping a tab (prerender) is followed the same way.
  const { tab } = await openManagedTab('https://www.jd.com/');
  tab.id = 62;
  await noteManagedReplaced(62, 60);
  expect(await closeManagedTab(62)).toEqual({ closed: true });
});
