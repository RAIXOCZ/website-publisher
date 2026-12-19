// @ts-check
const { test, expect } = require('./test');
const { unique, publishViaApi, signInAsAdmin, rowAction, ADMIN_EMAIL } = require('./helpers');

const linkFarm = (n = 12) =>
  `<title>Best links</title><h1>Partners</h1>${Array.from({ length: n }, (_, i) => `<a href="https://partner${i}.example/">partner ${i}</a>`).join(' ')}`;

test('links to other sites are served with rel="nofollow ugc"; the files stay as uploaded', async ({ request }) => {
  const name = unique('links');
  const html = '<a href="https://example.org/x">out</a> <a href="/inside">in</a> <a rel="noopener" href=//other.example/>other</a> <a href="#top">top</a>';
  expect((await publishViaApi(request, name, html)).status).toBe(200);
  const res = await request.get(`/${name}/`);
  const body = await res.text();
  expect(body).toContain('<a href="https://example.org/x" rel="nofollow ugc">out</a>');
  expect(body).toContain('<a href="/inside">in</a>');
  expect(body).toContain('<a rel="noopener nofollow ugc" href=//other.example/>other</a>');
  expect(body).toContain('<a href="#top">top</a>');
  expect(res.headers()['content-type']).toContain('text/html');
  // An ordinary site stays visible to search engines.
  expect(res.headers()['x-robots-tag']).toBeUndefined();
  // Cached copies are revalidated as before.
  const again = await request.get(`/${name}/`, { headers: { 'If-None-Match': res.headers().etag } });
  expect(again.status()).toBe(304);
});

test('a page with links to profiles and code is not flagged', async ({ request }) => {
  const name = unique('profile');
  const html = `<h1>Jana</h1>${['github.com/jana', 'www.linkedin.com/in/jana', 'x.com/jana', 'instagram.com/jana', 'youtube.com/@jana', 'medium.com/@jana', 'dribbble.com/jana', 'behance.net/jana', 'bsky.app/profile/jana']
    .map((u) => `<a href="https://${u}">${u}</a>`)
    .join(' ')}`;
  expect((await publishViaApi(request, name, html)).status).toBe(200);
  expect((await request.get(`/${name}/`)).headers()['x-robots-tag']).toBeUndefined();
});

test('gambling words in links and doorway redirects are flagged', async ({ request }) => {
  const words = unique('casino');
  expect((await publishViaApi(request, words, '<p>Hello</p><a href="https://win.example/">best online casino</a>')).status).toBe(200);
  expect((await request.get(`/${words}/`)).headers()['x-robots-tag']).toBe('noindex, nofollow');

  const doorway = unique('door');
  expect((await publishViaApi(request, doorway, '<meta http-equiv="refresh" content="0; url=https://shop.example/">')).status).toBe(200);
  expect((await request.get(`/${doorway}/`)).headers()['x-robots-tag']).toBe('noindex, nofollow');
});

