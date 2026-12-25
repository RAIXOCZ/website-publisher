// @ts-check
// Uploads in parts: bigger sites go in several requests, a failed request is
// sent again, and a part sent again replaces itself instead of doubling.
const crypto = require('crypto');
const { test, expect, request: playwrightRequest } = require('@playwright/test');
const { HEADERS, unique, signIn, createAccount } = require('./helpers');

const BASE = 'http://localhost:4317';
const MB = 1024 * 1024;
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const binary = (name, buffer) => ({ name, mimeType: 'application/octet-stream', buffer });

test('a bigger site goes in parts, and a part that fails on the way is sent again', async ({ page }) => {
  await signIn(page);
  const { partBytes } = await (await page.request.get('/api/config')).json();
  expect(partBytes).toBeGreaterThan(0);
  const big = crypto.randomBytes(partBytes + 512 * 1024); // two pieces
  const parts = [];
  let dropped = 0;
  // The first try of the second piece never arrives (a dropped connection).
  await page.route('**/api/uploads/**', (route) => {
    const url = route.request().url();
    parts.push(url);
    if (url.includes('append=1') && !dropped) {
      dropped++;
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  await page.goto('/');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#pick-files').click()]);
  await chooser.setFiles([{ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Big</h1>') }, binary('big.bin', big)]);
  const name = unique('parts');
  await page.locator('#name').fill(name);
  await page.locator('#publish').click();
  await expect(page.locator('#result')).toBeVisible({ timeout: 30_000 });

  expect(dropped).toBe(1);
  const appends = parts.filter((u) => u.includes('append=1'));
  expect(appends).toHaveLength(2); // the dropped one and its second try
  expect(appends[0]).toContain(`offset=${partBytes}`);
  expect(sha(await (await page.request.get(`/${name}/big.bin`)).body())).toBe(sha(big));
});

test('a piece sent twice is written once; others cannot use the upload', async ({ page }) => {
  await signIn(page);
  const { id } = await (await page.request.post('/api/uploads', { headers: HEADERS })).json();
  const send = (query, text) =>
    page.request.post(`/api/uploads/${id}${query}`, { headers: HEADERS, multipart: { p: 'data/x.txt', f: binary('x.txt', Buffer.from(text)) } });
  expect((await send('', 'aaaa')).status()).toBe(200);
  expect((await send('?append=1&offset=4', 'bbbb')).status()).toBe(200);
  expect((await send('?append=1&offset=4', 'bbbb')).status()).toBe(200); // sent again
  // A piece that would leave a gap is refused.
  expect((await send('?append=1&offset=99', 'cccc')).status()).toBe(400);

  // Another account can't add to it or publish it.
  const other = await playwrightRequest.newContext({ baseURL: BASE });
  await createAccount(other);
  expect((await other.post(`/api/uploads/${id}`, { headers: HEADERS, multipart: { p: 'y.txt', f: binary('y.txt', Buffer.from('y')) } })).status()).toBe(404);
  expect((await other.post('/api/sites', { headers: HEADERS, multipart: { name: unique('steal'), upload: id } })).status()).toBe(404);
  // Nor can it send raw files to it: that is only for uploads an agent started.
  expect((await other.put(`/api/uploads/${id}/files/y.txt`, { data: Buffer.from('y') })).status()).toBe(404);
  await other.dispose();

  await page.request.post(`/api/uploads/${id}`, { headers: HEADERS, multipart: { p: 'index.html', f: binary('index.html', Buffer.from('<h1>x</h1>')) } });
  const name = unique('twice');
  const res = await page.request.post('/api/sites', { headers: HEADERS, multipart: { name, upload: id } });
  expect(res.status(), await res.text()).toBe(200);
  expect(await (await page.request.get(`/${name}/data/x.txt`)).text()).toBe('aaaabbbb');
  // Used up.
  expect((await page.request.post('/api/sites', { headers: HEADERS, multipart: { name: unique('again'), upload: id } })).status()).toBe(404);
});

test('an upload holds at most one site worth of data', async ({ page }) => {
  await signIn(page);
  const { id, maxBytes } = await (await page.request.post('/api/uploads', { headers: HEADERS })).json();
  expect(maxBytes).toBe(50 * MB);
  const res = await page.request.post(`/api/uploads/${id}`, { headers: HEADERS, multipart: { p: 'big.bin', f: binary('big.bin', Buffer.alloc(maxBytes + 1)) } });
  expect(res.status()).toBe(413);
});
