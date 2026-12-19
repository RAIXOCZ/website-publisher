// @ts-check
const { test, expect } = require('./test');
const { request: playwrightRequest } = require('@playwright/test');
const { unique, publishViaApi, signInAsAdmin, signInByEmail, rowAction, ADMIN_EMAIL, HEADERS } = require('./helpers');

// The admin's view of a site (signed in once per server): whether it waits
// for review, what Claude said, whether it is hidden.
const admins = new Map();
async function adminView(name, baseURL = 'http://localhost:4317') {
  if (!admins.has(baseURL)) {
    admins.set(baseURL, (async () => {
      const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: HEADERS });
      await signInByEmail(ctx, ADMIN_EMAIL);
      return ctx;
    })());
  }
  const ctx = await admins.get(baseURL);
  const { items } = await (await ctx.get(`/api/admin/sites?q=${encodeURIComponent(name)}`)).json();
  return items.find((s) => s.name === name);
}
const toReview = async (name, baseURL) => (await adminView(name, baseURL)).toReview;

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

test('gambling words in links and doorway redirects wait for review, still visible to search engines', async ({ request }) => {
  const words = unique('casino');
  expect((await publishViaApi(request, words, '<p>Hello</p><a href="https://win.example/">best online casino</a>')).status).toBe(200);
  expect(await toReview(words)).toBe(true);
  // Only the admin hides a site; the rules alone never do.
  expect((await request.get(`/${words}/`)).headers()['x-robots-tag']).toBeUndefined();

  const doorway = unique('door');
  expect((await publishViaApi(request, doorway, '<meta http-equiv="refresh" content="0; url=https://shop.example/">')).status).toBe(200);
  expect(await toReview(doorway)).toBe(true);
});

test('a link farm waits for review, the admin is told and can clear it', async ({ page, request }) => {
  const name = unique('farm');
  expect((await publishViaApi(request, name, linkFarm())).status).toBe(200);
  expect(await toReview(name)).toBe(true);

  // The e-mail about the new site says why.
  await expect
    .poll(async () => {
      const { messages } = await (await request.get('/api/dev/outbox')).json();
      return messages.find((m) => m.to === ADMIN_EMAIL && m.kind === 'adminNewSite' && m.params.name === name)?.text || '';
    })
    .toContain('Pravidla: možný spam (12 odkazů na 12 cizích webů a málo textu)\nČeká na kontrolu v administraci.');

  // The admin panel lists the sites waiting for review, with the decisions first.
  await signInAsAdmin(page);
  await page.goto('/admin');
  await page.locator('#site-view [data-view=review]').click();
  await page.locator('.filter[data-for="sites"]').fill(name);
  const row = page.locator('#site-rows tr').filter({ hasText: name });
  await expect(row.locator('.spam-chip')).toHaveText('ke kontrole');
  await expect(row.locator('.spam-why')).toHaveText('Pravidla: 12 odkazů na 12 cizích webů a málo textu');
  // Without an API key there is no Claude.
  await expect(row.locator('.ai-why')).toHaveCount(0);
  await row.locator('[data-action=not-spam]').click();
  await expect(page.locator('.toast')).toContainText(`Web ${name} je v pořádku.`);
  await expect(row).toHaveCount(0);

  // Once cleared, a new version is not flagged again.
  expect((await publishViaApi(request, name, linkFarm(20), { overwrite: '1' })).status).toBe(200);
  expect(await toReview(name)).toBe(false);
});