test('a link farm is hidden from search engines, the admin is told and can clear it', async ({ page, request }) => {
  const name = unique('farm');
  expect((await publishViaApi(request, name, linkFarm())).status).toBe(200);
  const res = await request.get(`/${name}/`);
  expect(res.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect(await (await request.get(`/${name}/index.html`)).headers()['x-robots-tag']).toBe('noindex, nofollow');

  // The e-mail about the new site says why.
  await expect
    .poll(async () => {
      const { messages } = await (await request.get('/api/dev/outbox')).json();
      return messages.find((m) => m.to === ADMIN_EMAIL && m.kind === 'adminNewSite' && m.params.name === name)?.text || '';
    })
    .toContain('Možný spam, vyhledávače ho nevidí: 12 odkazů na 12 cizích webů a málo textu');

  // The admin panel marks it and can list only flagged sites.
  await signInAsAdmin(page);
  await page.goto('/admin');
  await page.locator('#site-view [data-view=spam]').click();
  await page.locator('.filter[data-for="sites"]').fill(name);
  const row = page.locator('#site-rows tr').filter({ hasText: name });
  await expect(row.locator('.spam-chip')).toHaveText('možný spam');
  await expect(row.locator('.spam-why')).toHaveText('12 odkazů na 12 cizích webů a málo textu');
  await rowAction(row, 'not-spam');
  await expect(page.locator('.toast')).toContainText(`Web ${name} uvidí vyhledávače.`);
  await expect(row).toHaveCount(0);
  expect((await request.get(`/${name}/`)).headers()['x-robots-tag']).toBeUndefined();

  // Once cleared, a new version is not flagged again.
  expect((await publishViaApi(request, name, linkFarm(20), { overwrite: '1' })).status).toBe(200);
  expect((await request.get(`/${name}/`)).headers()['x-robots-tag']).toBeUndefined();
});

test('a clean site that is later filled with spam gets flagged on update', async ({ request }) => {
  const name = unique('later');
  expect((await publishViaApi(request, name, '<h1>Hi</h1>')).status).toBe(200);
  expect((await request.get(`/${name}/`)).headers()['x-robots-tag']).toBeUndefined();
  expect((await publishViaApi(request, name, linkFarm(), { overwrite: '1' })).status).toBe(200);
  expect((await request.get(`/${name}/`)).headers()['x-robots-tag']).toBe('noindex, nofollow');
});

test('the Spam tab shows statistics of flagged sites; an account opens its sites', async ({ page, request }) => {
  const name = unique('stat');
  expect((await publishViaApi(request, name, linkFarm(9))).status).toBe(200);
  await signInAsAdmin(page);

  const stats = await (await page.request.get('/api/admin/spam?days=7')).json();
  expect(stats.buckets).toHaveLength(7);
  const today = stats.buckets.at(-1);
  expect(today.spam).toBeGreaterThanOrEqual(1);
  expect(today.views).toBeGreaterThanOrEqual(today.spam);
  expect(stats.totals.spam).toBeGreaterThanOrEqual(1);
  expect(stats.channels.find((c) => c.via === 'apiKey').spam).toBeGreaterThanOrEqual(1);
  expect(stats.targets.map((r) => r.value)).toContain('partner0.example');
  expect(stats.accounts.length).toBeGreaterThanOrEqual(1);
  // Not for anyone else.
  expect((await request.get('/api/admin/spam')).status()).toBe(404);

  await page.goto('/admin');
  await page.locator('[data-tab=spam]').click();
  const panel = page.locator('[data-panel=spam]');
  await expect(panel.locator('[data-stat=sites]')).not.toHaveText('0');
  await expect(panel.locator('.chart .bars path.part').first()).toBeVisible();
  await expect(panel.locator('#spam-channels')).toContainText('API klíč');
  await expect(panel.locator('#spam-targets')).toContainText('partner0.example');
  await expect(page.locator('#count-spam')).not.toHaveText('0');
  await panel.locator('[aria-pressed]', { hasText: '90 dní' }).click();
  await expect(panel.locator('[aria-pressed=true]', { hasText: '90 dní' })).toBeVisible();

  // The account opens the Sites tab with its flagged sites.
  await panel.locator('#spam-accounts .link-btn').first().click();
  await expect(page.locator('[data-panel=sites]')).toBeVisible();
  await expect(page.locator('#site-view [data-view=spam]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#site-rows .spam-chip').first()).toBeVisible();
});

test('the admin exports the addresses as CSV and every live site as a .zip', async ({ page, request }) => {
  const yauzl = require('yauzl');
  const clean = unique('exp');
  const flagged = unique('expspam');
  expect((await publishViaApi(request, clean, '<h1>Export me, "quoted", ok</h1>')).status).toBe(200);
  expect((await publishViaApi(request, flagged, linkFarm())).status).toBe(200);
  expect((await request.get('/api/admin/export/sites.csv')).status()).toBe(404);
  await signInAsAdmin(page);

  const csv = await page.request.get('/api/admin/export/sites.csv');
  expect(csv.headers()['content-type']).toContain('text/csv');
  expect(csv.headers()['content-disposition']).toMatch(/attachment; filename="freepages-sites-\d{4}-\d\d-\d\d\.csv"/);
  const lines = (await csv.text()).replace(/^\uFEFF/, '').trim().split('\r\n');
  expect(lines[0]).toBe('name,url,owner_email,owner_name,files,bytes,created_at,updated_at,published_via,possible_spam');
  expect(lines.find((l) => l.startsWith(`${clean},`))).toContain(`/${clean}/`);
  expect(lines.find((l) => l.startsWith(`${flagged},`))).toContain('12 links to 12 other sites');
  const spamOnly = await (await page.request.get('/api/admin/export/sites.csv?spam=1')).text();
  expect(spamOnly).toContain(`${flagged},`);
  expect(spamOnly).not.toContain(`${clean},`);

  // Through the menu, as a download.
  await page.goto('/admin');
  await page.locator('.export-menu .more-btn').click();
  const download = page.waitForEvent('download');
  await page.locator('[data-export="sites.zip"]').click();
  expect((await download).suggestedFilename()).toMatch(/^freepages-sites-.*\.zip$/);

  const zip = await page.request.get('/api/admin/export/sites.zip');
  expect(zip.headers()['content-type']).toBe('application/zip');
  const body = await zip.body();
  const entries = await new Promise((resolve, reject) => {
    yauzl.fromBuffer(body, { lazyEntries: true }, (err, archive) => {
      if (err) return reject(err);
      const found = {};
      archive.on('entry', (entry) => {
        archive.openReadStream(entry, (e, stream) => {
          if (e) return reject(e);
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('end', () => {
            found[entry.fileName] = Buffer.concat(chunks).toString();
            archive.readEntry();
          });
        });
      });
      archive.on('end', () => resolve(found));
      archive.readEntry();
    });
  });
  expect(entries[`${clean}/index.html`]).toBe('<h1>Export me, "quoted", ok</h1>');
  expect(entries[`${flagged}/index.html`]).toContain('partner11.example');
  expect(entries['sites.csv']).toContain(`${clean},`);
});

test('pages written to promote one outside site are flagged; a single ordinary link is not', async ({ request }) => {
  const robots = async (name) => (await request.get(`/${name}/`)).headers()['x-robots-tag'];
  const article = (link) => `<h1>Notes</h1><p>${'Useful words about the topic. '.repeat(60)}</p>${link}`;

  // An article about the owner's own business (the site name matches the promoted host).
  const own = `${unique('acme')}-bakery`;
  expect((await publishViaApi(request, own, article('<a href="https://www.acmebakery.example/">best bakery</a>'))).status).toBe(200);
  expect(await robots(own)).toBe('noindex, nofollow');

  // A stub with a keyword link and almost no text.
  const thin = unique('stub');
  expect((await publishViaApi(request, thin, '<h1>Calories</h1><p>Use the <a href="https://calories.example/">calorie calculator</a>.</p>')).status).toBe(200);
  expect(await robots(thin)).toBe('noindex, nofollow');

  // A copy of another site (canonical address there).
  const mirror = unique('mirror');
  expect((await publishViaApi(request, mirror, `<link rel="canonical" href="https://taxi.example/"><p>${'Rides. '.repeat(100)}</p>`)).status).toBe(200);
  expect(await robots(mirror)).toBe('noindex, nofollow');

  // An ordinary page with one link to someone else's site stays visible.
  const fine = unique('fine');
  expect((await publishViaApi(request, fine, article('<a href="https://ourschool.example/">our school</a>'))).status).toBe(200);
  expect(await robots(fine)).toBeUndefined();
});

test('no new accounts from throwaway e-mail services', async ({ request }) => {
  const HEADERS = { ...require('./helpers').HEADERS, 'Accept-Language': 'cs' };
  const email = `bot${Date.now()}+freepages@mail.grokbot.com`;
  const message = 'Adresy z jednorázových e-mailových služeb nepřijímáme. Použijte svůj běžný e-mail.';

  const register = await request.post('/api/auth/register', { headers: HEADERS, data: { email, firstName: 'A', lastName: 'B' } });
  expect(register.status()).toBe(400);
  expect((await register.json()).error).toBe(message);

  const publish = await request.post('/api/sites', {
    headers: HEADERS,
    multipart: { name: unique('bot'), email: 'x@sharklasers.com', firstName: 'A', lastName: 'B', f: { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>x</h1>') } },
  });
  expect(publish.status()).toBe(400);
  expect((await publish.json()).error).toBe(message);

  // An ordinary address still works.
  const ok = await request.post('/api/auth/register', { headers: HEADERS, data: { email: `ok${Date.now()}@example.com`, firstName: 'A', lastName: 'B' } });
  expect(ok.status()).toBe(200);
});
