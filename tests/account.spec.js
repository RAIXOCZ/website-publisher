// @ts-check
const { test, expect } = require('./test');
const { rowAction, HEADERS, htmlFile, unique, uniqueEmail, lastMail, mailToken, createAccount, signIn, answerModal, clipboard } = require('./helpers');

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

test('signing in with an e-mail link', async ({ page, browser, request }) => {
  const { email } = await createAccount(request);
  await page.goto('/ucet');
  await expect(page.locator('#signin')).toBeVisible();
  await expect(page.locator('#account')).toBeHidden();
  await page.locator('#signin-form input[name=email]').fill(email);
  await page.locator('#signin-form button').click();
  await expect(page.locator('#signin-sent')).toContainText(email);

  const mail = await lastMail(request, email, 'login');
  expect(mail.subject).toBe('Přihlášení do freepages.dev');
  expect(mail.text).toContain('30 minut');
  await page.goto(new URL(mail.params.link).pathname);
  // A sign-in link signs in right away, no button to press.
  await expect(page).toHaveURL('/ucet');
  await expect(page.locator('#account-email')).toContainText(email);

  // Signing out ends the session.
  await page.locator('#logout').click();
  await expect(page).toHaveURL('/');
  await page.goto('/ucet');
  await expect(page.locator('#signin')).toBeVisible();
});

test('signing in with an unknown e-mail looks the same, but the e-mail says there is no account', async ({ page, request }) => {
  const email = uniqueEmail('nobody');
  await page.goto('/');
  await page.locator('#login-inline a').click();
  await expect(page).toHaveURL('/ucet');
  await page.locator('#signin-form input[name=email]').fill(email);
  await page.locator('#signin-form button').click();
  await expect(page.locator('#signin-sent')).toContainText(email);
  const mail = await lastMail(request, email);
  expect(mail.kind).toBe('loginNoAccount');
  expect(mail.params.link).toBeUndefined();
});

test('an invalid or used link cannot be consumed', async ({ page, request }) => {
  await page.goto('/email/not-a-real-token');
  await expect(page.locator('#confirm-title')).toHaveText('Odkaz nelze použít');
  const res = await request.post('/api/auth/consume', { headers: HEADERS, data: { token: 'nope' } });
  expect(res.status()).toBe(410);
});

test('the account page shows sites, lets you change your name and rename or delete sites', async ({ page, request }) => {
  const { email, site } = await signIn(page);
  await page.goto('/ucet');
  await expect(page.locator('#account-name')).toHaveText('Tomáš Uher');
  await expect(page.locator('#account-email')).toContainText(email);

  const card = page.locator(`#sites .site-card[data-name="${site}"]`);
  await expect(card).toBeVisible();
  await expect(card.locator('[data-action=edit]')).toHaveAttribute('href', `/?edit=${site}`);

  // Each part of the account is its own page in the side navigation.
  await page.locator('.account-side a[href="#udaje"]').click();
  await expect(page).toHaveURL('/ucet#udaje');
  await expect(card).toBeHidden();
  await expect(page.locator('.account-side a[href="#udaje"]')).toHaveAttribute('aria-current', 'page');
  await page.locator('#profile input[name=firstName]').fill('Jana');
  await page.locator('#profile input[name=lastName]').fill('Nováková');
  await page.locator('#profile button').click();
  await expect(page.locator('.toast')).toHaveText('Uloženo');
  await expect(page.locator('#account-name')).toHaveText('Jana Nováková');

  await page.goBack();
  await expect(card).toBeVisible();
  const renamed = unique('renamed');
  await rowAction(card, 'rename');
  const rename = await answerModal(page, renamed);
  expect(rename.title).toBe('Přejmenovat web');
  await expect(page.locator(`#sites .site-card[data-name="${renamed}"]`)).toBeVisible();
  expect((await request.get(`/${renamed}/`)).status()).toBe(200);
  expect((await request.get(`/${site}/`)).status()).toBe(404);

  await rowAction(page.locator(`#sites .site-card[data-name="${renamed}"]`), 'delete');
  const confirmDelete = await answerModal(page, true);
  expect(confirmDelete.title).toBe(`Smazat web ${renamed}?`);
  expect(confirmDelete.text).toContain('90 dní');
  await expect(page.locator('#sites-empty')).toBeVisible();
  expect((await request.get(`/${renamed}/`)).status()).toBe(404);
});