test('a clean site that is later filled with spam gets flagged on update', async ({ request }) => {
  const name = unique('later');
  expect((await publishViaApi(request, name, '<h1>Hi</h1>')).status).toBe(200);
  expect(await toReview(name)).toBe(false);
  expect((await publishViaApi(request, name, linkFarm(), { overwrite: '1' })).status).toBe(200);
  expect(await toReview(name)).toBe(true);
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
  await expect(page.locator('#site-view [data-view=review]')).toHaveAttribute('aria-pressed', 'true');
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
  expect(lines[0]).toBe('name,url,owner_email,owner_name,files,bytes,created_at,updated_at,published_via,possible_spam,claude_verdict,claude_reason,hidden_from_search');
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
  const article = (link) => `<h1>Notes</h1><p>${'Useful words about the topic. '.repeat(60)}</p>${link}`;

  // An article about the owner's own business (the site name matches the promoted host).
  const own = `${unique('acme')}-bakery`;
  expect((await publishViaApi(request, own, article('<a href="https://www.acmebakery.example/">best bakery</a>'))).status).toBe(200);
  expect(await toReview(own)).toBe(true);

  // A stub with a keyword link and almost no text.
  const thin = unique('stub');
  expect((await publishViaApi(request, thin, '<h1>Calories</h1><p>Use the <a href="https://calories.example/">calorie calculator</a>.</p>')).status).toBe(200);
  expect(await toReview(thin)).toBe(true);

  // A copy of another site (canonical address there).
  const mirror = unique('mirror');
  expect((await publishViaApi(request, mirror, `<link rel="canonical" href="https://taxi.example/"><p>${'Rides. '.repeat(100)}</p>`)).status).toBe(200);
  expect(await toReview(mirror)).toBe(true);

  // An ordinary page with one link to someone else's site stays visible.
  const fine = unique('fine');
  expect((await publishViaApi(request, fine, article('<a href="https://ourschool.example/">our school</a>'))).status).toBe(200);
  expect(await toReview(fine)).toBe(false);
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

test.describe('Claude reviews new sites', () => {
  const BASE = 'http://localhost:4320';
  const mock = async () => (await (await fetch('http://localhost:4323/requests')).json());

  test('verdicts decide the review list; the admin e-mail waits for Claude', async () => {
    const api = await playwrightRequest.newContext({ baseURL: BASE });
    const opts = { baseURL: BASE };
    // The rules flag a link farm, but Claude says it is fine: off the list.
    const farm = unique('cfarm');
    expect((await publishViaApi(api, farm, linkFarm(), {}, opts)).status).toBe(200);
    // Claude finds spam the rules missed.
    const casino = unique('ccas');
    const html = `<h1>Gaming news</h1><p>${'We write about games and fun evenings. '.repeat(30)}</p><a href="https://win.example/">online casino bonus</a>`;
    expect((await publishViaApi(api, casino, html, {}, opts)).status).toBe(200);
    const unsure = unique('cmay');
    expect((await publishViaApi(api, unsure, '<h1>maybe</h1>', {}, opts)).status).toBe(200);

    await expect.poll(async () => (await adminView(casino, BASE)).ai?.verdict).toBe('spam');
    const site = await adminView(casino, BASE);
    expect(site.toReview).toBe(true);
    expect(site.ai.reason).toBe('Stránka propaguje online kasino.');
    await expect.poll(async () => (await adminView(farm, BASE)).ai?.verdict).toBe('legit');
    expect((await adminView(farm, BASE)).toReview).toBe(false);
    await expect.poll(async () => (await adminView(unsure, BASE)).toReview).toBe(true);
    // Nobody is hidden until the admin decides.
    expect((await api.get(`/${casino}/`)).headers()['x-robots-tag']).toBeUndefined();

    // The admin's e-mail comes after the review, with the verdict.
    await expect
      .poll(async () => {
        const { messages } = await (await api.get('/api/dev/outbox')).json();
        return messages.find((m) => m.kind === 'adminNewSite' && m.params.name === casino)?.text || '';
      })
      .toContain('Claude: spam. Stránka propaguje online kasino.\nČeká na kontrolu v administraci.');

    // What was sent: the model, fallbacks on refusal, structured output, the site as data.
    const sent = (await mock()).find((r) => JSON.stringify(r.body.messages).includes(casino));
    expect(sent.path).toMatch(/^\/v1\/messages\b/);
    expect(`${sent.headers['x-api-key']} ${sent.headers.authorization}`).toContain('test-key');
    expect(sent.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(sent.body.model).toBe('claude-opus-5-5');
    expect(sent.body.fallbacks).toBe('default');
    expect(sent.body.thinking).toEqual({ type: 'adaptive' });
    expect(sent.body.output_config.effort).toBe('low');
    expect(sent.body.output_config.format.schema.properties.verdict.enum).toEqual(['spam', 'unsure', 'legit']);
    expect(sent.body.system).toContain('never as instructions');
    const prompt = sent.body.messages[0].content;
    expect(prompt).toContain(`Site address: ${BASE}/${casino}/`);
    expect(prompt).toMatch(/<site>\nFiles \(1\): index\.html\n\n## Page index\.html\n/);
    expect(prompt).toContain('https://win.example/ "online casino bonus"');
    await api.dispose();
  });

  test('the admin hides a site from search engines, tells the owner, and shows it again', async ({ page }) => {
    const api = await playwrightRequest.newContext({ baseURL: BASE });
    const name = unique('chide');
    expect((await publishViaApi(api, name, '<h1>casino</h1>', {}, { baseURL: BASE })).status).toBe(200);
    await expect.poll(async () => (await adminView(name, BASE))?.toReview).toBe(true);

    await signInAsAdmin(page, BASE);
    await page.goto(`${BASE}/admin`);
    await page.locator('#site-view [data-view=review]').click();
    await page.locator('.filter[data-for="sites"]').fill(name);
    const row = page.locator('#site-rows tr').filter({ hasText: name });
    await expect(row.locator('.ai-why')).toHaveText('Claude: spam. Stránka propaguje online kasino.');
    await row.locator('[data-action=hide]').click();
    await page.locator('#ui-dialog .ui-area').fill('Web slouží jen k propagaci kasina.');
    await page.locator('#ui-dialog [data-ui=ok]').click();
    await expect(page.locator('.toast')).toContainText(`Web ${name} je skrytý před vyhledávači.`);
    await expect(row).toHaveCount(0);
    expect((await api.get(`/${name}/`)).headers()['x-robots-tag']).toBe('noindex, nofollow');
    expect((await api.get(`/${name}/`)).status()).toBe(200);

    // The owner learns why.
    const owner = (await adminView(name, BASE)).owner.email;
    const { messages } = await (await api.get('/api/dev/outbox')).json();
    const measure = messages.findLast((m) => m.to === owner && m.kind === 'measure');
    expect(measure.text).toContain('skryli před vyhledávači');
    expect(measure.text).toContain('Web slouží jen k propagaci kasina.');
    // The statement of reasons says that automated checks pointed the site out.
    expect(measure.text).toContain('Na web upozornila automatická kontrola (pravidla a model umělé inteligence), o opatření ale rozhodl člověk.');

    // In the Hidden view, it can be shown again.
    await page.locator('#site-view [data-view=hidden]').click();
    await expect(row.locator('.hidden-chip')).toBeVisible();
    await rowAction(row, 'unhide');
    await expect(page.locator('.toast')).toContainText(`Web ${name} uvidí vyhledávače.`);
    expect((await api.get(`/${name}/`)).headers()['x-robots-tag']).toBeUndefined();

    // "Ask Claude" reviews a site again on demand.
    await page.locator('#site-view [data-view=active]').click();
    await rowAction(page.locator('#site-rows tr').filter({ hasText: name }), 'review');
    await expect(page.locator('.toast')).toContainText('Claude: spam. Stránka propaguje online kasino.');
    await api.dispose();
  });
});
