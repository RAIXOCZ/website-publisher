// @ts-check
const { defineConfig, devices } = require('@playwright/test');

// Three servers: path-style URLs (localhost:4317/<name>/) for the browser tests,
// per-site subdomains (<name>.pub.test on :4318) for host-routing tests, and
// one where this machine is on the IP whitelist (password sites, :4319), and
// one with tiny storage limits and Claude reviewing sites (:4320), and one with Cloudflare Turnstile (:4321), and one sending e-mails to a stand-in for Resend (:4324).
// E-mails are not sent; tests read them from /api/dev/outbox.
const common = {
  PUBLISH_PER_HOUR: '100000',
  MAX_FAILED_ATTEMPTS: '100000',
  EMAILS_PER_HOUR: '100000',
  REPORTS_PER_HOUR: '100000',
  MAIL_DEV_OUTBOX: '1',
  // E-mails to the admin about every new site (the :4320 server keeps the default: only sites to review).
  ADMIN_NOTIFY: 'all',
};

module.exports = defineConfig({
  testDir: 'tests',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4317',
    locale: 'cs-CZ',
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    {
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4317/api/config',
      env: { ...common, PORT: '4317', PUBLIC_URL: 'http://localhost:4317' },
      reuseExistingServer: false,
    },
    {
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4318/api/config',
      env: { ...common, PORT: '4318', PUBLIC_URL: 'http://pub.test', SITE_DOMAIN: 'pub.test' },
      reuseExistingServer: false,
    },
    {
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4319/api/config',
      // tests/start-server.js puts these on the whitelist (the admin panel does it in production).
      env: { ...common, PORT: '4319', PUBLIC_URL: 'http://localhost:4319', TEST_WHITELIST: '127.0.0.1,::1' },
      reuseExistingServer: false,
    },
    {
      // Small storage limits, so tests/limits.spec.js can reach them.
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4320/api/config',
      // Claude reviews sites here, against a local stand-in for the API (tests/start-server.js).
      env: {
        ...common, PORT: '4320', PUBLIC_URL: 'http://localhost:4320', SITE_MAX_MB: '1', ACCOUNT_MAX_MB: '2', MAX_UPLOAD_MB: '2', UPLOAD_IDLE_SECONDS: '2',
        ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'http://localhost:4323', TEST_ANTHROPIC_PORT: '4323',
        ADMIN_NOTIFY: 'review', AUTO_HIDE_FROM: '2020-01-01',
      },
      reuseExistingServer: false,
    },
    {
      // Cloudflare Turnstile on, checked against a local stand-in (tests/start-server.js).
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4321/api/config',
      env: {
        ...common, PORT: '4321', PUBLIC_URL: 'http://localhost:4321',
        TURNSTILE_SITE_KEY: 'test-site-key', TURNSTILE_SECRET_KEY: 'test-secret',
        TEST_TURNSTILE_PORT: '4322', TURNSTILE_VERIFY_URL: 'http://localhost:4322/siteverify',
      },
      reuseExistingServer: false,
    },
    {
      // E-mails through a local stand-in for Resend, which can refuse them (tests/emails.spec.js).
      command: 'node --disable-warning=ExperimentalWarning tests/start-server.js',
      url: 'http://localhost:4324/api/config',
      env: {
        ...common, PORT: '4324', PUBLIC_URL: 'http://localhost:4324', MAIL_DEV_OUTBOX: '',
        RESEND_API_KEY: 'test-key', RESEND_API_URL: 'http://localhost:4325', TEST_RESEND_PORT: '4325', MAIL_QUEUE_SECONDS: '1',
      },
      reuseExistingServer: false,
    },
  ],
});
