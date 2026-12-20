// @ts-check
const { test, expect } = require('./test');
const { createAccount, signInAsAdmin, HEADERS } = require('./helpers');

// The test servers' terms: 2021-01-01 is in force, 2099-01-01 is upcoming (tests/start-server.js).
const mails = async (request, email, subject = 'Změna podmínek') =>
  (await (await request.get('/api/dev/outbox')).json()).messages.filter((m) => m.to === email && m.kind === 'announcement' && m.subject.startsWith(subject));

test('a terms change goes to every account once; a repeat goes only to accounts that did not get it', async ({ page, playwright, request }) => {
  const first = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }));
  await signInAsAdmin(page);
  const effectiveOn = '2099-01-01';
  const input = { kind: 'terms', effectiveOn, textCs: 'Nově zakazujeme spam.\n\nA ještě něco.', textEn: 'Spam is now forbidden.' };

  const res = await page.request.post('/api/admin/announcements', { headers: HEADERS, data: input });
  expect(res.status(), await res.text()).toBe(200);
  const created = await res.json();
  expect(created.subjectCs).toBe('Změna podmínek použití freepages.dev');
  expect(created.total).toBeGreaterThanOrEqual(1);
  await expect.poll(async () => (await (await page.request.get('/api/admin/announcements')).json()).items.find((a) => a.id === created.id).status).toBe('done');

  await expect.poll(async () => (await mails(request, first.email)).length).toBe(1);
  const [mail] = await mails(request, first.email);
  expect(mail.subject).toBe('Změna podmínek použití freepages.dev / Changes to the freepages.dev terms of use');
  const day = new Date(`${effectiveOn}T12:00:00Z`);
  expect(mail.text).toContain(`Od ${day.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} platí nové podmínky`);
  expect(mail.text).toContain('Co se mění:\nNově zakazujeme spam.\n\nA ještě něco.');
  // The link goes to the new version, and the history of changes is there too.
  expect(mail.text).toContain('Přečíst nové podmínky: http://localhost:4317/podminky/2099-01-01');
  expect(mail.text).toContain('Všechny verze podmínek a jejich změny: http://localhost:4317/podminky/zmeny');
  expect(mail.text).toContain('Read the new terms: http://localhost:4317/podminky/2099-01-01');
  expect(mail.text).toContain('můžete smlouvu vypovědět smazáním účtu');
  expect(mail.text).toContain('--- Changes to the freepages.dev terms of use ---');
  expect(mail.text).toContain('Spam is now forbidden.');
  expect(mail.html).toContain('<b>Co se mění:</b>');

  // The same terms version again: refused, with when it went out.
  const again = await page.request.post('/api/admin/announcements', { headers: HEADERS, data: input });
  expect(again.status()).toBe(409);
  const refused = await again.json();
  expect(refused.code).toBe('announceSentBefore');
  expect(refused.earlier[0].id).toBe(created.id);

  // Accounts created since get it; nobody gets it twice.
  const second = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }));
  const onlyNew = await page.request.post('/api/admin/announcements', { headers: HEADERS, data: { ...input, onlyNew: true } });
  expect(onlyNew.status(), await onlyNew.text()).toBe(200);
  await expect.poll(async () => (await mails(request, second.email)).length).toBe(1);
  await new Promise((r) => setTimeout(r, 500));
  expect(await mails(request, first.email)).toHaveLength(1);
});

test('announcements are checked and only for the admin', async ({ page, request }) => {
  expect((await request.post('/api/admin/announcements', { headers: HEADERS, data: {} })).status()).toBe(404);
  await signInAsAdmin(page);
  const post = (data) => page.request.post('/api/admin/announcements', { headers: { ...HEADERS, 'Accept-Language': 'cs' }, data });
  const missing = await post({ kind: 'notice', subjectCs: 'Ahoj', subjectEn: 'Hi', textCs: 'Text' });
  expect(missing.status()).toBe(400);
  expect((await missing.json()).error).toBe('Vyplňte předmět a text v češtině i angličtině.');
  // Only a prepared version that does not apply yet.
  for (const effectiveOn of ['2021-01-01', '2098-05-05']) {
    const wrong = await post({ kind: 'terms', effectiveOn, textCs: 'a', textEn: 'b' });
    expect((await wrong.json()).error).toBe('Vyberte připravenou verzi podmínek, která ještě neplatí.');
  }
  const link = await post({ kind: 'notice', subjectCs: 'A', subjectEn: 'B', textCs: 'a', textEn: 'b', link: 'javascript:alert(1)' });
  expect(link.status()).toBe(400);
});

