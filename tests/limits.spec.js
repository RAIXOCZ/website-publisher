// @ts-check
// The :4320 test server runs with SITE_MAX_MB=1, ACCOUNT_MAX_MB=2 and MAX_UPLOAD_MB=2.
const { test, expect } = require('./test');
const { HEADERS, FIXTURES, unique, createAccount, signIn, signInAsAdmin } = require('./helpers');

const BASE = 'http://localhost:4320';
test.use({ baseURL: BASE });

const KB = 1024;
const cs = { 'Accept-Language': 'cs' };
// A site of roughly `kb` kilobytes (random bytes, so nothing compresses them away).
const siteOf = (kb) => ({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.concat([Buffer.from('<h1>big</h1><!--'), require('crypto').randomBytes(kb * KB)]) });

async function tokenFor(playwright) {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  await createAccount(ctx);
  const { token } = await (await ctx.post('/api/me/tokens', { headers: HEADERS, data: { name: 'limits' } })).json();
  await ctx.dispose();
  return { Authorization: `Bearer ${token}`, ...cs };
}

test('one site can have at most SITE_MAX_MB', async ({ request, playwright }) => {
  const auth = await tokenFor(playwright);
  const res = await request.post('/api/sites', { headers: auth, multipart: { name: unique('big'), f: siteOf(1100) } });
  expect(res.status()).toBe(413);
  expect((await res.json()).error).toMatch(/^Web má 1\.\d MB, jeden web může mít nejvýše 1 MB\.$/);
  // Previews and uploads waiting for an e-mail confirmation are limited too.
  const preview = await request.post('/api/sites', { headers: { ...HEADERS, ...cs }, multipart: { preview: '1', f: siteOf(1100) } });
  expect(preview.status()).toBe(413);
  const pending = await request.post('/api/sites', {
    headers: { ...HEADERS, ...cs },
    multipart: { name: unique('p'), email: `${unique('v')}@example.com`, firstName: 'Alena', lastName: 'Bártová', f: siteOf(1100) },
  });
  expect(pending.status()).toBe(413);
});

test('all sites of an account together can have at most ACCOUNT_MAX_MB; deleted sites do not count', async ({ request, playwright }) => {
  const auth = await tokenFor(playwright); // the account already has a tiny first site
  const names = [unique('a'), unique('b'), unique('c')];
  for (const name of names.slice(0, 2)) {
    expect((await request.post('/api/sites', { headers: auth, multipart: { name, f: siteOf(900) } })).status()).toBe(200);
  }
  const full = await request.post('/api/sites', { headers: auth, multipart: { name: names[2], f: siteOf(900) } });
  expect(full.status()).toBe(413);
  expect((await full.json()).error).toMatch(/^Na účtu už máte 1\.\d MB z 2 MB\./);

  // Replacing a site only counts the difference.
  const replaced = await request.post('/api/sites', { headers: auth, multipart: { name: names[0], overwrite: '1', f: siteOf(950) } });
  expect(replaced.status()).toBe(200);

  await request.post(`/api/sites/${names[1]}/delete`, { headers: auth, data: {} });
  expect((await request.post('/api/sites', { headers: auth, multipart: { name: names[2], f: siteOf(900) } })).status()).toBe(200);
});

test('the account page shows how much of the limit the sites use', async ({ page, request }) => {
  await signIn(page);
  const { token } = await (await page.request.post('/api/me/tokens', { headers: HEADERS, data: { name: 'fill' } })).json();
  const own = { Authorization: `Bearer ${token}` };
  for (const name of [unique('f1'), unique('f2')]) {
    expect((await request.post('/api/sites', { headers: own, multipart: { name, f: siteOf(900) } })).status()).toBe(200);
  }
  await page.goto('/ucet');
  await expect(page.locator('#usage-text')).toHaveText(/^1\.\d MB z 2\.0 MB$/);
  const width = await page.locator('#usage-bar').evaluate((el) => parseFloat(el.style.width));
  expect(width).toBeGreaterThan(80);
  await expect(page.locator('#usage-bar')).toHaveClass(/full/);
});

