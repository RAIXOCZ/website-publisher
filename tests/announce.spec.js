// @ts-check
const { test, expect } = require('./test');
const { createAccount, signInAsAdmin, HEADERS } = require('./helpers');

// A terms version of its own per test (the effective day identifies it).
const futureDay = () => new Date(Date.now() + (40 + Math.floor(Math.random() * 3000)) * 86400_000).toISOString().slice(0, 10);
const mails = async (request, email, subject = 'Změna podmínek') =>
  (await (await request.get('/api/dev/outbox')).json()).messages.filter((m) => m.to === email && m.kind === 'announcement' && m.subject.startsWith(subject));

test('a terms change goes to every account once; a repeat goes only to accounts that did not get it', async ({ page, playwright, request }) => {
  const first = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }));
  await signInAsAdmin(page);
  const effectiveOn = futureDay();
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
  expect(mail.text).toContain('Přečíst nové podmínky: http://localhost:4317/podminky');
  expect(mail.text).toContain('můžete smlouvu vypovědět smazáním účtu');
  expect(mail.text).toContain('In English: Changes to the freepages.dev terms of use');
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
  const past = await post({ kind: 'terms', effectiveOn: '2020-01-01', textCs: 'a', textEn: 'b' });
  expect((await past.json()).error).toBe('Datum účinnosti musí být v budoucnu.');
  const link = await post({ kind: 'notice', subjectCs: 'A', subjectEn: 'B', textCs: 'a', textEn: 'b', link: 'javascript:alert(1)' });
  expect(link.status()).toBe(400);
});

test('the Announcements tab sends a notice and warns before sending it again', async ({ page, playwright, request }) => {
  const someone = await createAccount(await playwright.request.newContext({ baseURL: 'http://localhost:4317' }));
  await signInAsAdmin(page);
  await page.goto('/admin');
  await page.locator('[data-tab=announce]').click();
  const panel = page.locator('[data-panel=announce]');
  // A terms change starts 30 days ahead with the usual subject.
  await expect(panel.locator('input[name=subjectCs]')).toHaveValue('Změna podmínek použití freepages.dev');
  await expect(panel.locator('#announce-date-hint')).toHaveText('Podmínky slibují oznámení aspoň 30 dní předem.');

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
