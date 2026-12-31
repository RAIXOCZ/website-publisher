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

test('a site password: the lock page, a link with fp_password, the data behind it, kept on update', async ({ page, browser, playwright }) => {
  await signInAsAdmin(page);
  const name = unique('locked');
  const publish = (html) =>
    page.request.post('/api/sites', { headers: HEADERS, multipart: { name, overwrite: '1', f: { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from(html) } } });
  expect((await publish(PAGE)).status()).toBe(200);
  const { items } = await (await page.request.get(`/api/admin/sites?q=${name}`)).json();
  const id = items.find((s) => s.name === name).id;

  // A random password, and a link with it.
  const set = await (await page.request.post(`/api/admin/sites/${id}/lock`, { headers: HEADERS, data: { random: true } })).json();
  expect(set.password).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  expect(set.url).toBe(`http://localhost:4317/${name}/?fp_password=${set.password}`);
  const listed = (await (await page.request.get(`/api/admin/sites?q=${name}`)).json()).items.find((s) => s.name === name);
  expect(listed).toMatchObject({ locked: true, lockUrl: set.url });

  // Without it: the lock page, at every address, and no data.
  const anon = await playwright.request.newContext({ baseURL: 'http://localhost:4317', extraHTTPHeaders: { 'Accept-Language': 'cs' } });
  const locked = await anon.get(`/${name}/`);
  expect(locked.status()).toBe(401);
  expect(await locked.text()).toContain('Web je chráněný heslem');
  expect((await anon.get(`/${name}/index.html`)).status()).toBe(401);
  expect((await anon.get(`/${name}/.freepages/data`)).status()).toBe(401);
  expect((await anon.get(`/api/sites/${name}/data`)).status()).toBe(401);
  expect((await anon.put(`/api/sites/${name}/data/x`, { data: { value: 1 } })).status()).toBe(401);
  // With the password in a header (scripts).
  expect((await anon.get(`/api/sites/${name}/data`, { headers: { 'X-Site-Password': set.password } })).status()).toBe(200);
  // A wrong password in the form.
  const wrong = await anon.post(`/${name}/.freepages/unlock`, { form: { password: 'nope-nope', next: `/${name}/` }, maxRedirects: 0 });
  expect(wrong.status()).toBe(401);
  expect(await wrong.text()).toContain('Heslo nesouhlasí.');

  // The link: sets the cookie and opens the address without the password.
  const viaLink = await anon.get(`/${name}/?fp_password=${set.password}&x=1`, { maxRedirects: 0 });
  expect(viaLink.status()).toBe(303);
  expect(viaLink.headers().location).toBe(`/${name}/?x=1`);
  const open = await anon.get(`/${name}/`);
  expect(open.status()).toBe(200);
  expect(open.headers()['cache-control']).toBe('private, no-store');
  expect((await anon.get(`/${name}/.freepages/data`)).status()).toBe(200);

  // In a browser: the form, then the toggles save behind the password.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto(`/${name}/`);
  await visitor.locator('input[name=password]').fill(set.password);
  await visitor.locator('form.lock button').click();
  await expect(visitor.locator('#heat')).toBeVisible();
  const saved = visitor.waitForResponse((r) => r.url().includes('/.freepages/data/heat') && r.request().method() === 'PUT');
  await visitor.locator('#heat').check();
  expect((await saved).status()).toBe(200);
  expect((await (await anon.get(`/${name}/.freepages/data`)).json()).data).toEqual({ heat: true });

  // Publishing new files keeps the password; a new password logs everyone out.
  expect((await publish(PAGE.replace('Toggles', 'Toggles 2'))).status()).toBe(200);
  expect((await (await playwright.request.newContext({ baseURL: 'http://localhost:4317' })).get(`/${name}/`)).status()).toBe(401);
  expect((await anon.get(`/${name}/`)).status()).toBe(200);
  const own = await (await page.request.post(`/api/admin/sites/${id}/lock`, { headers: HEADERS, data: { password: 'nove heslo' } })).json();
  expect(own.url).toBe(`http://localhost:4317/${name}/?fp_password=nove%20heslo`);
  expect((await anon.get(`/${name}/`)).status()).toBe(401);
  expect((await page.request.post(`/api/admin/sites/${id}/lock`, { headers: HEADERS, data: { password: 'abc' } })).status()).toBe(400);

  // Removed: open for everyone again.
  await page.request.post(`/api/admin/sites/${id}/lock`, { headers: HEADERS, data: { password: null } });
  expect((await anon.get(`/${name}/`)).status()).toBe(200);
  await anon.dispose();

  // Only sites of the admin account.
  const ctx = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const { site } = await createAccount(ctx);
  await ctx.dispose();
  const other = (await (await page.request.get(`/api/admin/sites?q=${site}`)).json()).items.find((s) => s.name === site);
  expect((await page.request.post(`/api/admin/sites/${other.id}/lock`, { headers: HEADERS, data: { random: true } })).status()).toBe(400);
});
