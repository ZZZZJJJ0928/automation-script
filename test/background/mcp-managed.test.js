import {
  isManagedOrigin, loadManaged, resetManaged,
} from '@/background/utils/mcp-managed';

const file = {
  schema_version: 1,
  mcp: { port: 5678, token: 'a'.repeat(43) },
  grant_origins: ['https://mail.google.com', 'http://insecure.example', 'nonsense'],
  tabs: [{ url: 'https://mail.google.com/mail/u/0/#inbox' }, { url: 'https://other.example/' }],
};

afterEach(() => {
  delete global.fetch;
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
