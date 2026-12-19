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
  await page.locator('#only-spam').check();
  await page.locator('.filter[data-for="sites"]').fill(name);
  const row = page.locator('#site-rows tr').filter({ hasText: name });
  await expect(row.locator('.spam-chip')).toHaveText('možný spam');
  await expect(row.locator('.spam-why')).toHaveText('Vyhledávače ho nevidí. Proč: 12 odkazů na 12 cizích webů a málo textu');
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
