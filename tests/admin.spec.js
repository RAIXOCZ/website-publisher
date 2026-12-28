// @ts-check
const { test, expect } = require('./test');
const { rowAction, FIXTURES, ADMIN_EMAIL, HEADERS, unique, pick, signIn, signInAsAdmin, createAccount, publishViaApi, answerModal, answerReason, lastMail } = require('./helpers');

async function login(page) {
  await signInAsAdmin(page);
  await page.goto('/admin');
  await expect(page.locator('#panel')).toBeVisible();
}

// A site owned by a fresh account (created through its own request context).
async function ownedSite(playwright) {
  const ctx = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const account = await createAccount(ctx, { site: unique('owned'), html: '<h1>Owned</h1>' });
  await ctx.dispose();
  return account;
}

const siteRow = (page, name) => page.locator('#site-rows tr').filter({ has: page.locator('.site-name span', { hasText: new RegExp(`^${name}$`) }) });
const userRow = (page, email) => page.locator('#user-rows tr').filter({ hasText: email });

test('the admin area does not exist for anyone but the admin, who signs in on /ucet', async ({ page, browser, request }) => {
  // Not signed in: the same 404 page as any address that does not exist.
  const res = await page.goto('/admin');
  expect(res.status()).toBe(404);
  await expect(page.locator('h1')).toHaveText('Stránka nenalezena');
  for (const url of ['/api/admin/sites', '/api/admin/users', '/api/admin/whitelist']) expect((await request.get(url)).status()).toBe(404);
  expect(await (await request.get('/robots.txt')).text()).not.toContain('/admin');

  // An ordinary account gets the same.
  const other = await (await browser.newContext({ locale: 'cs-CZ' })).newPage();
  await signIn(other);
  expect((await other.goto('/admin')).status()).toBe(404);
  await expect(other.locator('#panel')).toHaveCount(0);
  expect((await other.request.get('/api/admin/users')).status()).toBe(404);
  await other.context().close();

  // The admin signs in with an e-mail link on the account page.
  // Other tests sign in as the admin at the same time and may use up this
  // link first; then ask for another one.
  for (let attempt = 0; attempt < 10 && !page.url().endsWith('/ucet'); attempt++) {
    await page.goto('/ucet');
    const before = (await (await request.get('/api/dev/outbox')).json()).messages.length;
    await page.locator('#signin-form input[name=email]').fill(ADMIN_EMAIL);
    await page.locator('#signin-form button').click();
    await expect(page.locator('#signin-sent')).toContainText(ADMIN_EMAIL);
    let mail;
    await expect
      .poll(async () => {
        const { messages } = await (await request.get('/api/dev/outbox')).json();
        mail = messages.slice(before).find((m) => m.to === ADMIN_EMAIL && m.kind === 'login');
        return Boolean(mail);
      })
      .toBe(true);
    await page.goto(new URL(mail.params.link).pathname);
    await page.waitForURL(/\/ucet$/, { timeout: 3000 }).catch(() => {});
  }
  await expect(page).toHaveURL('/ucet');
  await expect(page.locator('#account-name')).toHaveText('Martin Balcar');
  // On a computer the header links to the admin area; on a phone (where the
  // header has no room for it) the side panel does.
  await expect(page.locator('#admin-link')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(page.locator('#admin-link')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('.account-side a[href="#smazani"]').click();
  await expect(page.locator('#delete-account')).toBeHidden();
  await expect(page.locator('#delete-admin')).toBeVisible();
  await page.locator('.nav a[href="/admin"]').click();
  await expect(page.locator('#panel')).toBeVisible();
  await expect(page.locator('#logout')).toBeVisible();
  await expect(page.locator('.nav a[href="/admin"]')).toHaveAttribute('aria-current', 'page');
});

test('admin rights never come with an API token, and the admin account cannot be deleted', async ({ page, playwright }) => {
  await login(page);
  const { token } = await (await page.request.post('/api/me/tokens', { headers: HEADERS, data: { name: 'admin-cli' } })).json();
  const curl = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const res = await curl.get('/api/admin/users', { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status()).toBe(404);
  expect((await curl.get('/admin', { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(404);
  await curl.dispose();

  const { items: users } = await (await page.request.get(`/api/admin/users?q=${encodeURIComponent(ADMIN_EMAIL)}`)).json();
  const admin = users.find((u) => u.email === ADMIN_EMAIL);
  expect(admin.isAdmin).toBe(1);
  expect(admin.firstName).toBe('Martin');
  expect(admin.lastName).toBe('Balcar');
  for (const action of ['delete', 'purge']) {
    expect((await page.request.post(`/api/admin/users/${admin.id}/${action}`, { headers: HEADERS })).status()).toBe(400);
  }
  expect((await page.request.post('/api/me/delete', { headers: HEADERS })).status()).toBe(400);

  await page.locator('[role=tab][data-tab=users]').click();
  const row = page.locator('#user-rows tr').filter({ hasText: ADMIN_EMAIL });
  await expect(row).toContainText('správce');
  await expect(row.locator('[data-action=delete], [data-action=purge]')).toHaveCount(0);
});

test('"Odhlásit" signs out', async ({ page }) => {
  await login(page);
  await page.locator('#logout').click();
  await expect(page).toHaveURL('/');
  expect((await page.goto('/admin')).status()).toBe(404);
});

test('sites list shows owners and filters by name or e-mail', async ({ page, playwright }) => {
  const { email, site } = await ownedSite(playwright);
  await login(page);
  const row = siteRow(page, site);
  await expect(row).toBeVisible();
  await expect(row.locator('.site-link')).toHaveAttribute('href', `http://localhost:4317/${site}/`);
  await expect(row).toContainText(email);
  await expect(row.locator('.owner-email')).toHaveAttribute('title', 'Tomáš Uher');

  await page.locator('.filter[data-for=sites]').fill('no-such-site-here');
  await expect(row).toBeHidden();
  await page.locator('.filter[data-for=sites]').fill(email);
  await expect(row).toBeVisible();
});

test('site history shows actions with IP addresses and e-mails', async ({ page, playwright }) => {
  const { email, site } = await ownedSite(playwright);
  await login(page);
  await rowAction(siteRow(page, site), 'audit');
  const dialog = page.locator('#audit-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#audit-title')).toHaveText(`Historie webu ${site}`);
  await expect(dialog.locator('#audit-rows')).toContainText('Web zveřejněn');
  await expect(dialog.locator('#audit-rows')).toContainText(email);
  await expect(dialog.locator('#audit-rows code').first()).toHaveText(/127\.0\.0\.1|::1/);
  await dialog.locator('#audit-close').click();
  await expect(dialog).toBeHidden();
});

test('the admin browses the files of a site, shown as text and never run', async ({ page, playwright }) => {
  const { site } = await ownedSite(playwright);
  await login(page);
  await rowAction(siteRow(page, site), 'files');
  const dialog = page.locator('#files-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#files-title')).toHaveText(`Soubory webu ${site}`);
  await expect(dialog.locator('#files-list button')).toHaveCount(1);
  // index.html opens by itself, as source code.
  await expect(dialog.locator('#files-path')).toHaveText('index.html');
  await expect(dialog.locator('#files-content pre')).toHaveText('<h1>Owned</h1>');

  const { id } = await page.evaluate(async (name) => {
    const res = await fetch(`/api/admin/sites?q=${name}`);
    return (await res.json()).items.find((s) => s.name === name);
  }, site);
  const res = await page.request.get(`/api/admin/sites/${id}/file?path=index.html`);
  expect(res.headers()['content-type']).toContain('text/plain');
  expect(res.headers()['content-security-policy']).toContain('sandbox');
  const down = await page.request.get(`/api/admin/sites/${id}/file?path=index.html&download=1`);
  expect(down.headers()['content-disposition']).toContain('attachment');
  expect((await page.request.get(`/api/admin/sites/${id}/file?path=../../etc/passwd`)).status()).toBe(404);
  // Nobody else can read the files.
  expect((await playwright.request.newContext({ baseURL: 'http://localhost:4317' }).then((c) => c.get(`/api/admin/sites/${id}/files`))).status()).toBe(404);

  await dialog.locator('#files-close').click();
  await expect(dialog).toBeHidden();
});

test('rename, edit and delete any site; deleted sites stay listed until purged', async ({ page, playwright, request }) => {
  const { site } = await ownedSite(playwright);
  await login(page);
  const renamed = unique('adm');
  await rowAction(siteRow(page, site), 'rename');
  await answerModal(page, renamed);
  await expect(siteRow(page, renamed)).toBeVisible();
  expect(await (await request.get(`/${renamed}/`)).text()).toContain('Owned');

  // "Upravit" opens the editor on the main page, where the admin can save any site.
  await siteRow(page, renamed).locator('a', { hasText: 'Upravit' }).click();
  await expect(page.locator('#edit-banner')).toContainText(renamed);
  await page.waitForFunction(() => window.scrollY === 0);
  await pick(page, page.locator('[data-tool=files]'), `${FIXTURES.siteV2}/index.html`);
  await page.locator('#overwrite-yes').click(); // the site already has an index.html
  await page.locator('#publish').click();
  await expect(page.locator('#result-title')).toHaveText(`Web ${renamed} byl aktualizován`);
  expect(await (await request.get(`/${renamed}/`)).text()).toContain('Version 2');

  await page.goto('/admin');
  await rowAction(siteRow(page, renamed), 'delete');
  await answerReason(page);
  await expect(siteRow(page, renamed)).toBeHidden();
  expect((await request.get(`/${renamed}/`)).status()).toBe(404);

  await page.locator('#site-view [data-view=deleted]').click();
  const row = siteRow(page, renamed);
  await expect(row).toContainText('smazáno správcem');
  await expect(row.locator('[data-action=delete]')).toHaveCount(0);
  await rowAction(row, 'audit');
  await expect(page.locator('#audit-rows')).toContainText('Web smazán správcem');
  await page.locator('#audit-close').click();

  // A deleted site can still be looked at, as a 5-minute preview in a new tab.
  const [tab] = await Promise.all([page.waitForEvent('popup'), row.locator('[data-action=preview]').click()]);
  await expect(tab).toHaveURL(/\/preview-[a-z0-9]{6}\/$/);
  await expect(tab.locator('body')).toContainText('Version 2');
  await tab.close();
  expect((await request.get(`/${renamed}/`)).status()).toBe(404);

  await rowAction(row, 'purge');
  await answerModal(page, true);
  await expect(siteRow(page, renamed)).toHaveCount(0);
});

test('users: history with IPs, delete (unlink, keep data) and purge', async ({ page, playwright, request }) => {
  const { email, site } = await ownedSite(playwright);
  await login(page);
  await page.locator('[role=tab][data-tab=users]').click();
  const row = userRow(page, email);
  await expect(row).toContainText('Tomáš Uher');
  await expect(row.locator('code')).toHaveText(/127\.0\.0\.1|::1/);

  await rowAction(row, 'audit');
  await expect(page.locator('#audit-rows')).toContainText('Účet vytvořen');
  await expect(page.locator('#audit-rows')).toContainText(email);
  await page.locator('#audit-close').click();

  await row.locator('[data-action=sites]').click();
  await expect(page.locator('[data-panel=sites]')).toBeVisible();
  await expect(siteRow(page, site)).toBeVisible();
  await page.locator('[role=tab][data-tab=users]').click();

  await rowAction(row, 'delete');
  expect((await answerReason(page)).text).toContain('90 dní');
  await expect(userRow(page, email)).toBeHidden();
  expect((await request.get(`/${site}/`)).status()).toBe(404);

  await page.locator('#show-deleted-users').check();
  await expect(userRow(page, email)).toContainText('smazáno správcem');
  await rowAction(userRow(page, email), 'purge');
  expect((await answerModal(page, true)).title).toMatch(/^Smazat .+ trvale\?$/);
  await expect(userRow(page, email)).toHaveCount(0);
  const { items: users } = await (await page.request.get(`/api/admin/users?deleted=all&q=${encodeURIComponent(email)}`)).json();
  expect(users.some((u) => u.email === email)).toBe(false);
});

test('the admin can stop an account from adding and editing sites, and allow it again', async ({ page, browser, request }) => {
  const userPage = await (await browser.newContext({ locale: 'cs-CZ' })).newPage();
  const { email, site } = await signIn(userPage);
  const { token } = await (await userPage.request.post('/api/me/tokens', { headers: HEADERS, data: { name: 'cli' } })).json();

  await login(page);
  await page.locator('[role=tab][data-tab=users]').click();
  const row = userRow(page, email);
  await rowAction(row, 'block');
  const shown = await answerReason(page);
  expect(shown.title).toBe('Zakázat přidávání a úpravy?');
  await expect(row).toContainText('úpravy zakázány');
  await expect(page.locator('.toast')).toHaveText(`Úpravy zakázány: ${email}`);

  // Neither the browser, nor the API token, nor a visitor upload for the e-mail gets through.
  const cs = { 'Accept-Language': 'cs' };
  const html = { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>x</h1>') };
  const viaToken = await request.post('/api/sites', { headers: { Authorization: `Bearer ${token}`, ...cs }, multipart: { name: unique('b'), f: html } });
  expect(viaToken.status()).toBe(403);
  expect((await viaToken.json()).error).toContain('zakázané');
  const visitor = await request.post('/api/sites', { headers: { ...HEADERS, ...cs }, multipart: { name: unique('b'), email, f: html } });
  expect(visitor.status()).toBe(403);
  expect((await userPage.request.post(`/api/sites/${site}/rename`, { headers: HEADERS, data: { name: unique('r') } })).status()).toBe(403);
  await userPage.goto('/');
  await expect(userPage.locator('#notice')).toContainText('zakázal');
  await userPage.goto('/ucet');
  await expect(userPage.locator('#blocked-notice')).toBeVisible();
  await expect(userPage.locator('#audit')).toContainText('Úpravy webů zakázány správcem');
  // Deleting still works.
  await rowAction(userPage.locator(`#sites .site-card[data-name="${site}"]`), 'delete');
  await answerModal(userPage, true);
  await expect(userPage.locator('#sites-empty')).toBeVisible();

  await rowAction(row, 'unblock');
  await expect(row).not.toContainText('úpravy zakázány');
  const again = await request.post('/api/sites', { headers: { Authorization: `Bearer ${token}` }, multipart: { name: unique('ok'), f: html } });
  expect(again.status()).toBe(200);
  await userPage.context().close();
});

test('a message written when deleting a site is e-mailed to its owner', async ({ page, playwright, request }) => {
  const { email, site } = await ownedSite(playwright);
  await login(page);
  await rowAction(siteRow(page, site), 'delete');
  await answerReason(page, { cs: 'Web posílá přes 1 TB dat denně.', en: 'The site sends over 1 TB of data a day.' });
  // Czech first, then the same in English.
  const mail = await lastMail(request, email, 'measure');
  expect(mail.subject).toBe('Opatření k vašemu účtu freepages.dev / A measure concerning your freepages.dev account');
  expect(mail.text).toContain(`web ${site} byl smazán`);
  expect(mail.text).toContain('Odůvodnění:\nWeb posílá přes 1 TB dat denně.');
  expect(mail.text).toContain('ohradit');
  expect(mail.text).toContain('Reasons:\nThe site sends over 1 TB of data a day.');
  expect(mail.html).toContain('The site sends over 1 TB of data a day.');
});

test('IP whitelist can be edited', async ({ page }) => {
  await login(page);
  await page.locator('[role=tab][data-tab=whitelist]').click();
  await expect(page.locator('#your-ip')).toContainText('Vaše IP adresa:');
  await page.locator('#whitelist-form input[name=ip]').fill('203.0.113.7');
  await page.locator('#whitelist-form input[name=note]').fill('office');
  await page.locator('#whitelist-form button').click();
  const row = page.locator('#whitelist-rows tr', { hasText: '203.0.113.7' });
  await expect(row).toContainText('office');

  await page.locator('#whitelist-form input[name=ip]').fill('not an ip');
  await page.locator('#whitelist-form button').click();
  expect((await answerModal(page, true)).text).toBe('Neplatná IP adresa.');
  await expect(page.locator('#whitelist-rows tr', { hasText: 'not an ip' })).toHaveCount(0);

  await row.locator('[data-action=remove]').click();
  await expect(row).toHaveCount(0);
});

test('"Přidat moji IP" whitelists the address the admin is using', async ({ page }) => {
  // The whitelist is shared by tests running in parallel, so the list and the
  // add request are intercepted here; adding and removing for real is tested above.
  let entries = [{ ip: '203.0.113.9', note: 'office', createdAt: new Date().toISOString() }];
  let posted = null;
  await page.route('**/api/admin/whitelist', async (route) => {
    if (route.request().method() === 'POST') {
      posted = route.request().postDataJSON();
      entries = [{ ...posted, createdAt: new Date().toISOString() }, ...entries];
      return route.fulfill({ json: { ips: entries } });
    }
    return route.fulfill({ json: { ips: entries, yourIp: '198.51.100.23' } });
  });
  await login(page);
  await page.locator('[role=tab][data-tab=whitelist]').click();
  await expect(page.locator('#your-ip')).toHaveText('Vaše IP adresa: 198.51.100.23');
  await expect(page.locator('#add-my-ip')).toHaveText('Přidat moji IP (198.51.100.23)');

  await page.locator('#whitelist-form input[name=note]').fill('notebook');
  await page.locator('#add-my-ip').click();
  await expect(page.locator('#whitelist-rows tr', { hasText: '198.51.100.23' })).toContainText('notebook');
  expect(posted).toEqual({ ip: '198.51.100.23', note: 'notebook' });
  await expect(page.locator('#add-my-ip')).toBeHidden();
  await expect(page.locator('#your-ip')).toHaveText('Vaše IP adresa 198.51.100.23 je na whitelistu.');
});

test('password sites can get a new password from the admin', async ({ page, playwright }) => {
  // Password sites are published from whitelisted IPs (the :4319 server).
  const wl = await playwright.request.newContext({ baseURL: 'http://localhost:4319' });
  const name = unique('pw');
  const created = await publishViaApi(wl, name, '<h1>pw</h1>', {}, { token: null });
  expect(created.body.password).toBeTruthy();

  await signInAsAdmin(page, 'http://localhost:4319');
  await page.goto('http://localhost:4319/admin');
  const row = siteRow(page, name);
  await expect(row).toContainText('bez účtu (heslo)');
  await rowAction(row, 'password');
  await answerModal(page, true);
  const fresh = (await answerModal(page, true)).value;
  expect(fresh).not.toBe(created.body.password);
  const check = await wl.post('/api/my-sites', { headers: HEADERS, data: { sites: [{ name, password: fresh }, { name, password: created.body.password }] } });
  expect((await check.json()).sites.map((s) => s.status)).toEqual(['ok', 'wrong-password']);
  await wl.dispose();
});

test('"Zveřejnit" goes back to the upload page', async ({ page }) => {
  await login(page);
  await page.locator('.nav a[href="/"]').click();
  await expect(page).toHaveURL('/');
});

test('the "⋯" menu of a deleted site opens above the rows below it', async ({ page }) => {
  await login(page);
  const prefix = unique('gone');
  for (let i = 0; i < 3; i++) {
    const res = await page.request.post('/api/sites', { headers: HEADERS, multipart: { name: `${prefix}-${i}`, f: { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>x</h1>') } } });
    expect(res.status()).toBe(200);
  }
  const { items } = await (await page.request.get(`/api/admin/sites?q=${prefix}`)).json();
  for (const site of items) await page.request.post(`/api/admin/sites/${site.id}/delete`, { headers: HEADERS, data: { reason: '' } });

  await page.reload();
  // The search goes last: it reloads the list a moment after typing.
  await page.locator('#site-view [data-view=deleted]').click();
  await page.locator('.filter[data-for=sites]').fill(prefix);
  const rows = page.locator('#site-rows tr');
  await expect(rows).toHaveCount(3);
  await rows.first().locator('.more-btn').click();
  const purge = rows.first().locator('[data-action=purge]');
  await expect(purge).toBeVisible();
  // The item is what a click there hits, not the row underneath.
  const box = await purge.boundingBox();
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.dataset.action, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  expect(hit).toBe('purge');
});

test('made-up names are refused at sign-up; doubtful ones are marked for the admin', async ({ page, playwright, request }) => {
  const cs = { ...HEADERS, 'Accept-Language': 'cs' };
  for (const [firstName, lastName] of [['Aza', 'Zaz'], ['asdf', 'Novák'], ['Jan', '123'], ['Test', 'Testovací']]) {
    const res = await request.post('/api/auth/register', { headers: cs, data: { email: `${unique('fake')}@example.com`, firstName, lastName } });
    expect(res.status(), `${firstName} ${lastName}`).toBe(400);
    expect((await res.json()).error).toBe('Zadejte prosím své skutečné jméno a příjmení.');
  }
  // Unusual real names pass.
  for (const [firstName, lastName] of [['Li', 'Ng'], ['Petr', 'Smrž'], ['Jean-Luc', "O'Neil"]]) {
    const res = await request.post('/api/auth/register', { headers: cs, data: { email: `${unique('real')}@example.com`, firstName, lastName } });
    expect(res.status(), `${firstName} ${lastName}`).toBe(200);
  }

  const { email } = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }), { firstName: 'Ota', lastName: 'Tao' });
  await login(page);
  await page.locator('[role=tab][data-tab=users]').click();
  const chip = userRow(page, email).locator('.chip', { hasText: 'podezřelé jméno' });
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('title', 'Ota Tao: jméno a příjmení mají stejná písmena');
});

test('the sites list says how each site was created, and its history how each version came', async ({ page, request }) => {
  const viaApi = unique('via');
  expect((await publishViaApi(request, viaApi)).status).toBe(200);
  expect((await publishViaApi(request, viaApi, '<h1>v2</h1>', { overwrite: '1' })).status).toBe(200);
  const { site: viaWeb } = await createAccount(request);
  await login(page);
  await page.locator('.filter[data-for="sites"]').fill(viaApi);
  await expect(siteRow(page, viaApi).locator('.site-size')).toContainText('vytvořeno přes API klíč (CLI, skripty)');
  await rowAction(siteRow(page, viaApi), 'audit');
  await expect(page.locator('#audit-rows')).toContainText('cesta: API klíč (CLI, skripty)');
  await page.locator('#audit-close').click();
  await page.locator('.filter[data-for="sites"]').fill(viaWeb);
  await expect(siteRow(page, viaWeb).locator('.site-size')).toContainText('vytvořeno přes web s potvrzením e-mailem');
});

test('every tab has its own address: reloading and going back stay on it', async ({ page, browser }) => {
  await login(page);
  await page.locator('[role=tab][data-tab=emails]').click();
  await expect(page).toHaveURL(/\/admin\/emails$/);
  await page.locator('[role=tab][data-tab=review]').click();
  await page.locator('#review-view [data-sub=reports]').click();
  await expect(page).toHaveURL(/\/admin\/review\/reports$/);
  await page.reload();
  await expect(page.locator('#report-rows').locator('xpath=ancestor::section')).toBeVisible();
  await expect(page.locator('[role=tab][data-tab=review]')).toHaveAttribute('aria-selected', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/review$/);
  await expect(page.locator('#review-view [data-sub=sites]')).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/emails$/);
  await expect(page.locator('[data-panel=emails]')).toBeVisible();
  // The sites views too.
  await page.locator('[role=tab][data-tab=sites]').click();
  await page.locator('#site-view [data-view=hidden]').click();
  await expect(page).toHaveURL(/\/admin\/sites\/hidden$/);
  await page.reload();
  await expect(page.locator('#site-view [data-view=hidden]')).toHaveAttribute('aria-pressed', 'true');
  // Old links with a # still lead to their tab.
  await page.goto('/admin#reports');
  await expect(page).toHaveURL(/\/admin\/review\/reports$/);
  // Nobody else gets these addresses.
  expect((await (await browser.newContext()).request.get('http://localhost:4317/admin/emails')).status()).toBe(404);
});

test('a measure keeps a copy of the site as it was, with its SHA-256, for the admin to download', async ({ page, playwright }) => {
  const crypto = require('crypto');
  const yauzl = require('yauzl');
  const { site: name, email } = await ownedSite(playwright);
  await login(page);
  const { items } = await (await page.request.get(`/api/admin/sites?q=${name}`)).json();
  const site = items.find((s) => s.name === name);

  const hide = await page.request.post(`/api/admin/sites/${site.id}/hide`, { headers: HEADERS, data: { reason: 'Skrytý text pro vyhledávače.', reasonEn: 'Hidden text for search engines.' } });
  expect(hide.status()).toBe(200);
  // Deleted afterwards: a second copy; the site's files are in the trash by then.
  await page.request.post(`/api/admin/sites/${site.id}/delete`, { headers: HEADERS, data: { reason: 'Spam.' } });
  const { evidence } = await (await page.request.get(`/api/admin/sites/${site.id}/evidence`)).json();
  expect(evidence.map((e) => e.measure)).toEqual(['siteDeleted', 'siteHidden']);
  expect(evidence[1]).toMatchObject({ site: name, files: 1 });

  const res = await page.request.get(`/api/admin/evidence/${evidence[1].id}`);
  expect(res.status()).toBe(200);
  const body = await res.body();
  expect(crypto.createHash('sha256').update(body).digest('hex')).toBe(evidence[1].sha256);
  expect(res.headers()['x-content-sha256']).toBe(evidence[1].sha256);
  const entries = await new Promise((resolve, reject) =>
    yauzl.fromBuffer(body, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const out = {};
      zip.on('entry', (entry) =>
        zip.openReadStream(entry, (e, stream) => {
          if (e) return reject(e);
          const chunks = [];
          stream.on('data', (c) => chunks.push(c)).on('end', () => ((out[entry.fileName] = Buffer.concat(chunks).toString()), zip.readEntry()));
        }),
      );
      zip.on('end', () => resolve(out));
      zip.readEntry();
    }),
  );
  expect(entries['site/index.html']).toContain('Owned');
  const meta = JSON.parse(entries['measure.json']);
  expect(meta).toMatchObject({ measure: 'siteHidden', by: 'admin', site: { name }, owner: { email }, reason: { cs: 'Skrytý text pro vyhledávače.' } });

  // In the site's history, with a download link.
  await page.reload();
  await page.locator('#site-view [data-view=deleted]').click();
  await page.locator('.filter[data-for=sites]').fill(name);
  const row = siteRow(page, name);
  await rowAction(row, 'audit');
  await expect(page.locator('#audit-rows .evidence-link')).toHaveCount(2);

  // Nobody else can download it.
  const other = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  await createAccount(other);
  expect((await other.get(`/api/admin/evidence/${evidence[1].id}`)).status()).toBe(404);
  await other.dispose();
});
