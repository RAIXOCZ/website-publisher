// @ts-check
const { test, expect } = require('./test');
const { ADMIN_EMAIL, HEADERS, unique, uniqueEmail, createAccount, lastMail, signInAsAdmin } = require('./helpers');

// A site owned by a fresh account (created through its own request context).
async function ownedSite(playwright) {
  const ctx = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const account = await createAccount(ctx, { site: unique('reported'), html: '<h1>Bank login</h1>' });
  await ctx.dispose();
  return account;
}

test('anyone can report a site; the reporter and the admin get an e-mail', async ({ page, playwright, request }) => {
  const { site } = await ownedSite(playwright);
  const email = uniqueEmail();
  await page.goto(`/nahlasit?site=${site}`);
  await expect(page.locator('h1')).toHaveText('Nahlásit web');
  const form = page.locator('#report-form');
  await expect(form.locator('[name=url]')).toHaveValue(site);

  await expect(page.locator('#report-site')).toHaveText(`Nahlašujete web ${site}.`);

  // An address without a site says so before anything is sent.
  await form.locator('[name=url]').fill('https://example.com/whatever');
  await expect(page.locator('#report-site')).toHaveText(/žádný web na freepages\.dev neexistuje/);
  await form.locator('button[type=submit]').click();
  await expect(page.locator('#report-sent')).toBeHidden();

  // Name and e-mail are needed, except for reports of child sexual abuse.
  await form.locator('[name=url]').fill(`http://localhost:4317/${site}/login.html`);
  await expect(page.locator('#report-site')).toHaveText(`Nahlašujete web ${site}.`);
  await form.locator('[name=category]').selectOption('phishing');
  await form.locator('[name=explanation]').fill('Fake bank login page asking for card numbers.');
  await form.locator('[name=goodFaith]').check();
  await form.locator('button[type=submit]').click();
  await expect(form.locator('.alert')).toHaveText('Zadejte své jméno a e-mail.');

  await form.locator('[name=name]').fill('Jana Nováková');
  await form.locator('[name=email]').fill(email);
  await form.locator('button[type=submit]').click();
  await expect(page.locator('#report-sent')).toBeVisible();
  await expect(page.locator('#report-sent-text')).toContainText(email);

  const receipt = await lastMail(request, email, 'reportReceived');
  expect(receipt.text).toContain('phishing nebo podvod');
  // Other tests report sites at the same time: find the e-mail about this one.
  let admin;
  await expect.poll(async () => {
    const { messages } = await (await request.get('/api/dev/outbox')).json();
    admin = messages.find((m) => m.to === ADMIN_EMAIL && m.kind === 'adminReport' && m.subject === `Nahlášení: ${site}`);
    return Boolean(admin);
  }).toBe(true);
  expect(admin.text).toContain('Fake bank login page');
  expect(admin.text).toContain('/admin#reports');
});

test('reports of child sexual abuse may be anonymous; the form is checked', async ({ request, playwright }) => {
  const { site } = await ownedSite(playwright);
  const send = (data) => request.post('/api/reports', { headers: HEADERS, data });
  const base = { url: site, category: 'csam', explanation: 'Something terrible here.', goodFaith: true };
  expect((await send(base)).status()).toBe(200);
  // Only published sites can be reported.
  const missing = await send({ ...base, url: 'https://example.com/x' });
  expect(missing.status()).toBe(400);
  expect((await missing.json()).error).toContain('Only published sites can be reported');
  expect((await send({ ...base, url: unique('nosuch') })).status()).toBe(400);
  expect((await send({ ...base, goodFaith: false })).status()).toBe(400);
  expect((await send({ ...base, category: 'nonsense' })).status()).toBe(400);
  expect((await send({ ...base, explanation: 'short' })).status()).toBe(400);
  expect((await send({ ...base, url: '' })).status()).toBe(400);
  expect((await send({ ...base, category: 'other' })).status()).toBe(400); // no contact
});