test('the activity history lists actions without e-mail or IP addresses', async ({ page }) => {
  const { email } = await signIn(page);
  await page.goto('/ucet#historie');
  const rows = page.locator('#audit tr');
  await expect(rows.first()).toBeVisible();
  const text = await page.locator('#audit').textContent();
  expect(text).toContain('Účet vytvořen');
  expect(text).toContain('E-mail potvrzen');
  expect(text).toContain('Web zveřejněn');
  expect(text).not.toMatch(/127\.0\.0\.1|::1/);
  expect(text).not.toContain(email);

  const { events } = await (await page.request.get('/api/me/audit')).json();
  expect(JSON.stringify(events)).not.toContain('@');
  expect(JSON.stringify(events)).not.toMatch(/127\.0\.0\.1|::1/);
  expect(events.every((e) => e.ip === null)).toBe(true);
});

test('API tokens publish and update sites with curl, and can be revoked', async ({ page, playwright }) => {
  await signIn(page);
  await page.goto('/ucet#api-klice');
  await expect(page.locator('#tokens-empty')).toBeVisible();
  await page.locator('#token-form input[name=name]').fill('notebook');
  await page.locator('#token-form button').click();
  await expect(page.locator('#token-new')).toBeVisible();
  const token = (await page.locator('#token-value').textContent()) || '';
  expect(token).toMatch(/^fp_[\w-]{30,}$/);
  await page.locator('#token-copy').click();
  expect(await clipboard(page)).toBe(token);
  await expect(page.locator('#tokens tr')).toHaveCount(1);
  await expect(page.locator('#tokens')).toContainText('notebook');

  // A plain HTTP client, like curl: no cookies, no special headers.
  const curl = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const name = unique('cli');
  const auth = { Authorization: `Bearer ${token}` };
  let res = await curl.post('/api/sites', { headers: auth, multipart: { name, f: htmlFile('<h1>From CLI</h1>') } });
  expect(res.status()).toBe(200);
  expect(await (await curl.get(`/${name}/`)).text()).toContain('From CLI');

  res = await curl.post('/api/sites', {
    headers: auth,
    multipart: { name, overwrite: '1', exact: '1', p: 'docs/index.html', f: htmlFile('<h1>Docs</h1>') },
  });
  expect((await res.json()).replaced).toBe(true);
  expect(await (await curl.get(`/${name}/docs/`)).text()).toContain('Docs');

  // A key without a name is called "API Klíč"; keys are revoked with "Odvolat".
  await page.locator('#token-form button').click();
  await expect(page.locator('#tokens tr')).toHaveCount(2);
  await expect(page.locator('#tokens')).toContainText('API Klíč');
  await page.locator('#tokens tr', { hasText: 'API Klíč' }).locator('button').click();
  await answerModal(page, true);
  await expect(page.locator('#tokens tr')).toHaveCount(1);

  await page.reload();
  await expect(page.locator('#tokens')).toContainText('právě teď');
  await expect(page.locator('#tokens button')).toHaveText('Odvolat');
  await page.locator('#tokens button').click();
  await answerModal(page, false);
  await expect(page.locator('#tokens tr')).toHaveCount(1);
  await page.locator('#tokens button').click();
  expect((await answerModal(page, true)).text).toContain('notebook');
  await expect(page.locator('#tokens-empty')).toBeVisible();
  res = await curl.post('/api/sites', { headers: auth, multipart: { name: unique('cli'), f: htmlFile('x') } });
  expect(res.status()).toBe(400); // no account any more → asked for an e-mail
  await curl.dispose();
});

test('deleting the account needs the e-mail link; data is kept but the e-mail can sign up again', async ({ page, request }) => {
  const { email, site } = await signIn(page);
  await page.goto('/ucet#smazani');
  await expect(page.locator('#delete-text')).toContainText('90 dní');
  await expect(page.locator('#delete-text')).toContainText('martin@freepages.dev');
  await page.locator('#delete-account').click();
  await answerModal(page, true);
  await expect(page.locator('#delete-sent')).toContainText(email);
  // Nothing happens until the link is used.
  expect((await request.get(`/${site}/`)).status()).toBe(200);

  const mail = await lastMail(request, email, 'deleteAccount');
  expect(mail.text).toContain('90');
  await page.goto(new URL(mail.params.link).pathname);
  await expect(page.locator('#confirm-title')).toHaveText('Smazat účet');
  await page.locator('#confirm-button').click();

  await expect(page).toHaveURL('/');
  await expect(page.locator('#notice')).toContainText('90 dní');
  await expect(page.locator('#nav-account')).toHaveText('Přihlásit se');
  expect((await request.get(`/${site}/`)).status()).toBe(404);

  // A new account with the same e-mail starts empty.
  const again = await createAccount(page.request, { email });
  await page.goto('/ucet');
  await expect(page.locator('#sites .site-card')).toHaveCount(1);
  await expect(page.locator(`#sites .site-card[data-name="${again.site}"]`)).toBeVisible();
  await expect(page.locator('#audit')).not.toContainText('Žádost o smazání účtu');
});

