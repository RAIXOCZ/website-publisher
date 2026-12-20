// @ts-check
const { test, expect } = require('./test');
const { ADMIN_EMAIL, HEADERS, unique } = require('./helpers');

// The :4324 server sends e-mails to a stand-in for Resend (tests/start-server.js),
// which can be told to refuse them. Its state is shared, so these run in order.
const BASE = 'http://localhost:4324';
const RESEND = 'http://localhost:4325';
test.describe.configure({ mode: 'serial' });

const sent = async (request) => (await request.get(`${RESEND}/sent`)).json();
const refuseNext = (request, status, name, times = 1) => request.post(`${RESEND}/fail`, { data: { times, status, name } });
const emails = async (page, query = '') => (await (await page.request.get(`${BASE}/api/admin/emails?${query}`)).json());
const emailTo = async (page, to) => (await emails(page, `q=${encodeURIComponent(to)}`)).items[0];

async function signIn(page) {
  const before = (await sent(page.request)).length;
  await page.request.post(`${BASE}/api/auth/login`, { headers: HEADERS, data: { email: ADMIN_EMAIL } });
  let token;
  await expect.poll(async () => {
    const mail = (await sent(page.request)).slice(before).find((m) => m.to[0] === ADMIN_EMAIL);
    token = mail?.text.match(/\/email\/(\S+)/)?.[1];
    return Boolean(token);
  }).toBe(true);
  expect((await page.request.post(`${BASE}/api/auth/consume`, { headers: HEADERS, data: { token } })).ok()).toBe(true);
}
const login = (page, email) => page.request.post(`${BASE}/api/auth/login`, { headers: HEADERS, data: { email } });

test('an e-mail Resend refuses for its rate limit waits in the queue and goes out by itself', async ({ page }) => {
  await signIn(page);
  const to = `${unique('rate')}@example.com`;
  await refuseNext(page.request, 429, 'rate_limit_exceeded');
  // The person asking does not notice: the e-mail only comes a moment later.
  expect((await login(page, to)).ok()).toBe(true);
  expect(await emailTo(page, to)).toMatchObject({ status: 'queued', error: 'rate_limit_exceeded', kind: 'loginNoAccount' });
  await expect.poll(async () => (await emailTo(page, to)).status, { timeout: 15_000 }).toBe('sent');
  expect((await sent(page.request)).filter((m) => m.to[0] === to)).toHaveLength(1);
});

test('over the daily quota, e-mails wait; the admin can send one right away', async ({ page, context }) => {
  await signIn(page);
  const first = `${unique('quota')}@example.com`;
  const second = `${unique('quota')}@example.com`;
  await refuseNext(page.request, 429, 'daily_quota_exceeded');
  expect((await login(page, first)).ok()).toBe(true);
  // The next one is not even tried while the quota is used up.
  const count = (await sent(page.request)).length;
  expect((await login(page, second)).ok()).toBe(true);
  expect(await emailTo(page, second)).toMatchObject({ status: 'queued', attempts: 0 });
  expect((await sent(page.request)).length).toBe(count);
  const list = await emails(page, 'status=queued');
  expect(list.pausedUntil).toBeTruthy();
  expect(list.queued).toBeGreaterThanOrEqual(2);

  await page.goto(`${BASE}/admin#emails`);
  await expect(page.locator('#emails-paused')).toContainText('vyčerpaný');
  await expect(page.locator('#count-emails')).toBeVisible();
  const row = page.locator('#email-rows tr').filter({ hasText: first });
  await expect(row.locator('.chip').nth(1)).toHaveText('ve frontě');
  await expect(row).toContainText('Přihlášení bez účtu');
  await expect(row.locator('.email-note')).toContainText('Další pokus');

  // The e-mail as its recipient sees it.
  const [tab] = await Promise.all([context.waitForEvent('page'), row.locator('[data-action=view]').click()]);
  await tab.waitForLoadState();
  await expect(tab.locator('h1')).toBeVisible();
  expect(await tab.locator('h1').evaluate((el) => getComputedStyle(el).fontWeight)).toBe('700');
  await tab.close();

  await row.locator('[data-action=retry]').click();
  await expect(page.locator('.toast')).toHaveText('E-mail je odeslaný.');
  expect((await emailTo(page, first)).status).toBe('sent');
  // Trying again lifts the pause: the rest of the queue follows.
  await expect.poll(async () => (await emailTo(page, second)).status, { timeout: 15_000 }).toBe('sent');
  expect((await emails(page)).pausedUntil).toBeNull();
});

test('an e-mail Resend will not take fails at once and is listed as not sent', async ({ page }) => {
  await signIn(page);
  const to = `${unique('bad')}@example.com`;
  await refuseNext(page.request, 422, 'validation_error');
  expect((await login(page, to)).ok()).toBe(false);
  expect(await emailTo(page, to)).toMatchObject({ status: 'failed', error: 'validation_error' });
  expect((await emails(page, 'status=failed')).items.map((e) => e.to)).toContain(to);
});

test('sign-in links are listed without their text', async ({ page }) => {
  await signIn(page);
  const [mine] = (await emails(page, `q=${encodeURIComponent(ADMIN_EMAIL)}`)).items;
  expect(mine).toMatchObject({ kind: 'login', status: 'sent', viewable: false });
  expect((await page.request.get(`${BASE}/api/admin/emails/${mine.id}/view`)).status()).toBe(404);
  await page.goto(`${BASE}/admin#emails`);
  const row = page.locator('#email-rows tr').filter({ hasText: ADMIN_EMAIL }).first();
  await expect(row.locator('.email-note')).toHaveText('Text se neukládá (obsahuje přihlašovací nebo potvrzovací odkaz).');
  await expect(row.locator('[data-action=view]')).toHaveCount(0);
  // Only the admin sees the list.
  expect((await (await page.context().browser().newContext()).request.get(`${BASE}/api/admin/emails`)).status()).toBe(404);
});