test('the admin account has no account limit and sees the total storage', async ({ page }) => {
  await signInAsAdmin(page, BASE);
  await page.goto('/ucet');
  await expect(page.locator('#usage-text')).toContainText('bez limitu');
  await expect(page.locator('.usage .meter')).toBeHidden();
  await page.goto('/admin');
  await expect(page.locator('#storage-text')).toContainText(/ \/ 20 GB, moje weby [\d.,]+ [kMG]?B \(mimo limit\)$/);
});

test('a new preview deletes the previous one right away', async ({ page, request, playwright }) => {
  // Signed-in: one preview per account.
  const auth = await tokenFor(playwright);
  const first = await (await request.post('/api/sites', { headers: auth, multipart: { preview: '1', f: siteOf(1) } })).json();
  expect((await request.get(first.preview.url)).status()).toBe(200);
  const second = await (await request.post('/api/sites', { headers: auth, multipart: { preview: '1', f: siteOf(1) } })).json();
  expect((await request.get(first.preview.url)).status()).toBe(404);
  expect((await request.get(second.preview.url)).status()).toBe(200);

  // In the browser without an account, the page replaces its own previous preview.
  await page.goto('http://localhost:4317/');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#pick-folder').click()]);
  await chooser.setFiles(FIXTURES.site);
  await page.locator('#preview').click();
  await expect(page.locator('#preview-open')).toHaveAttribute('href', /preview-/);
  const old = await page.locator('#preview-open').getAttribute('href');
  await page.locator('#preview').click();
  await expect(page.locator('#preview-open')).not.toHaveAttribute('href', old || '');
  const fresh = await page.locator('#preview-open').getAttribute('href');
  expect((await request.get(old || '')).status()).toBe(404);
  expect((await request.get(fresh || '')).status()).toBe(200);
});

test('preview-… names are reserved for previews: not for publishing nor renaming', async ({ request, playwright }) => {
  const auth = await tokenFor(playwright);
  for (const name of ['preview-abc123', 'preview-x', 'preview']) {
    const res = await request.post('/api/sites', { headers: auth, multipart: { name, f: siteOf(1) } });
    expect(res.status(), name).toBe(400);
    expect((await res.json()).error, name).toContain('rezervovaný');
  }
  const name = unique('ren');
  await request.post('/api/sites', { headers: auth, multipart: { name, f: siteOf(1) } });
  const rename = await request.post(`/api/sites/${name}/rename`, { headers: auth, data: { name: 'preview-abc123' } });
  expect(rename.status()).toBe(400);
});