test('publishing confirmation for an existing account adds the site to it', async ({ page, request, playwright }) => {
  const other = await playwright.request.newContext({ baseURL: 'http://localhost:4317' });
  const { email } = await createAccount(other);
  await other.dispose();
  const name = unique('second');
  const res = await request.post('/api/sites', {
    headers: HEADERS,
    multipart: { name, email, f: htmlFile('<h1>Second</h1>') }, // no names needed for an existing account
  });
  expect((await res.json()).pending).toBe(true);
  const token = await mailToken(request, email, 'publish');
  await page.goto(`/email/${token}`);
  await page.locator('#confirm-button').click();
  await expect(page.locator('#result-title')).toHaveText(`Web ${name} je online`);
  await expect(page.locator('#my-list .site-card')).toHaveCount(2);
});

test('an account can be created without uploading a site', async ({ page, request }) => {
  const email = uniqueEmail('reg');
  await page.goto('/ucet');
  const form = page.locator('#register-form');
  await form.locator('[name=email]').fill(email);
  await form.locator('[name=firstName]').fill('Eva');
  await form.locator('[name=lastName]').fill('Malá');
  await form.locator('button[type=submit]').click();
  await expect(page.locator('#signin-sent')).toContainText(email);
  await expect(page.locator('#signin-sent h2')).toHaveText('Zkontrolujte e-mail');
  await expect(page.locator('#signin')).toBeHidden();
  // "Zadat jiný e-mail" goes back to both forms.
  await page.locator('#signin-sent .sent-back').click();
  await expect(page.locator('#signin')).toBeVisible();
  await expect(page.locator('#signin-sent')).toBeHidden();

  const mail = await lastMail(request, email, 'register');
  expect(mail.subject).toBe('Potvrďte registraci do freepages.dev');
  await page.goto(new URL(mail.params.link).pathname);
  await expect(page.locator('#confirm-title')).toHaveText('Vytvořit účet');
  await page.locator('#confirm-button').click();
  await expect(page).toHaveURL('/ucet');
  await expect(page.locator('.toast')).toHaveText('Vítejte! Účet je vytvořený.');
  await expect(page.locator('#account-name')).toHaveText('Eva Malá');
  await expect(page.locator('#sites-empty')).toBeVisible();

  // Registering again with the same address just sends a sign-in link.
  await request.post('/api/auth/register', { headers: HEADERS, data: { email, firstName: 'Xaver', lastName: 'Ypsilon' } });
  expect((await lastMail(request, email)).kind).toBe('login');
  // Names are required.
  const bad = await request.post('/api/auth/register', { headers: HEADERS, data: { email: uniqueEmail() } });
  expect(bad.status()).toBe(400);
});

test('the e-mail can be sent again after a minute', async ({ page, request }) => {
  await page.clock.install();
  const email = uniqueEmail('again');
  await page.goto('/ucet');
  const form = page.locator('#register-form');
  await form.locator('[name=firstName]').fill('Eva');
  await form.locator('[name=lastName]').fill('Znovu');
  await form.locator('[name=email]').fill(email);
  await form.locator('button[type=submit]').click();
  const again = page.locator('#sent-again');
  await expect(again).toBeDisabled();
  await expect(again).toHaveText('Poslat znovu za 60 s');
  await page.clock.runFor(30_000);
  await expect(again).toHaveText('Poslat znovu za 30 s');
  await page.clock.runFor(30_000);
  await expect(again).toBeEnabled();
  await expect(again).toHaveText('Poslat e-mail znovu');

  const count = async () => (await (await request.get('/api/dev/outbox')).json()).messages.filter((m) => m.to === email).length;
  expect(await count()).toBe(1);
  await again.click();
  await expect(page.locator('.toast')).toHaveText('E-mail jsme poslali znovu.');
  await expect.poll(count).toBe(2);
  await expect(again).toBeDisabled();
});

test('a site has the same actions on the home page as on the account page', async ({ page, request }) => {
  const { site } = await signIn(page);
  const actions = (card) => card.locator('[data-action]:not([hidden])').evaluateAll((els) => els.map((el) => el.dataset.action));

  await page.goto('/ucet');
  const accountCard = page.locator(`#sites .site-card[data-name="${site}"]`);
  await expect(accountCard).toBeVisible();
  const onAccount = await actions(accountCard);
  expect(onAccount.length).toBeGreaterThan(0);
  await page.goto('/');
  const card = page.locator(`#my-list .site-card[data-name="${site}"]`);
  await expect(card).toBeVisible();
  expect(await actions(card)).toEqual(onAccount);

  // Renaming works from the home page too.
  const renamed = unique('renamed');
  await rowAction(card, 'rename');
  await answerModal(page, renamed);
  await expect(page.locator(`#my-list .site-card[data-name="${renamed}"]`)).toBeVisible();
  expect((await request.get(`/${renamed}/`)).status()).toBe(200);
});