test('the admin sees reports, browses the files, and tells the reporter the decision', async ({ page, playwright, request }) => {
  const { site } = await ownedSite(playwright);
  const email = uniqueEmail();
  const sent = await request.post('/api/reports', {
    headers: HEADERS,
    data: { url: `http://localhost:4317/${site}/`, category: 'malware', explanation: `Site ${site} serves a virus.`, name: 'Petr', email, goodFaith: true },
  });
  expect(sent.status()).toBe(200);
  // A bare name also finds the site.
  const named = await request.post('/api/reports', {
    headers: HEADERS,
    data: { url: site, category: 'malware', explanation: `Second report about ${site}.`, name: 'Petr', email, goodFaith: true },
  });
  const { id } = await named.json();

  await signInAsAdmin(page);
  await page.goto('/admin#reports');
  await expect(page.locator('[data-panel=reports]')).toBeVisible();
  await expect(page.locator('#count-reports')).toHaveClass(/count-alert/);
  const row = page.locator(`#report-rows tr[data-id="${id}"]`);
  await expect(row.locator('.site-name')).toContainText(site);
  await expect(row.locator('.site-name')).toContainText('Malware nebo škodlivý software');
  await expect(row).toContainText(email);

  await row.locator('[data-action=files]').click();
  await expect(page.locator('#files-content pre')).toHaveText('<h1>Bank login</h1>');
  await page.locator('#files-close').click();

  await row.locator('[data-action=close]').click();
  await expect(page.locator('#ui-dialog .ui-text')).toContainText(`Oznamovateli (${email})`);
  await page.locator('#ui-dialog .ui-area').fill('Web jsme smazali.');
  await page.locator('#ui-dialog [data-ui=ok]').click();
  await expect(row).toHaveCount(0); // only open reports are listed
  const decision = await lastMail(request, email, 'reportDecision');
  expect(decision.text).toContain('Web jsme smazali.');
  expect(decision.text).toContain(`(číslo ${id})`);

  await page.locator('#show-closed-reports').check();
  await expect(row).toContainText('vyřízeno');
  await expect(row).toContainText('→ Web jsme smazali.');
});

test('the admin removes a reported site: its address says why and the name stays blocked', async ({ page, playwright, request }) => {
  const { site, email: ownerEmail } = await ownedSite(playwright);
  const email = uniqueEmail();
  const sent = await request.post('/api/reports', {
    headers: HEADERS,
    data: { url: site, category: 'phishing', explanation: 'Fake bank login page.', name: 'Eva', email, goodFaith: true },
  });
  const { id } = await sent.json();

  await signInAsAdmin(page);
  await page.goto('/admin#reports');
  const row = page.locator(`#report-rows tr[data-id="${id}"]`);
  await row.locator('[data-action=take-down]').click();
  const dialog = page.locator('#takedown-dialog');
  await expect(dialog.locator('h2')).toHaveText(`Odstranit web ${site}`);
  await dialog.locator('[name=reasonCs]').fill('Phishing: napodobovala přihlášení do banky.');
  await dialog.locator('[name=reasonEn]').fill('Phishing: imitated a bank login.');
  await dialog.locator('button[value=ok]').click();
  await expect(row).toHaveCount(0); // the report is handled too

  // The address shows why, in Czech and English, on every path.
  for (const path of [`/${site}/`, `/${site}/login.html`]) {
    const res = await request.get(path);
    expect(res.status()).toBe(410);
    const html = await res.text();
    expect(html).toContain('Tento web byl odstraněn');
    expect(html).toContain('Phishing: napodobovala přihlášení do banky.');
    expect(html).toContain('This site has been removed');
    expect(html).toContain('Phishing: imitated a bank login.');
  }
  // The owner and the reporter hear the reason.
  expect((await lastMail(request, ownerEmail, 'measure')).text).toContain('napodobovala přihlášení do banky');
  expect((await lastMail(request, email, 'reportDecision')).text).toContain(`Web ${site} jsme smazali`);

  // Nobody can publish under the name, not even its former owner or the admin.
  const again = await page.request.post('/api/sites', { headers: HEADERS, multipart: { name: site, f: { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>Back</h1>') } } });
  expect(again.status()).toBe(400);
  expect((await again.json()).error).toContain('can no longer be used');
  const check = await (await request.get(`/api/check-name?name=${site}`)).json();
  expect(check.error).toContain('can no longer be used');
  // It cannot be reported again either: there is no site.
  expect((await request.post('/api/reports', { headers: HEADERS, data: { url: site, category: 'csam', explanation: 'Again and again.', goodFaith: true } })).status()).toBe(400);

  // The admin can free the address again.
  await page.goto('/admin');
  await page.locator('#site-view [data-view=deleted]').click();
  const siteRow = page.locator('#site-rows tr').filter({ has: page.locator('.site-name span', { hasText: new RegExp(`^${site}$`) }) });
  await expect(siteRow).toContainText('stránka o smazání');
  await siteRow.locator('.more-btn').click();
  await siteRow.locator('[data-action=lift]').click();
  await page.locator('#ui-dialog [data-ui=ok]').click();
  await expect(siteRow).not.toContainText('stránka o smazání');
  expect((await request.get(`/${site}/`)).status()).toBe(404);
  expect((await (await request.get(`/api/check-name?name=${site}`)).json()).error).toBeFalsy();
});

test('reports and their decisions are for the admin only', async ({ request }) => {
  expect((await request.get('/api/admin/reports')).status()).toBe(404);
  expect((await request.post('/api/admin/reports/1/close', { headers: HEADERS, data: {} })).status()).toBe(404);
});