test('the admin account has no site limit; a big upload goes in parts', async ({ page, playwright }) => {
  await signInAsAdmin(page, BASE);
  const config = await (await page.request.get('/api/config')).json();
  expect(config.unlimited).toBe(true);
  expect(config.partBytes).toBeLessThan(2 * 1024 * KB);
  expect((await (await page.request.get('/api/whoami')).json()).usage.siteLimit).toBeNull();

  // 3.5 MB in one file (sent in pieces) and a few small files: more than the
  // 1 MB site limit and the 2 MB a single request may carry.
  const crypto = require('crypto');
  const big = crypto.randomBytes(3584 * KB);
  const files = [
    { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Big admin site</h1>') },
    { name: 'big.bin', mimeType: 'application/octet-stream', buffer: big },
    ...[1, 2, 3].map((i) => ({ name: `small-${i}.bin`, mimeType: 'application/octet-stream', buffer: crypto.randomBytes(700 * KB) })),
  ];
  const parts = [];
  page.on('request', (r) => r.url().includes('/api/uploads') && parts.push(r.url()));
  await page.goto('/');
  await expect(page.locator('.dropzone .hint')).toHaveText('nebo soubory či .zip, bez limitu velikosti');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#pick-files').click()]);
  await chooser.setFiles(files);
  await expect(page.locator('#site-limit')).toHaveText('bez limitu velikosti');
  const name = unique('admin-big');
  await page.locator('#name').fill(name);
  await page.locator('#publish').click();
  await expect(page.locator('#result')).toBeVisible({ timeout: 20_000 });

  expect(parts.filter((u) => u.includes('append=1')).length).toBeGreaterThanOrEqual(2);
  const served = await (await page.request.get(`/${name}/big.bin`)).body();
  expect(crypto.createHash('sha256').update(served).digest('hex')).toBe(crypto.createHash('sha256').update(big).digest('hex'));
  expect((await page.request.get(`/${name}/small-3.bin`)).status()).toBe(200);

  // Nobody else can use the admin's upload.
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  await createAccount(ctx);
  const { id } = await (await page.request.post('/api/uploads', { headers: HEADERS })).json();
  const stolen = await ctx.post('/api/sites', { headers: HEADERS, multipart: { name: unique('x'), upload: id } });
  expect(stolen.status()).toBe(404);
  await ctx.dispose();
  // A later piece needs the beginning of its file.
  const orphan = await page.request.post(`/api/uploads/${id}?append=1`, { headers: HEADERS, multipart: { p: 'x.bin', f: { name: 'x.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('x') } } });
  expect(orphan.status()).toBe(400);
});

test('an upload an agent fills with curl expires UPLOAD_IDLE_SECONDS after its last request', async ({ request, playwright }) => {
  const auth = await tokenFor(playwright);
  const call = async (name, args = {}) =>
    (await (await request.post('/mcp', { headers: auth, data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  const { upload_id: id, url, expiresAfterIdleSeconds } = (await call('start_upload')).structuredContent;
  expect(expiresAfterIdleSeconds).toBe(2);
  // Requests keep it alive.
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    expect((await request.put(`${url}/f${i}.txt`, { data: Buffer.from('x') })).status()).toBe(200);
  }
  await new Promise((r) => setTimeout(r, 2500));
  expect((await request.get(url)).status()).toBe(404);
  const late = await call('publish_site', { name: unique('late'), upload_id: id });
  expect(late.isError).toBe(true);
  expect(late.content[0].text).toContain('vypršelo');
});

test('the admin account has no limit over MCP either', async ({ page }) => {
  await signInAsAdmin(page, BASE);
  const { token } = await (await page.request.post('/api/me/tokens', { headers: HEADERS, data: { name: unique('admin-mcp') } })).json();
  const auth = { Authorization: `Bearer ${token}` };
  const call = async (name, args = {}) =>
    (await (await page.request.post('/mcp', { headers: auth, data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })).json()).result;
  const started = await call('start_upload');
  expect(started.structuredContent.unlimited).toBe(true);
  expect(started.content[0].text).toContain('Limits: none for this account');
  const { upload_id: id, url } = started.structuredContent;
  // 3 MB: over the 1 MB site limit, the 2 MB account limit and what one request may carry.
  const crypto = require('crypto');
  for (const name of ['a.bin', 'b.bin']) expect((await page.request.put(`${url}/${name}`, { data: crypto.randomBytes(1536 * KB) })).status()).toBe(200);
  const name = unique('admin-mcp');
  const published = await call('publish_site', { name, upload_id: id, files: [{ path: 'index.html', content: '<h1>Admin</h1>' }] });
  expect(published.isError, published.content[0].text).toBe(false);
  expect((await page.request.get(`/${name}/b.bin`)).status()).toBe(200);
  // Files given inline count against no limit either.
  const inline = await call('publish_site', { name: unique('admin-inline'), files: [{ path: 'index.html', content: crypto.randomBytes(1200 * KB).toString('base64'), encoding: 'base64' }] });
  expect(inline.isError, inline.content[0].text).toBe(false);
});
