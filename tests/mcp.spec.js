// @ts-check
const { test, expect, request: playwrightRequest } = require('@playwright/test');
const { HEADERS, unique, createAccount } = require('./helpers');

const BASE = 'http://localhost:4317';

// A fresh account with an API token, and a function that calls the MCP server with it.
async function mcpClient() {
  const ctx = await playwrightRequest.newContext({ baseURL: BASE });
  await createAccount(ctx);
  const { token } = await (await ctx.post('/api/me/tokens', { headers: HEADERS, data: { name: 'mcp' } })).json();
  await ctx.dispose();
  const client = await playwrightRequest.newContext({ baseURL: BASE });
  let id = 0;
  const rpc = async (method, params) => {
    const res = await client.post('/mcp', { headers: { Authorization: `Bearer ${token}` }, data: { jsonrpc: '2.0', id: ++id, method, params } });
    expect(res.status()).toBe(200);
    return res.json();
  };
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  return { rpc, call, client, token };
}

test('MCP: initialize and list tools', async () => {
  const { rpc, client, token } = await mcpClient();
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  expect(init.result.protocolVersion).toBe('2025-06-18');
  expect(init.result.serverInfo.name).toBe('freepages.dev');
  expect(init.result.capabilities.tools).toBeTruthy();
  // get_account tells who is signed in; GET /api/whoami does the same over HTTP.
  const account = (await rpc('tools/call', { name: 'get_account', arguments: {} })).result;
  expect(account.content[0].text).toMatch(/^Signed in as \S+@\S+ .*with the API key "/);
  expect(account.structuredContent.signedInWith).toBe('apiKey');
  const whoami = await (await client.get('/api/whoami', { headers: { Authorization: `Bearer ${token}` } })).json();
  expect(whoami.email).toBe(account.structuredContent.email);
  expect(whoami.apiKey.prefix).toBe(token.slice(0, 10));
  expect(whoami.usage.siteLimit).toBeGreaterThan(0);
  expect((await client.get('/api/whoami')).status()).toBe(401);
  // The app shows the server with the freepages.dev icon.
  const latest = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  expect(latest.result.protocolVersion).toBe('2025-11-25');
  const { icons, websiteUrl } = latest.result.serverInfo;
  expect(websiteUrl).toBe('http://localhost:4317');
  expect(icons.map((i) => i.mimeType)).toEqual(['image/svg+xml', 'image/png', 'image/png']);
  for (const icon of icons) {
    const res = await client.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
    expect(res.headers()['content-type']).toContain(icon.mimeType);
  }

  const note = await client.post('/mcp', { headers: { Authorization: `Bearer ${token}` }, data: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  expect(note.status()).toBe(202);

  const { result } = await rpc('tools/list', {});
  expect(result.tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(['get_account', 'list_sites', 'list_files', 'read_file', 'publish_site', 'create_preview', 'start_upload', 'rename_site', 'delete_site', 'get_visits']),
  );
  expect((await rpc('nope', {})).error.code).toBe(-32601);
});

test('MCP: publish, read, update, rename and delete a site', async ({ request }) => {
  const { call } = await mcpClient();
  const name = unique('mcp');
  const files = [
    { path: 'index.html', content: '<h1>From MCP</h1>' },
    { path: 'css/style.css', content: 'h1 { color: teal }' },
    { path: 'img/dot.gif', content: 'R0lGODlhAQABAAAAACw=', encoding: 'base64' },
  ];
  const published = await call('publish_site', { name, files });
  expect(published.isError).toBe(false);
  expect(published.structuredContent.name).toBe(name);
  expect(await (await request.get(`/${name}/`)).text()).toContain('From MCP');

  const again = await call('publish_site', { name, files });
  expect(again.isError).toBe(true);
  expect(again.content[0].text).toContain('replace=true');

  const list = await call('list_sites');
  expect(list.structuredContent.sites.map((s) => s.name)).toContain(name);
  expect((await call('list_files', { site: name })).structuredContent.files.map((f) => f.path)).toEqual(['css/style.css', 'img/dot.gif', 'index.html']);
  expect((await call('read_file', { site: name, path: 'css/style.css' })).content[0].text).toBe('h1 { color: teal }');
  expect((await call('read_file', { site: name, path: 'img/dot.gif' })).content[0].text).toContain('binary');

  // Only index.html changes; the other files stay.
  const updated = await call('publish_site', { name, replace: true, keep_other_files: true, files: [{ path: 'index.html', content: '<h1>Updated</h1>' }] });
  expect(updated.content[0].text).toContain('Updated');
  expect(await (await request.get(`/${name}/`)).text()).toContain('Updated');
  expect((await request.get(`/${name}/css/style.css`)).status()).toBe(200);

  // Without keep_other_files the site is exactly the given files.
  await call('publish_site', { name, replace: true, files: [{ path: 'index.html', content: '<h1>Only</h1>' }] });
  expect((await request.get(`/${name}/css/style.css`)).status()).toBe(404);

  const renamed = unique('mcp');
  expect((await call('rename_site', { site: name, new_name: renamed })).structuredContent.name).toBe(renamed);
  expect((await call('get_visits', { site: renamed, range: '24h' })).structuredContent.unit).toBe('hour');

  expect((await call('delete_site', { site: renamed })).isError).toBe(false);
  expect((await request.get(`/${renamed}/`)).status()).toBe(404);
});

test('MCP: a preview, and no access to sites of other accounts', async ({ request }) => {
  const owner = await mcpClient();
  const other = await mcpClient();
  const name = unique('mcp');
  await owner.call('publish_site', { name, files: [{ path: 'index.html', content: '<h1>Mine</h1>' }] });

  for (const [tool, args] of [['read_file', { site: name, path: 'index.html' }], ['delete_site', { site: name }], ['rename_site', { site: name, new_name: unique('x') }]]) {
    const result = await other.call(tool, args);
    expect(result.isError, tool).toBe(true);
  }
  const replace = await other.call('publish_site', { name, replace: true, files: [{ path: 'index.html', content: 'x' }] });
  expect(replace.isError).toBe(true);
  expect(await (await request.get(`/${name}/`)).text()).toContain('Mine');

  const preview = await owner.call('create_preview', { files: [{ path: 'index.html', content: '<h1>Preview</h1>' }] });
  expect(preview.structuredContent.url).toContain('preview-');
});

test('MCP: requires an API token and refuses foreign browser origins', async ({ request }) => {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const none = await request.post('/mcp', { data: body });
  expect(none.status()).toBe(401);
  expect(none.headers()['www-authenticate']).toContain('Bearer');
  expect((await request.post('/mcp', { headers: { Authorization: 'Bearer nope' }, data: body })).status()).toBe(401);

  const { token } = await mcpClient();
  const foreign = await request.post('/mcp', { headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' }, data: body });
  expect(foreign.status()).toBe(403);
  expect((await request.get('/mcp')).status()).toBe(405);
});

test('the account page links to the guide for API keys', async ({ page }) => {
  const { signIn } = require('./helpers');
  await signIn(page);
  await page.goto('/ucet#api-klice');
  await expect(page.locator('#api-klice h2')).toHaveText('API klíče');
  await expect(page.locator('#cli-how')).toHaveAttribute('href', '/docs#cs-api-klice');
  await page.goto('/docs');
  await expect(page.locator('#cs-api-klice')).toHaveText('API klíče');
  await expect(page.locator('[data-lang=cs] .mcp-url').first()).toHaveText('http://localhost:4317/mcp');
});

test('MCP and the API refuse bad files with a clear message, not a server error', async ({ request }) => {
  const { call, token } = await mcpClient();
  const longName = `${'a'.repeat(300)}.html`;
  const cases = [
    [[{ path: longName, content: 'x' }], /too long.*255 bytes/],
    [[{ path: `${'d/'.repeat(600)}index.html`, content: 'x' }], /too long/],
    [[{ path: 'index.html', content: 'not base64!!', encoding: 'base64' }], /not valid base64/],
    [[{ path: '', content: 'x' }], /has no path/],
  ];
  for (const [files, message] of cases) {
    const result = await call('publish_site', { name: unique('bad'), files });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
    expect(result.content[0].text).not.toMatch(/server error/i);
  }
  // Valid base64 (with or without padding) still works.
  const ok = await call('publish_site', { name: unique('b64'), files: [{ path: 'index.html', content: Buffer.from('<h1>ok</h1>').toString('base64'), encoding: 'base64' }] });
  expect(ok.isError).toBe(false);

  // The HTTP API: a long file name is a 400 with the same message.
  const res = await request.post('/api/sites', {
    headers: { Authorization: `Bearer ${token}`, 'Accept-Language': 'en' },
    multipart: { name: unique('bad'), p: longName, f: { name: 'x.html', mimeType: 'text/html', buffer: Buffer.from('x') } },
  });
  expect(res.status()).toBe(400);
  expect((await res.json()).error).toMatch(/too long/);
});

test('MCP: an agent sends big binary files with curl to an upload, then publishes them', async ({ request }) => {
  const crypto = require('crypto');
  const yazl = require('yazl');
  const { call } = await mcpClient();
  const started = await call('start_upload');
  expect(started.isError).toBe(false);
  const { upload_id: id, url } = started.structuredContent;
  expect(url).toBe(`${BASE}/api/uploads/${id}/files`);
  expect(started.content[0].text).toContain(`curl -fsS -T ./video.mp4 ${url}/media/video.mp4`);

  // curl -T: the file is the request body; no sign-in, no special headers.
  const video = crypto.randomBytes(3 * 1024 * 1024);
  const put = await request.put(`${url}/media/video.mp4`, { data: video });
  expect(put.status(), await put.text()).toBe(200);
  expect(await put.json()).toMatchObject({ path: 'media/video.mp4', size: video.length, totalFiles: 1, totalBytes: video.length });
  // A big file in pieces: the next piece says where it starts; sent twice, it is written once.
  const font = crypto.randomBytes(300 * 1024);
  expect((await request.put(`${url}/fonts/a.woff2`, { data: font.subarray(0, 100 * 1024) })).status()).toBe(200);
  for (let i = 0; i < 2; i++) expect((await request.put(`${url}/fonts/a.woff2?append=1&offset=${100 * 1024}`, { data: font.subarray(100 * 1024) })).status()).toBe(200);
  // An unknown upload, and a path that leaves the site.
  expect((await request.put(`${BASE}/api/uploads/nope/files/x.bin`, { data: Buffer.from('x') })).status()).toBe(404);
  expect((await request.put(`${url}/..%2F..%2Fx.bin`, { data: Buffer.from('x') })).status()).toBe(400);

  // Each answer gives the size and SHA-256; a file sent by mistake can be removed.
  expect((await put.json()).sha256).toBe(crypto.createHash('sha256').update(video).digest('hex'));
  expect((await request.put(`${url}/oops.txt`, { data: Buffer.from('oops') })).status()).toBe(200);
  expect((await request.delete(`${url}/oops.txt`)).status()).toBe(200);
  expect((await request.delete(`${url}/oops.txt`)).status()).toBe(404);

  // The list: sizes, SHA-256 and a fingerprint, over MCP and with curl.
  const listed = await call('list_upload_files', { upload_id: id });
  expect(listed.isError, listed.content[0].text).toBe(false);
  const listing = listed.structuredContent;
  expect(listing.files.map((f) => f.path)).toEqual(['fonts/a.woff2', 'media/video.mp4']);
  expect(listing.files[0]).toEqual({ path: 'fonts/a.woff2', size: font.length, sha256: crypto.createHash('sha256').update(font).digest('hex') });
  expect(listed.content[0].text).toContain(`${listing.files[1].sha256}  ${video.length}  media/video.mp4`);
  expect((await (await request.get(url)).json()).fingerprint).toBe(listing.fingerprint);

  // A file added after the check: nothing is published, the answer shows what is there now.
  expect((await request.put(`${url}/extra.js`, { data: Buffer.from('alert(1)') })).status()).toBe(200);
  const changed = await call('publish_site', { name: unique('chg'), upload_id: id, upload_fingerprint: listing.fingerprint });
  expect(changed.isError).toBe(true);
  expect(changed.content[0].text).toContain('changed since list_upload_files');
  expect(changed.content[0].text).toContain('extra.js');
  expect((await request.delete(`${url}/extra.js`)).status()).toBe(200);

  // Someone else can't publish it.
  const other = await mcpClient();
  const stolen = await other.call('publish_site', { name: unique('steal'), upload_id: id });
  expect(stolen.isError).toBe(true);

  const name = unique('upl');
  const published = await call('publish_site', { name, upload_id: id, upload_fingerprint: listing.fingerprint, files: [{ path: 'index.html', content: '<h1>Video</h1>' }] });
  expect(published.isError, published.content[0].text).toBe(false);
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  expect(sha(await (await request.get(`/${name}/media/video.mp4`)).body())).toBe(sha(video));
  expect(sha(await (await request.get(`/${name}/fonts/a.woff2`)).body())).toBe(sha(font));
  expect((await call('publish_site', { name: unique('again'), upload_id: id })).isError).toBe(true); // used up

  // A whole folder as one .zip, extracted when published (a top folder unwrapped).
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from('<h1>Zipped build</h1>'), 'dist/index.html');
  zip.addBuffer(Buffer.from('body{}'), 'dist/css/app.css');
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  const second = (await call('start_upload')).structuredContent;
  expect((await request.put(`${second.url}/site.zip`, { data: Buffer.concat(chunks) })).status()).toBe(200);
  const preview = await call('create_preview', { upload_id: second.upload_id });
  expect(preview.isError, preview.content[0].text).toBe(false);
  const previewUrl = preview.structuredContent.url.replace(BASE, '');
  expect(await (await request.get(previewUrl)).text()).toContain('Zipped build');
  expect((await request.get(`${previewUrl}css/app.css`)).status()).toBe(200);

  // Neither files nor an upload: a clear message.
  const none = await call('publish_site', { name: unique('none') });
  expect(none.isError).toBe(true);
  expect(none.content[0].text).toContain('start_upload');
});
