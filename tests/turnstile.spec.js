// @ts-check
const { test, expect } = require('./test');
const { HEADERS, unique, uniqueEmail, FIXTURES, pick, createAccount } = require('./helpers');

// The server on :4321 has Turnstile on; tests/start-server.js stands in for
// Cloudflare and accepts only the token "pass-token".
const BASE = 'http://localhost:4321';
test.use({ baseURL: BASE });

const htmlFile = { name: 'index.html', mimeType: 'text/html', buffer: Buffer.from('<h1>t</h1>') };

// A stand-in for Cloudflare's widget script: runs the check on render and
// on every reset, handing out "pass-token".
const fakeWidget = `window.turnstile = {
  render(el, opts) {
    this.opts = opts;
    window.__turnstileEl = el;
    window.__turnstileRenders = (window.__turnstileRenders || 0) + 1;
    setTimeout(() => opts.callback('pass-token'));
    return 1;
  },
  reset() { window.__turnstileResets = (window.__turnstileResets || 0) + 1; setTimeout(() => this.opts.callback('pass-token')); },
};`;

test('e-mail forms need a valid Turnstile token', async ({ request }) => {
  const login = (token) =>
    request.post('/api/auth/login', { headers: { ...HEADERS, ...(token ? { 'X-Turnstile-Token': token } : {}) }, data: { email: uniqueEmail('ts') } });
  expect((await login(null)).status()).toBe(403);
  const wrong = await login('wrong');
  expect(wrong.status()).toBe(403);
  expect((await wrong.json()).error).toContain('robot');
  expect((await login('pass-token')).status()).toBe(200);

  const register = (token) =>
    request.post('/api/auth/register', {
      headers: { ...HEADERS, ...(token ? { 'X-Turnstile-Token': token } : {}) },
      data: { email: uniqueEmail('ts'), firstName: 'Tereza', lastName: 'Tichá' },
    });
  expect((await register(null)).status()).toBe(403);
  expect((await register('pass-token')).status()).toBe(200);

  const publish = (token) =>
    request.post('/api/sites', {
      headers: { ...HEADERS, ...(token ? { 'X-Turnstile-Token': token } : {}) },
      multipart: { name: unique('ts'), email: uniqueEmail('ts'), firstName: 'Tereza', lastName: 'Tichá', f: htmlFile },
    });
  expect((await publish(null)).status()).toBe(403);
  const ok = await publish('pass-token');
  expect(ok.status()).toBe(200);
  expect(await ok.json()).toMatchObject({ pending: true });
});

test('pages carry the site key and the CSP lets the widget load', async ({ request }) => {
  for (const p of ['/', '/ucet']) {
    const res = await request.get(p);
    expect(await res.text(), p).toContain('<meta name="turnstile-site-key" content="test-site-key">');
    const csp = res.headers()['content-security-policy'];
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com');
  }
});

test('the sign-in and publish forms get a token from the widget', async ({ page }) => {
  await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: fakeWidget }));

  await page.goto('/ucet');
  // The check starts as the page loads, before anything is sent.
  await expect.poll(() => page.evaluate(() => window.__turnstileRenders)).toBe(1);
  await page.locator('#signin-form [name=email]').fill(uniqueEmail('tsui'));
  await page.locator('#signin-form button[type=submit]').click();
  await expect(page.locator('#signin-sent')).toBeVisible();

  await page.goto('/');
  await expect.poll(() => page.evaluate(() => window.__turnstileRenders)).toBe(1);
  await pick(page, page.locator('#pick-folder'), FIXTURES.site);
  await page.locator('#name').fill(unique('tsui'));
  await page.locator('#id-first').fill('Tereza');
  await page.locator('#id-last').fill('Tichá');
  await page.locator('#id-email').fill(uniqueEmail('tsui'));
  await page.locator('#publish').click();
  await expect(page.locator('#pending')).toBeVisible();
  expect(await page.evaluate(() => window.__turnstileRenders)).toBe(1);
});

test('the report form shows the widget inside the form, visible when Cloudflare asks for a click', async ({ page }) => {
  // Like the real widget: its iframe sits in a shadow root, and no token
  // comes until the visitor clicks.
  const clickWidget = `window.turnstile = {
    render(el, opts) {
      window.__turnstileEl = el;
      const root = el.attachShadow({ mode: 'closed' });
      root.innerHTML = '<iframe style="width:300px;height:65px;border:0"></iframe>';
      window.__turnstileClick = () => opts.callback('pass-token');
      return 1;
    },
    reset() {},
  };`;
  await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: clickWidget }));
  await page.clock.install();
  await page.goto('/nahlasit');
  await expect.poll(() => page.evaluate(() => Boolean(window.__turnstileEl))).toBe(true);
  expect(await page.evaluate(() => Boolean(window.__turnstileEl.closest('#report-form')))).toBe(true);
  // Visible in the form, so the visitor can click it.
  const box = await page.evaluate(() => window.__turnstileEl.getBoundingClientRect().height);
  expect(box).toBeGreaterThan(0);
  expect(await page.evaluate(() => getComputedStyle(window.__turnstileEl).position)).toBe('static');

  // Sent without the click: after a while the form says what to do.
  const token = page.evaluate(() => turnstileToken().catch((err) => err.message));
  await page.clock.fastForward(21_000);
  expect(await token).toContain('klikněte do něj a odešlete znovu');
});

test('a report form with a mistake does not use up the Turnstile token', async ({ page, playwright }) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Turnstile-Token': 'pass-token' } });
  const { site } = await createAccount(ctx, { site: unique('tsrep') });
  await ctx.dispose();
  await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: fakeWidget }));
  await page.goto(`/nahlasit?site=${site}`);
  const form = page.locator('#report-form');
  await form.locator('[name=category]').selectOption('phishing');
  await form.locator('[name=explanation]').fill('Fake bank login page.');
  await form.locator('[name=name]').fill('Jana');
  await form.locator('[name=email]').fill(uniqueEmail('tsrep'));
  await expect.poll(() => page.evaluate(() => window.__turnstileRenders)).toBe(1);
  // Without the statement: a message, and the token is not spent.
  await form.locator('button[type=submit]').click();
  await expect(form.locator('.alert')).toHaveText('Potvrďte prosím, že údaje jsou podle vás správné a úplné.');
  await expect(form.locator('[name=goodFaith]')).toBeFocused();
  expect(await page.evaluate(() => window.__turnstileResets || 0)).toBe(0);
  await form.locator('[name=goodFaith]').check();
  await form.locator('button[type=submit]').click();
  await expect(page.locator('#report-sent')).toBeVisible();
});