test('the Announcements tab sends a notice and warns before sending it again', async ({ page, playwright, request }) => {
  const someone = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }));
  await signInAsAdmin(page);
  await page.goto('/admin');
  await page.locator('[data-tab=announce]').click();
  const panel = page.locator('[data-panel=announce]');
  // A terms change offers the prepared version and fills in its changes.
  await expect(panel.locator('input[name=subjectCs]')).toHaveValue('Změna podmínek použití freepages.dev');
  await expect(panel.locator('select[name=effectiveOn] option')).toHaveText(['Platí od 1. ledna 2099']);
  await expect(panel.locator('textarea[name=textCs]')).toHaveValue('- Změna 2099-01-01.\n- Druhá změna.');
  await expect(panel.locator('textarea[name=textEn]')).toHaveValue('- Change 2099-01-01.\n- Second change.');
  await expect(panel.locator('#announce-date-hint')).toHaveText('Podmínky slibují oznámení aspoň 30 dní předem. E-mail odkáže na http://localhost:4317/podminky/2099-01-01.');
  await expect(panel.locator('input[name=link]')).toBeHidden();

  const subject = `Údržba ${Date.now()}`;
  await panel.locator('[data-kind=notice]').click();
  await expect(panel.locator('input[name=effectiveOn]')).toBeHidden();
  await expect(panel.locator('input[name=subjectCs]')).toHaveValue('');
  await panel.locator('input[name=subjectCs]').fill(subject);
  await panel.locator('input[name=subjectEn]').fill('Maintenance');
  await panel.locator('textarea[name=textCs]').fill('V sobotu bude služba hodinu nedostupná.');
  await panel.locator('textarea[name=textEn]').fill('The service will be down for an hour on Saturday.');
  await expect(panel.locator('#announce-earlier')).toBeHidden();
  await expect(panel.locator('#announce-send')).toHaveText(/^Poslat všem \(\d+\)$/);
  await panel.locator('#announce-send').click();
  await page.locator('#ui-dialog [data-ui=ok]').click();
  await expect(page.locator('.toast')).toContainText('Odesílání začalo.');
  const row = panel.locator('#announce-rows tr').filter({ hasText: subject });
  await expect(row).toContainText(/Odesláno \d+ z \d+/);
  await expect.poll(async () => (await mails(request, someone.email, subject)).map((m) => m.subject)).toEqual([`${subject} / Maintenance`]);

  // The same subject again: the form says it went out already, and sending
  // offers only the accounts that do not have it (none here).
  await panel.locator('input[name=subjectCs]').fill(subject);
  await expect(panel.locator('#announce-earlier')).toContainText('Tohle oznámení už odešlo');
});

test('the terms page shows the version in force, announces the next one and keeps the history', async ({ page, request }) => {
  await page.goto('/podminky');
  const cs = page.locator('[data-lang=cs]');
  await expect(cs.locator('.lead')).toHaveText('Platné od 1. 1. 2021');
  await expect(cs.locator('.terms-note')).toContainText('Od 1. ledna 2099 platí nová verze podmínek.');
  await cs.locator('.terms-note a', { hasText: 'Přečíst novou verzi' }).click();
  await expect(page).toHaveURL('/podminky/2099-01-01');
  await expect(cs.locator('.lead')).toHaveText('Platné od 1. 1. 2099');
  await expect(cs.locator('.terms-note')).toContainText('Tato verze bude platit od 1. ledna 2099.');
  // "Co se mění" opens the changes in a dialog.
  await cs.locator('.terms-note a', { hasText: 'Co se mění' }).click();
  const dialog = page.locator('#terms-changes-cs');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('h2')).toHaveText('Co se mění od 1. ledna 2099');
  await expect(dialog.locator('li')).toHaveText(['Změna 2099-01-01.', 'Druhá změna.']);
  await dialog.locator('[data-close]').click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL('/podminky/2099-01-01');

  await page.goto('/podminky/2020-01-01');
  await expect(cs.locator('.terms-note')).toContainText('Toto je starší verze podmínek. Platila od 1. ledna 2020 do 31. prosince 2020.');

  await page.goto('/podminky/zmeny');
  await expect(cs.locator('h1')).toHaveText('Změny podmínek použití');
  await expect(cs.locator('h2')).toHaveText(['Verze platná od 1. ledna 2099 připravovaná', 'Verze platná od 1. ledna 2021 platí teď', 'Verze platná od 1. ledna 2020 starší']);
  await expect(cs.locator('li').first()).toHaveText('Změna 2099-01-01.');
  await expect(cs.locator('a', { hasText: 'Celé znění' }).first()).toHaveAttribute('href', '/podminky/2099-01-01');
  // English too, and an unknown version is not found.
  expect(await (await request.get('/terms/changes?lang=en')).text()).toContain('Version effective from 1 January 2021');
  expect((await request.get('/podminky/2019-01-01')).status()).toBe(404);
  // Agents get the version in force as Markdown.
  expect(await (await request.get('/podminky.md?lang=cs')).text()).toContain('Platné od 1. 1. 2021');
});

test('every real terms version has its page, matching date and changes in both languages', async () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'terms');
  const versions = JSON.parse(fs.readFileSync(path.join(dir, 'versions.json'), 'utf8'));
  for (const v of versions) {
    const html = fs.readFileSync(path.join(dir, `${v.effective}.html`), 'utf8');
    const [y, m, d] = v.effective.split('-').map(Number);
    expect(html, v.effective).toContain(`Platné od ${d}. ${m}. ${y}`);
    expect(v.changes.cs.length, v.effective).toBeGreaterThan(0);
    expect(v.changes.en.length, v.effective).toBe(v.changes.cs.length);
  }
});

test('the e-mail preview opens as the e-mail itself, with its styles', async ({ page, context }) => {
  await signInAsAdmin(page);
  await page.goto('/admin#announce');
  await page.locator('[data-tab=announce]').click();
  await page.locator('#announce-kind [data-kind=notice]').click();
  await page.locator('[name=subjectCs]').fill('Údržba');
  await page.locator('[name=subjectEn]').fill('Maintenance');
  await page.locator('[name=textCs]').fill('V sobotu nepojedeme.');
  await page.locator('[name=textEn]').fill('Down on Saturday.');
  const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('#announce-preview').click()]);
  await tab.waitForLoadState();
  await expect(tab.locator('h1')).toHaveText('Údržba');
  // The inline styles apply (the admin page's policy would block them).
  expect(await tab.locator('h1').evaluate((el) => getComputedStyle(el).fontWeight)).toBe('700');
  await expect(tab.locator('h2')).toHaveText('Maintenance');
  // Only the admin gets the preview.
  const url = tab.url();
  expect((await (await context.browser().newContext()).request.get(url)).status()).toBe(404);
});
