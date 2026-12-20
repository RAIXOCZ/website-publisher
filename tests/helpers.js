'use strict';

const path = require('path');
const crypto = require('crypto');
const { expect, request: playwrightRequest } = require('@playwright/test');

const FIXTURES = {
  site: path.join(__dirname, 'fixtures', 'sample-site'),
  siteV2: path.join(__dirname, 'fixtures', 'sample-site-v2'),
  zip: path.join(__dirname, 'fixtures', 'zipped-site.zip'),
};

const ADMIN_EMAIL = 'martin@balcar.me';
const PASSWORD_RE = /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/;
const HEADERS = { 'X-Requested-With': 'fetch' };

// Unique site name per test so tests can run in parallel against one server.
function unique(prefix) {
  return `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
}

const uniqueEmail = (prefix = 'user') => `${unique(prefix)}@example.com`;

// Clicks something that opens a file picker and answers it with `files`.
async function pick(page, locator, files) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), locator.click()]);
  await chooser.setFiles(files);
}

// Adds files through a picker, then presses the publish button.
async function pickAndPublish(page, locator, files) {
  await pick(page, locator, files);
  await page.locator('#publish').click();
}

const htmlFile = (html) => ({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from(html) });

// Runs a row action, opening the row's "⋯" menu first when the action is in it.
async function rowAction(row, action) {
  const item = row.locator(`[data-action=${action}]`);
  if (!(await item.isVisible())) await row.locator('.more-btn').click();
  await item.click();
}

// Picks an option in one of the app's searchable pickers (opening it first if needed).
async function choose(root, value, { search = '' } = {}) {
  const pop = root.locator('.picker-pop');
  if (!(await pop.isVisible())) await root.locator('.picker-button').click();
  if (search) await root.locator('.picker-search').fill(search);
  await root.locator(`[role=option][data-value="${value}"]`).click();
}

/* ---------- e-mail (the test servers run with MAIL_DEV_OUTBOX=1) ---------- */

// The newest e-mail of `kind` sent to `email`; waits for it to arrive.
async function lastMail(request, email, kind) {
  let message;
  await expect
    .poll(async () => {
      const { messages } = await (await request.get('/api/dev/outbox')).json();
      message = messages.filter((m) => m.to === email && (!kind || m.kind === kind)).at(-1);
      return Boolean(message);
    })
    .toBe(true);
  return message;
}

async function mailToken(request, email, kind) {
  const message = await lastMail(request, email, kind);
  return message.params.link.split('/').pop();
}

/**
 * Creates an account the way a visitor does (upload + e-mail confirmation)
 * and signs `request` in. With page.request the browser page is signed in
 * too, as they share cookies. Returns { email, site }.
 */
async function createAccount(request, { email = uniqueEmail(), site = unique('first'), html = '<h1>First site</h1>', firstName = 'Tomáš', lastName = 'Uher' } = {}) {
  const res = await request.post('/api/sites', {
    headers: HEADERS,
    multipart: { name: site, email, firstName, lastName, f: htmlFile(html) },
  });
  expect(res.status(), await res.text()).toBe(200);
  const token = await mailToken(request, email, 'publish');
  const consumed = await request.post('/api/auth/consume', { headers: HEADERS, data: { token } });
  expect(consumed.status()).toBe(200);
  return { email, site: (await consumed.json()).site.name };
}

const signIn = (page, options) => createAccount(page.request, options);

/**
 * Signs `request` in to an existing account with an e-mail link. Several
 * tests may sign in as the admin at once, so a link someone else used up
 * just means asking for a new one.
 */
async function signInByEmail(request, email, origin = '') {
  for (let attempt = 0; attempt < 10; attempt++) {
    const before = (await (await request.get(`${origin}/api/dev/outbox`)).json()).messages.length;
    await request.post(`${origin}/api/auth/login`, { headers: HEADERS, data: { email } });
    let token;
    await expect
      .poll(async () => {
        const { messages } = await (await request.get(`${origin}/api/dev/outbox`)).json();
        const mail = messages.slice(before).find((m) => m.to === email && m.kind === 'login');
        token = mail?.params.link.split('/').pop();
        return Boolean(token);
      })
      .toBe(true);
    const res = await request.post(`${origin}/api/auth/consume`, { headers: HEADERS, data: { token } });
    if (res.ok()) return;
  }
  throw new Error(`could not sign in as ${email}`);
}

const signInAsAdmin = (page, origin) => signInByEmail(page.request, ADMIN_EMAIL, origin);

// An API token of a fresh account on the server at `baseURL` (cached per worker).
const tokens = new Map();
async function apiToken(baseURL = 'http://localhost:4317', extraHTTPHeaders = {}) {
  const key = baseURL + JSON.stringify(extraHTTPHeaders);
  if (!tokens.has(key)) {
    tokens.set(
      key,
      (async () => {
        const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders });
        await createAccount(ctx);
        const res = await ctx.post('/api/me/tokens', { headers: HEADERS, data: { name: 'tests' } });
        const { token } = await res.json();
        await ctx.dispose();
        return token;
      })(),
    );
  }
  return tokens.get(key);
}

/**
 * Publishes a one-file site straight through the API with an account token
 * (pass `token: null` to publish anonymously). Returns { status, body }.
 */
async function publishViaApi(request, name, html = '<h1>API site</h1>', extra = {}, { token, baseURL, extraHTTPHeaders } = {}) {
  if (token === undefined) token = await apiToken(baseURL, extraHTTPHeaders);
  const headers = token ? { Authorization: `Bearer ${token}` } : HEADERS;
  const res = await request.post('/api/sites', { headers, multipart: { name, ...extra, f: htmlFile(html) } });
  return { status: res.status(), body: await res.json() };
}

/**
 * Answers the app's styled dialog (#ui-dialog): true/OK, false/Cancel, or a
 * string to type first. Returns what the dialog showed.
 */
async function answerModal(page, answer = true) {
  const dialog = page.locator('#ui-dialog');
  await expect(dialog).toBeVisible();
  const shown = {
    title: await dialog.locator('#ui-dialog-title').textContent(),
    text: await dialog.locator('.ui-text').textContent(),
    value: await dialog.locator('.ui-value code').textContent(),
  };
  const seen = await dialog.getAttribute('data-shown');
  if (typeof answer === 'string') await dialog.locator('.ui-input').fill(answer);
  await dialog.locator(answer === false ? '[data-ui=cancel]' : '[data-ui=ok]').click();
  // Closed, or already showing the next message.
  await expect
    .poll(async () => !(await dialog.isVisible()) || (await dialog.getAttribute('data-shown')) !== seen)
    .toBe(true);
  return shown;
}

/**
 * Answers the admin's reasons dialog for a measure (#reason-dialog): fills
 * in the Czech and English reasons when given and confirms, or cancels with
 * false. Returns what it showed.
 */
async function answerReason(page, { cs, en } = {}, ok = true) {
  const dialog = page.locator('#reason-dialog');
  await expect(dialog).toBeVisible();
  const form = dialog.locator('form');
  const shown = {
    title: await dialog.locator('#reason-title').textContent(),
    text: await dialog.locator('#reason-text').textContent(),
    cs: await form.locator('[name=reasonCs]').inputValue(),
    en: await form.locator('[name=reasonEn]').inputValue(),
  };
  if (cs !== undefined) await form.locator('[name=reasonCs]').fill(cs);
  if (en !== undefined) await form.locator('[name=reasonEn]').fill(en);
  await dialog.locator(ok ? '#reason-ok' : 'button[value=cancel]').click();
  await expect(dialog).toBeHidden();
  return shown;
}

async function clipboard(page) {
  return page.evaluate(() => navigator.clipboard.readText());
}

module.exports = {
  answerReason,
  rowAction,
  choose,
  FIXTURES,
  ADMIN_EMAIL,
  PASSWORD_RE,
  HEADERS,
  unique,
  uniqueEmail,
  pick,
  pickAndPublish,
  htmlFile,
  lastMail,
  mailToken,
  createAccount,
  signIn,
  signInByEmail,
  signInAsAdmin,
  apiToken,
  publishViaApi,
  answerModal,
  clipboard,
};
