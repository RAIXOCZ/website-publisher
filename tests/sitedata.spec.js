// @ts-check
// Stored data of the admin account's sites: anyone who opens the site reads
// and writes it; other accounts' sites have none.
const { test, expect } = require('./test');
const { HEADERS, unique, signInAsAdmin, createAccount } = require('./helpers');

const PAGE = `<!doctype html><meta charset="utf-8"><title>Toggles</title>
<label><input type="checkbox" id="light" data-store="light"> Light</label>
<label><input type="checkbox" id="heat" data-store="heat"> Heat</label>
<script src="http://localhost:4317/data.js" data-bind></script>`;

test('toggles on an admin site are saved for everyone, over the API too', async ({ page, browser, request, playwright }) => {
  await signInAsAdmin(page);
  const name = unique('toggles');
  const res = await page.request.post('/api/sites', { headers: HEADERS, multipart: { name, f: { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from(PAGE) } } });
  expect(res.status(), await res.text()).toBe(200);

  // A visitor without an account clicks a toggle; another one sees it on.
  const visitor = await browser.newContext();
  const one = await visitor.newPage();
  await one.goto(`/${name}/`);
  await expect(one.locator('#light')).toBeEnabled();
  const saved = one.waitForResponse((r) => r.url().includes('/data/light') && r.request().method() === 'PUT');
  await one.locator('#light').check();
  expect((await saved).status()).toBe(200);
  const other = await (await browser.newContext()).newPage();
  await other.goto(`/${name}/`);
  await expect(other.locator('#light')).toBeChecked();
  await expect(other.locator('#heat')).not.toBeChecked();
  await visitor.close();

  // The same with curl: any JSON value, several at once, delete.
  const api = `/api/sites/${name}/data`;
  expect((await request.put(`${api}/count`, { data: { value: { n: 5 } } })).status()).toBe(200);
  expect(await (await request.get(`${api}/count`)).json()).toMatchObject({ key: 'count', value: { n: 5 } });
  const many = await request.patch(api, { data: { heat: true, count: null } });
  expect((await many.json()).data).toEqual({ heat: true, light: true });
  expect((await request.delete(`${api}/heat`)).status()).toBe(200);
  expect((await (await request.get(api)).json()).data).toEqual({ light: true });
  expect((await request.get(`${api}/heat`)).status()).toBe(404);

  // Bad keys and values, and pages of other websites.
  expect((await request.put(`${api}/a b`, { data: { value: 1 } })).status()).toBe(400);
  expect((await request.put(`${api}/x`, { data: {} })).status()).toBe(400);
  expect((await request.put(`${api}/big`, { data: { value: 'x'.repeat(70 * 1024) } })).status()).toBe(413);
  expect((await request.put(`${api}/x`, { headers: { Origin: 'https://evil.example' }, data: { value: 1 } })).status()).toBe(403);
  // Reading works from anywhere.
  expect((await request.get(api, { headers: { Origin: 'https://evil.example' } })).headers()['access-control-allow-origin']).toBe('*');

  // A site of another account has no stored data.
  const ctx = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const { site } = await createAccount(ctx);
  await ctx.dispose();
  expect((await request.get(`/api/sites/${site}/data`)).status()).toBe(404);
  expect((await request.put(`/api/sites/${site}/data/x`, { data: { value: 1 } })).status()).toBe(404);
});
