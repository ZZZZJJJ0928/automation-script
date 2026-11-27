import browser from '@/common/browser';
import {
  ensureManagedTabs, grantManagedTabs, isManagedOrigin, loadManaged, resetManaged,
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
  resetManaged();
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
  browser.tabs.create = jest.fn(async () => {});
  const granted = new Set([3]);
  await grantManagedTabs(id => granted.has(id), id => granted.add(id));
  expect([...granted].sort()).toEqual([1, 2, 3]);
  expect(browser.tabs.reload.mock.calls).toEqual([[1]]);
  await ensureManagedTabs();
  expect(browser.tabs.create).not.toHaveBeenCalled();
  browser.tabs.query = jest.fn(async () => tabs.slice(3));
  await ensureManagedTabs();
  expect(browser.tabs.create.mock.calls).toEqual([[{ url: 'https://mail.google.com/mail/u/0/#inbox', active: false }]]);
});
