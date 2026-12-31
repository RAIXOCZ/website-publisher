'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const config = require('./config');
const auth = require('./auth');
const sites = require('./sites');
const sitedata = require('./sitedata');
const sitelock = require('./sitelock');
const accounts = require('./accounts');
const mail = require('./mail');
const db = require('./db');
const { serveSite, page } = require('./serve');
const seo = require('./seo');
const layout = require('./layout');
const mcp = require('./mcp');
const agents = require('./agents');
const oauth = require('./oauth');
const turnstile = require('./turnstile');
const assets = require('./assets');
const compression = require('compression');
const stats = require('./stats');
const reports = require('./reports');
const spam = require('./spam');
const review = require('./review');
const announce = require('./announce');
const terms = require('./terms');
const exporter = require('./export');
const { langOf, t } = require('./i18n');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.use((req, res, next) => {
  res.set('Report-Abuse', config.ABUSE_EMAIL);
  next();
});
app.use(compression());

const hostOf = (req) => (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');

// 1. <name>.<SITE_DOMAIN> → that site, and nothing else on that host.
if (config.SITE_DOMAIN) {
  const suffix = `.${config.SITE_DOMAIN}`;
  app.use((req, res, next) => {
    const host = hostOf(req);
    if (host === config.APP_HOSTNAME) return next();
    // The bare site domain (and www) has no site of its own: send visitors to the publisher.
    if (host === config.SITE_DOMAIN || host === `www${suffix}`) {
      return res.redirect(302, config.PUBLIC_URL + '/');
    }
    if (!host.endsWith(suffix)) return next();
    const name = host.slice(0, -suffix.length);
    if (req.path.startsWith('/.freepages/')) return siteService(req, res, next, name, '', req.path);
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send(t(langOf(req), 'methodNotAllowed'));
    serveSite(req, res, name, req.path, '', sites.previewRoot(name)).catch(next);
  });
}

// 2. The publisher app itself.
const analytics = config.UMAMI_URL && config.UMAMI_WEBSITE_ID ? config.UMAMI_URL : '';
const analyticsOrigin = analytics ? ` ${new URL(analytics).origin}` : '';
const turnstileOrigin = turnstile.enabled() ? ' https://challenges.cloudflare.com' : '';
const securityHeaders = (req, res, next) => {
  res.set({
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'${analyticsOrigin}${turnstileOrigin}; connect-src 'self'${analyticsOrigin}${turnstileOrigin}${turnstileOrigin ? `; frame-src${turnstileOrigin}` : ''}; frame-ancestors 'none'`,
  });
  next();
};

// Umami runs only on the public pages: never where the address carries a
// token (e-mail links, OAuth) or the page shows account details.
const ANALYTICS_PAGES = new Set(['index.html', 'docs.html', 'terms.html', 'privacy.html']);
const analyticsTags = analytics
  ? ['script.js', 'recorder.js']
      .map((file) => `<script defer src="${analytics}/${file}" data-website-id="${config.UMAMI_WEBSITE_ID}" data-exclude-search="true" data-do-not-track="true"></script>`)
      .join('\n  ')
  : '';

const publicDir = path.join(__dirname, '..', 'public');

// Asset URLs in the pages carry a hash of the public files (?v=…), so a new
// deploy never mixes fresh HTML with CSS/JS cached by browsers or Cloudflare.
const assetVersion = (() => {
  const hash = crypto.createHash('sha256');
  for (const entry of fs.readdirSync(publicDir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    hash.update(path.relative(publicDir, file)).update(fs.readFileSync(file));
  }
  return hash.digest('hex').slice(0, 12);
})();

// What the pages' scripts need to know about this server and the visitor.
// The home page and the guide also get it inline (see appPage), so they
// render fully even when /api/ can't be fetched, as for search engines.
function clientConfig(req) {
  const user = accounts.currentUser(req);
  return {
    admin: accounts.isAdmin(req),
    user: accounts.publicUser(user),
    whitelisted: accounts.isWhitelisted(ipOf(req)),
    maxUploadMb: config.MAX_UPLOAD_MB,
    siteMaxMb: config.SITE_MAX_MB,
    // The admin account has no site limit. Uploads bigger than this go in parts.
    unlimited: Boolean(user?.is_admin),
    partBytes: sites.partBytes(),
    accountMaxMb: config.ACCOUNT_MAX_MB,
    urlTemplate: sites.siteUrl('{name}'),
    previewMinutes: config.PREVIEW_MINUTES,
    retentionDays: config.RETENTION_DAYS,
    contact: config.ABUSE_EMAIL,
  };
}

const INLINE_CONFIG = new Set(['index.html', 'docs.html']);

const pages = {};
// `source` gives the page's HTML per request (the terms: the version in force).
function appPage(name, source = null) {
  if (!source) pages[name] ??= fs.readFileSync(path.join(publicDir, name), 'utf8');
  return (req, res) => {
    const raw = source ? source(req) : pages[name];
    // ?lang=cs|en gives every page a fixed language for search engines;
    // without it the visitor's browser decides.
    // The CS/EN switch also leaves a cookie so the page arrives in the chosen language.
    const explicit = seo.LANGS.includes(req.query.lang) ? req.query.lang : null;
    const chosen = /(?:^|;\s*)fp_lang=(cs|en)\b/.exec(req.headers.cookie || '')?.[1];
    const lang = explicit || chosen || langOf(req);
    res.set('Cache-Control', 'no-cache');
    if (!explicit) res.vary('Accept-Language').vary('Cookie');
    if (seo.PRIVATE.has(name)) res.set('X-Robots-Tag', 'noindex');
    // Agents asking for Markdown ("Accept: text/markdown") get the page as Markdown.
    const mdPath = agents.markdownPath(name);
    if (mdPath) {
      res.vary('Accept');
      res.append('Link', [`<${mdPath}?lang=${lang}>; rel="alternate"; type="text/markdown"`, '</llms.txt>; rel="describedby"; type="text/plain"']);
      if (req.accepts(['text/html', 'text/markdown']) === 'text/markdown') {
        return res.type('text/markdown; charset=utf-8').send(agents.markdown(name, lang));
      }
    }
    // Texts and values are filled in here, so the page does not change (or jump) when its scripts run.
    let html = assets
      .translate(agents.fillPlaceholders(layout.render(name, raw, { lang, user: accounts.currentUser(req), admin: accounts.isAdmin(req) }), lang), lang)
      .replace(/((?:src|href)=")\/_app\/([^"?]+)"/g, `$1/_app/$2?v=${assetVersion}"`);
    // What the page's script would show or hide first, decided here already.
    const user = accounts.currentUser(req);
    const signedIn = Boolean(user && req._via === 'session');
    const show = (h, id, visible) => h.replace(new RegExp(`(id="${id}"[^>]*?) hidden`), visible ? '$1' : '$1 hidden');
    if (name === 'account.html') html = show(show(html, 'signin', !signedIn), 'account', signedIn);
    if (name === 'index.html') html = show(html, 'login-inline', !signedIn && !accounts.isWhitelisted(ipOf(req)));
    // The display font starts loading with the page; Czech needs its latin-ext part too.
    const fonts = ['latin', ...(lang === 'cs' ? ['latin-ext'] : [])]
      .map((part) => `<link rel="preload" href="/_app/font/bricolage-grotesque-${part}-wght-normal.woff2?v=${assetVersion}" as="font" type="font/woff2" crossorigin>`)
      .join('\n  ');
    const inline = INLINE_CONFIG.has(name)
      ? `<script type="application/json" id="fp-config">${JSON.stringify(clientConfig(req)).replace(/</g, '\\u003c')}</script>\n  `
      : '';
    const tracking = analyticsTags && ANALYTICS_PAGES.has(name) ? `${analyticsTags}\n  ` : '';
    const captcha = turnstile.enabled() ? `<meta name="turnstile-site-key" content="${config.TURNSTILE_SITE_KEY}">\n  ` : '';
    const head = `${fonts}\n  ${inline}${captcha}${tracking}${mdPath ? `<link rel="alternate" type="text/markdown" href="${mdPath}?lang=${lang}">\n  <link rel="describedby" type="text/plain" href="/llms.txt">\n` : ''}</head>`;
    res.type('html').send(seo.render(name, html.replace('</head>', head), { lang }));
  };
}

assets.versionFonts(assetVersion);
const assetCache = (req) => (req.query.v === assetVersion ? 'public, max-age=31536000, immutable' : 'no-cache');
app.use(
  '/_app',
  securityHeaders,
  assets.serveMinified(assetCache),
  express.static(publicDir, {
    index: false,
    setHeaders: (res) => {
      const versioned = res.req.query.v === assetVersion;
      res.set('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  }),
);
app.get('/', securityHeaders, appPage('index.html'));
// Without the admin's session the admin page does not exist, as far as anyone can tell.
// Every tab of the admin panel has its own address (/admin/emails, /admin/review/reports, …).
app.get(['/admin', '/admin/', '/admin/*tab'], securityHeaders, (req, res, next) => (accounts.isAdmin(req) ? next() : notFoundPage(req, res)), appPage('admin.html'));
app.get(['/docs', '/docs/'], securityHeaders, appPage('docs.html'));
// The terms in force, the history of changes and every version (see terms.js).
app.get(['/podminky', '/terms'], securityHeaders, appPage('terms.html', () => terms.page()));
app.get(['/podminky/zmeny', '/terms/changes'], securityHeaders, appPage('terms.html', () => terms.changesPage()));
const termsVersion = appPage('terms.html', (req) => terms.page(req.params.day));
app.get(['/podminky/:day', '/terms/:day'], securityHeaders, (req, res, next) => (terms.find(req.params.day) ? termsVersion(req, res, next) : next()));
app.get(['/nahlasit', '/report'], securityHeaders, appPage('report.html'));
app.get(['/soukromi', '/privacy'], securityHeaders, appPage('privacy.html'));
app.get(['/ucet', '/account'], securityHeaders, appPage('account.html'));
app.get('/email/:token', securityHeaders, appPage('confirm.html'));
app.get('/robots.txt', (req, res) => res.type('text').send(seo.robots()));

// For AI agents: an index, Markdown pages, the MCP server card and the API description.
// All public, so any origin may read them.
app.use(['/llms.txt', '/llms-full.txt', '/openapi.json', '/.well-known/mcp'], (req, res, next) => (res.set('Access-Control-Allow-Origin', '*'), next()));
const pageLang = (req) => {
  if (seo.LANGS.includes(req.query.lang)) return req.query.lang;
  const chosen = /(?:^|;\s*)fp_lang=(cs|en)\b/.exec(req.headers.cookie || '')?.[1];
  return chosen || langOf(req);
};
const markdownRoute = (name) => (req, res) => {
  if (!seo.LANGS.includes(req.query.lang)) res.vary('Accept-Language');
  res.set('Cache-Control', 'no-cache').type('text/markdown; charset=utf-8').send(agents.markdown(name, pageLang(req)));
};
app.get('/llms.txt', (req, res) => res.type('text/plain; charset=utf-8').send(agents.llmsTxt()));
app.get('/llms-full.txt', (req, res) => res.type('text/plain; charset=utf-8').send(agents.llmsFullTxt()));
app.get(['/index.md', '/index.html.md'], markdownRoute('index.html'));
app.get(['/docs.md', '/docs/index.md'], markdownRoute('docs.html'));
app.get(['/podminky.md', '/terms.md'], markdownRoute('terms.html'));
app.get(['/soukromi.md', '/privacy.md'], markdownRoute('privacy.html'));
app.get(['/.well-known/mcp/server-card.json', '/.well-known/mcp.json'], (req, res) => res.json(agents.serverCard()));
app.get('/openapi.json', (req, res) => res.json(agents.openApi()));

// OAuth for MCP clients: discovery, self-registration, the sign-in page and
// the token exchange. Apps call these from anywhere, so CORS is open.
app.use(['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/oauth/token', '/oauth/register'], (req, res, next) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration'], (req, res) => res.json(oauth.metadata().authorizationServer));
app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => res.json(oauth.metadata().protectedResource));
app.post('/oauth/register', express.json({ limit: '20kb' }), (req, res) => {
  if (!auth.publishAllowed(req)) return res.status(429).json({ error: 'slow_down', error_description: 'Too many registrations from this address.' });
  const { status, body } = oauth.register(req.body);
  res.status(status).json(body);
});
app.post('/oauth/token', express.urlencoded({ extended: false, limit: '20kb' }), express.json({ limit: '20kb' }), (req, res) => {
  const { status, body } = oauth.token(req.body || {}, ipOf(req));
  res.status(status).set('Cache-Control', 'no-store').json(body);
});
app.get('/oauth/authorize', securityHeaders, appPage('oauth.html'));
app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(seo.sitemap()));
app.get('/site.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify(seo.manifest())));
for (const file of seo.ROOT_FILES) {
  app.get(`/${file}`, (req, res) => res.sendFile(path.join(publicDir, file), { headers: { 'Cache-Control': 'public, max-age=86400' } }));
}
app.get('/apple-touch-icon-precomposed.png', (req, res) => res.sendFile(path.join(publicDir, 'apple-touch-icon.png'), { headers: { 'Cache-Control': 'public, max-age=86400' } }));

const api = express.Router();
api.use(securityHeaders, auth.sameOrigin);

const json = express.json({ limit: '100kb' });
// JSON error in the requester's language.
const fail = (req, res, status, key, params) => res.status(status).json({ error: t(langOf(req), key, params) });
const ipOf = (req) => accounts.normIp(auth.clientIp(req));
const emailLink = (token) => `${config.PUBLIC_URL}/email/${token}`;

// At most EMAILS_PER_HOUR e-mails per IP address and per recipient.
const sentMail = new Map();
function emailAllowed(...keys) {
  const cutoff = Date.now() - 3600_000;
  for (const key of keys) {
    const times = (sentMail.get(key) || []).filter((t) => t > cutoff);
    if (times.length >= config.EMAILS_PER_HOUR) return false;
    sentMail.set(key, times);
  }
  for (const key of keys) sentMail.get(key).push(Date.now());
  return true;
}
setInterval(() => {
  const cutoff = Date.now() - 3600_000;
  for (const [key, times] of sentMail) if (!times.some((t) => t > cutoff)) sentMail.delete(key);
}, 60_000).unref();

async function sendMail(req, { to, kind, params, paramsEn = null, lang = null, userId = null }) {
  await mail.send({ to, kind, params, paramsEn, userId, lang: lang || langOf(req) });
  accounts.audit('email.sent', { userId, ip: ipOf(req), detail: { to, kind } });
}

// Whether this request may change `site`: its owner, the admin, or (for
// password sites) whoever knows the password.
function canManage(req, site, password) {
  if (accounts.isAdmin(req)) return true;
  const user = accounts.currentUser(req);
  if (user && site.user_id === user.id) return true;
  return sites.checkSitePassword(site, password);
}

function requireUser(req, res, next) {
  if (accounts.currentUser(req)) return next();
  fail(req, res, 401, 'loginRequired');
}

api.get('/config', (req, res) => res.json(clientConfig(req)));

/* ---------- reports of illegal content ---------- */

// Anyone may report a site (DSA art. 16). The admin gets an e-mail, the
// reporter a confirmation (when they left an address).
const reportTimes = new Map();
// Whether an address can be reported, for the form while it is filled in.
api.get('/reports/site', (req, res) => {
  const site = reports.findSite(String(req.query.url || '').slice(0, 2000));
  res.json(site ? { exists: true, name: site.name, url: sites.siteUrl(site.name) } : { exists: false, error: t(langOf(req), 'report.siteNotFound') });
});
api.post('/reports', json, async (req, res) => {
  const ip = ipOf(req);
  const { data, error } = reports.validate(req.body);
  if (error) return fail(req, res, 400, error);
  const cutoff = Date.now() - 3600_000;
  const times = (reportTimes.get(ip) || []).filter((at) => at > cutoff);
  if (times.length >= config.REPORTS_PER_HOUR) return fail(req, res, 429, 'report.tooMany');
  if (!(await turnstile.verify(req, ip))) return fail(req, res, 403, 'captchaFailed');
  reportTimes.set(ip, [...times, Date.now()]);
  const report = reports.create(data, { ip });
  const lang = langOf(req);
  accounts.audit('report.created', { siteId: report.site_id, siteName: report.site_name, ip, detail: { report: report.id, category: report.category, email: report.reporter_email } });
  const site = report.site_name || report.url;
  mail
    .send({
      to: config.ADMIN_EMAIL, kind: 'adminReport',
      params: {
        site, url: report.url, category: reports.categoryLabel('cs', report.category), explanation: report.explanation,
        reporter: report.reporter_email ? `${report.reporter_name || ''} <${report.reporter_email}>`.trim() : 'anonymně',
        link: `${config.PUBLIC_URL}/admin/review/reports`,
      },
    })
    .catch((err) => console.error('report notification failed:', err.message));
  if (report.reporter_email) {
    await sendMail(req, { to: report.reporter_email, kind: 'reportReceived', params: { url: report.url, category: reports.categoryLabel(lang, report.category), id: report.id } });
  }
  res.json({ ok: true, id: report.id, email: report.reporter_email });
});

/* ---------- user sign-in by e-mail link ---------- */

api.post('/auth/login', json, async (req, res) => {
  const email = accounts.normEmail(req.body?.email);
  if (!email) return fail(req, res, 400, 'emailInvalid');
  if (!(await turnstile.verify(req, ipOf(req)))) return fail(req, res, 403, 'captchaFailed');
  if (!emailAllowed(`ip:${ipOf(req)}`, `to:${email}`)) return fail(req, res, 429, 'tooManyEmails');
  const user = accounts.activeUserByEmail(email);
  if (user) {
    const token = accounts.createEmailToken({ purpose: 'login', email, userId: user.id, ip: ipOf(req), minutes: config.LINK_MINUTES });
    await sendMail(req, { to: email, kind: 'login', userId: user.id, params: { link: emailLink(token), minutes: config.LINK_MINUTES } });
  } else {
    await sendMail(req, { to: email, kind: 'loginNoAccount', params: { app: config.PUBLIC_URL } });
  }
  // Same answer either way, so nobody can probe which addresses have accounts.
  res.json({ ok: true });
});

// Creating an account without publishing anything: the account exists
// once the e-mail link is confirmed.
api.post('/auth/register', json, async (req, res) => {
  const email = accounts.normEmail(req.body?.email);
  if (!email) return fail(req, res, 400, 'emailInvalid');
  const firstName = accounts.cleanName(req.body?.firstName);
  const lastName = accounts.cleanName(req.body?.lastName);
  if (!firstName || !lastName) return fail(req, res, 400, 'nameRequired');
  if (!accounts.activeUserByEmail(email) && spam.checkName(firstName, lastName)?.level === 'fake') return fail(req, res, 400, 'nameFake');
  if (!accounts.activeUserByEmail(email) && spam.isThrowaway(email)) return fail(req, res, 400, 'emailThrowaway');
  if (!(await turnstile.verify(req, ipOf(req)))) return fail(req, res, 403, 'captchaFailed');
  if (!emailAllowed(`ip:${ipOf(req)}`, `to:${email}`)) return fail(req, res, 429, 'tooManyEmails');
  const user = accounts.activeUserByEmail(email);
  if (user) {
    // Already registered: a sign-in link instead (and the same answer).
    const token = accounts.createEmailToken({ purpose: 'login', email, userId: user.id, ip: ipOf(req), minutes: config.LINK_MINUTES });
    await sendMail(req, { to: email, kind: 'login', userId: user.id, params: { link: emailLink(token), minutes: config.LINK_MINUTES } });
  } else {
    const token = accounts.createEmailToken({
      purpose: 'register', email, ip: ipOf(req), minutes: config.PENDING_HOURS * 60, payload: { firstName, lastName },
    });
    await sendMail(req, { to: email, kind: 'register', params: { link: emailLink(token), hours: config.PENDING_HOURS, terms: `${config.PUBLIC_URL}/podminky` } });
  }
  res.json({ ok: true });
});

api.post('/auth/logout', (req, res) => {
  accounts.endSession(req, res);
  res.json({ ok: true });
});

// What an e-mail link does, shown on the confirmation page before it is used.
api.get('/auth/token', (req, res) => {
  const row = accounts.readEmailToken(String(req.query.token || ''));
  if (!row) return res.json({ valid: false });
  res.json({ valid: row.valid, purpose: row.purpose, name: row.payload?.name || null });
});

api.post('/auth/consume', json, async (req, res) => {
  const ip = ipOf(req);
  // A publish link that would exceed a storage limit stays unused, so it
  // still works after the owner frees some space.
  const peek = accounts.readEmailToken(String(req.body?.token || ''));
  if (peek?.valid && peek.purpose === 'publish') {
    const owner = accounts.activeUserByEmail(peek.email);
    if (accounts.isBlocked(owner)) return fail(req, res, 403, 'uploadsBlocked');
    const dir = sites.pendingDir(peek.payload?.dir);
    if (dir) await sites.assertQuota(dir, { ownerId: owner?.id });
  }
  const row = accounts.consumeEmailToken(String(req.body?.token || ''));
  if (!row) return fail(req, res, 410, 'linkExpired');

  if (row.purpose === 'register') {
    let user = accounts.activeUserByEmail(row.email);
    if (!user) user = accounts.createUser({ email: row.email, firstName: row.payload?.firstName, lastName: row.payload?.lastName, ip });
    accounts.audit('email.verified', { userId: user.id, ip, detail: { email: row.email } });
    accounts.startSession(res, user.id);
    return res.json({ redirect: '/ucet?welcome=1' });
  }

  if (row.purpose === 'login') {
    const user = accounts.activeUserByEmail(row.email);
    if (!user) return fail(req, res, 410, 'linkExpired');
    accounts.startSession(res, user.id);
    accounts.audit('account.login', { userId: user.id, ip });
    return res.json({ redirect: '/ucet' });
  }

  if (row.purpose === 'publish') {
    const dir = sites.pendingDir(row.payload?.dir);
    if (!dir) return fail(req, res, 410, 'linkExpired');
    let user = accounts.activeUserByEmail(row.email);
    if (!user) user = accounts.createUser({ email: row.email, firstName: row.payload.firstName, lastName: row.payload.lastName, ip });
    accounts.audit('email.verified', { userId: user.id, ip, detail: { email: row.email, uploadIp: row.ip } });
    const site = await sites.createSite({ requested: row.payload.name, dir, userId: user.id, ip, via: 'web (potvrzení e-mailem)' });
    accounts.startSession(res, user.id);
    return res.json({ redirect: `/?published=${encodeURIComponent(site.name)}`, site });
  }

  if (row.purpose === 'oauth') {
    let user = accounts.activeUserByEmail(row.email);
    if (!user) user = accounts.createUser({ email: row.email, firstName: row.payload?.firstName, lastName: row.payload?.lastName, ip });
    accounts.audit('email.verified', { userId: user.id, ip, detail: { email: row.email } });
    if (!oauth.approve(row.payload?.request, user, ip)) return fail(req, res, 410, 'linkExpired');
    accounts.startSession(res, user.id);
    return res.json({ done: true, client: row.payload?.name });
  }

  if (row.purpose === 'delete-account') {
    const user = accounts.userById(row.user_id);
    if (!user || user.deleted_at) return fail(req, res, 410, 'linkExpired');
    await accounts.deleteUser(user.id, { by: 'user', ip });
    accounts.endSession(req, res);
    return res.json({ redirect: '/?accountDeleted=1' });
  }
  fail(req, res, 410, 'linkExpired');
});

/* ---------- the signed-in user's account ---------- */

api.get('/me', requireUser, (req, res) => {
  const user = accounts.currentUser(req);
  res.json({ user: accounts.publicUser(user), siteCount: sites.countSites(user.id), tokens: accounts.listApiTokens(user.id), usage: sites.usage(user.id) });
});

// Who is signed in (with a session or an API key), with the account's storage.
api.get('/whoami', requireUser, (req, res) => res.json(sites.whoami(accounts.currentUser(req), req)));

// The account's sites, a page at a time (?q= searches the name, ?cursor= continues).
const listQuery = (req) => ({ q: String(req.query.q || '').slice(0, 200), cursor: req.query.cursor || null, limit: req.query.limit });
api.get('/me/sites', requireUser, (req, res) => {
  res.json(sites.listPage({ ownerId: accounts.currentUser(req).id, ...listQuery(req) }));
});

api.post('/me', requireUser, json, (req, res) => {
  const user = accounts.currentUser(req);
  const firstName = accounts.cleanName(req.body?.firstName);
  const lastName = accounts.cleanName(req.body?.lastName);
  if (!firstName || !lastName) return fail(req, res, 400, 'nameRequired');
  // An unchanged name passes, so nobody is stuck with an account made earlier.
  const changed = firstName !== user.first_name || lastName !== user.last_name;
  if (changed && spam.checkName(firstName, lastName)?.level === 'fake') return fail(req, res, 400, 'nameFake');
  accounts.updateNames(user, { firstName, lastName }, ipOf(req));
  res.json({ user: accounts.publicUser(accounts.userById(user.id)) });
});

// Visits of the signed-in user's sites: all of them, or one (?site=name).
api.get('/me/stats', requireUser, (req, res) => {
  const user = accounts.currentUser(req);
  const range = String(req.query.range || '24h');
  if (!req.query.site) return res.json(stats.series({ userId: user.id }, range));
  const site = sites.activeSite(String(req.query.site));
  if (!site || site.user_id !== user.id) return fail(req, res, 404, 'siteNotFound');
  res.json(stats.series({ siteId: site.id }, range));
});

api.get('/me/audit', requireUser, (req, res) => {
  res.json(accounts.auditForUser(accounts.currentUser(req).id, { forOwner: true, cursor: req.query.cursor }));
});

api.post('/me/tokens', requireUser, json, (req, res) => {
  const { id, token } = accounts.createApiToken(accounts.currentUser(req), req.body?.name, ipOf(req));
  res.json({ id, token });
});

api.post('/me/tokens/:id/revoke', requireUser, (req, res) => {
  if (!accounts.revokeApiToken(accounts.currentUser(req), Number(req.params.id), ipOf(req))) return fail(req, res, 404, 'notFound');
  res.json({ ok: true });
});

// Deleting an account needs a click in an e-mail.
api.post('/me/delete', requireUser, async (req, res) => {
  const user = accounts.currentUser(req);
  if (user.is_admin) return fail(req, res, 400, 'adminAccount');
  if (!emailAllowed(`ip:${ipOf(req)}`, `to:${user.email}`)) return fail(req, res, 429, 'tooManyEmails');
  const token = accounts.createEmailToken({ purpose: 'delete-account', email: user.email, userId: user.id, ip: ipOf(req), minutes: config.LINK_MINUTES });
  accounts.audit('account.delete_requested', { userId: user.id, ip: ipOf(req) });
  await sendMail(req, {
    to: user.email,
    kind: 'deleteAccount',
    userId: user.id,
    params: { link: emailLink(token), days: config.RETENTION_DAYS, contact: config.ABUSE_EMAIL },
  });
  res.json({ ok: true });
});

/* ---------- sites ---------- */

api.get('/check-name', (req, res) => {
  const name = sites.slugify(req.query.name);
  const error = sites.validateName(name);
  const site = !error && sites.activeSite(name);
  const user = accounts.currentUser(req);
  res.json({
    name,
    error: error && t(langOf(req), error, { name }),
    exists: Boolean(site),
    mine: Boolean(site && user && site.user_id === user.id),
    url: name ? sites.siteUrl(name) : null,
  });
});

/**
 * Publishing. Who may do what:
 *  - signed in (session or API token): publish right away, replace own sites
 *  - admin: replace any site
 *  - whitelisted IP without an account: publish with a site password
 *  - everyone else: give e-mail + name; the site goes live after the e-mail link
 *  - preview=1: anyone, a temporary preview-xxxxxx site for PREVIEW_MINUTES
 */
// Uploads in parts (see sites.startUpload): bigger sites, and files an agent
// sends with curl after starting an upload over MCP.
api.post('/uploads', async (req, res) => {
  const user = accounts.currentUser(req);
  if (accounts.isBlocked(user)) return fail(req, res, 403, 'uploadsBlocked');
  res.json(await sites.startUpload({ user, ip: ipOf(req) }));
});
api.post('/uploads/:id', async (req, res) => {
  const user = accounts.currentUser(req);
  res.json(await sites.addUploadPart(req, req.params.id, user, { append: req.query.append === '1', offset: req.query.offset }));
});

api.post('/sites', async (req, res) => {
  const ip = ipOf(req);
  const user = accounts.currentUser(req);
  const isAdmin = accounts.isAdmin(req);
  if (accounts.isBlocked(user)) return fail(req, res, 403, 'uploadsBlocked');
  if (!user && !isAdmin) {
    if (auth.tooManyAttempts(req)) return fail(req, res, 429, 'tooManyAttempts');
    if (!auth.publishAllowed(req)) return fail(req, res, 429, 'tooManyUploads');
  }
  let upload = await sites.parseUpload(req, { user });
  try {
    // Files sent before in parts.
    if (upload.fields.upload) upload = await sites.useUpload(upload, upload.fields.upload, user?.id ?? null);
    const f = upload.fields;
    let base = null;
    if (f.base) {
      base = sites.activeSite(f.base);
      if (!base) throw new sites.UserError('siteNotFound', 404);
      if (!canManage(req, base, f.password)) throw new sites.UserError('notYourSite', 403);
    }
    const { dir, requested } = await sites.assemble(upload, { baseDir: base ? sites.siteDir(base.name) : null });

    if (f.preview) {
      return res.json({ preview: await sites.savePreview(dir, { userId: user?.id ?? null, ip, siteName: base?.name ?? null, replace: f.replacePreview }) });
    }

    if (f.overwrite) {
      const site = sites.activeSite(requested);
      if (site) {
        if (!canManage(req, site, f.password)) {
          if (f.password) auth.recordFailure(req);
          throw new sites.UserError(
            site.password_hash ? 'wrongSitePasswordNamed' : 'notYourSite', 403,
            { exists: true, name: site.name, wrongPassword: Boolean(site.password_hash) }, { name: site.name },
          );
        }
        const owner = isAdmin && !(user && site.user_id === user.id) && !sites.checkSitePassword(site, f.password);
        const result = await sites.replaceSite(site, dir, { userId: user?.id ?? null, ip, by: owner ? 'admin' : 'owner', via: req._via === 'token' ? 'API klíč' : site.password_hash && !user ? 'web (heslo k webu)' : 'web' });
        console.log(`updated ${result.name}`);
        return res.json(result);
      }
    }

    const invalid = sites.validateName(requested);
    if (invalid) throw new sites.UserError(invalid, 400, {}, { name: requested });

    if (user) {
      const result = await sites.createSite({ requested, dir, userId: user.id, ip, via: req._via === 'token' ? 'API klíč' : 'web' });
      console.log(`published ${result.name} (${result.files} files)`);
      return res.json(result);
    }
    if (isAdmin || accounts.isWhitelisted(ip)) {
      const result = await sites.createSite({ requested, dir, withPassword: true, ip, via: 'web (heslo k webu)' });
      console.log(`published ${result.name} (${result.files} files, password)`);
      return res.json(result);
    }

    // Everyone else confirms their e-mail address first.
    const email = accounts.normEmail(f.email);
    if (!email) throw new sites.UserError('emailRequired');
    const existing = accounts.activeUserByEmail(email);
    if (accounts.isBlocked(existing)) throw new sites.UserError('uploadsBlocked', 403);
    const firstName = accounts.cleanName(f.firstName);
    const lastName = accounts.cleanName(f.lastName);
    if (!existing && (!firstName || !lastName)) throw new sites.UserError('nameRequired');
    if (!existing && spam.checkName(firstName, lastName)?.level === 'fake') throw new sites.UserError('nameFake');
    if (!existing && spam.isThrowaway(email)) throw new sites.UserError('emailThrowaway');
    if (!(await turnstile.verify(req, ip))) throw new sites.UserError('captchaFailed', 403);
    if (!emailAllowed(`ip:${ip}`, `to:${email}`)) throw new sites.UserError('tooManyEmails', 429);
    const pendingId = await sites.savePending(dir, { ownerId: existing?.id });
    const token = accounts.createEmailToken({
      purpose: 'publish', email, userId: existing?.id ?? null, ip, minutes: config.PENDING_HOURS * 60,
      payload: { dir: pendingId, name: requested, firstName, lastName },
    });
    accounts.audit('site.pending', { userId: existing?.id ?? null, siteName: requested, ip, detail: { email } });
    await sendMail(req, {
      to: email, kind: 'publish', userId: existing?.id ?? null,
      params: { link: emailLink(token), name: requested, hours: config.PENDING_HOURS, terms: `${config.PUBLIC_URL}/podminky` },
    });
    res.json({ pending: true, email, name: requested, hours: config.PENDING_HOURS });
  } finally {
    upload.cleanup();
  }
});

// The files of a site, for editing it in the file tree.
api.post('/sites/:name/files', json, async (req, res) => {
  if (accounts.isBlocked(accounts.currentUser(req))) return fail(req, res, 403, 'uploadsBlocked');
  const site = sites.activeSite(req.params.name);
  if (!site) return fail(req, res, 404, 'siteNotFound');
  if (!canManage(req, site, req.body?.password)) return fail(req, res, 403, 'notYourSite');
  res.json({ site: sites.publicSite(site), files: await sites.listFiles(site) });
});

api.post('/sites/:name/delete', json, async (req, res) => {
  const site = sites.activeSite(req.params.name);
  if (!site) return fail(req, res, 404, 'siteNotFound');
  if (!canManage(req, site, req.body?.password)) {
    if (req.body?.password) auth.recordFailure(req);
    return fail(req, res, 403, site.password_hash ? 'wrongSitePassword' : 'notYourSite');
  }
  const user = accounts.currentUser(req);
  const byAdmin = accounts.isAdmin(req) && !(user && site.user_id === user.id) && !sites.checkSitePassword(site, req.body?.password);
  await sites.softDelete(site, { by: byAdmin ? 'admin' : 'owner', ip: ipOf(req) });
  console.log(`deleted ${site.name}`);
  res.json({ ok: true, retentionDays: config.RETENTION_DAYS });
});

api.post('/sites/:name/rename', json, async (req, res) => {
  if (accounts.isBlocked(accounts.currentUser(req))) return fail(req, res, 403, 'uploadsBlocked');
  const site = sites.activeSite(req.params.name);
  if (!site) return fail(req, res, 404, 'siteNotFound');
  const user = accounts.currentUser(req);
  const isOwner = user && site.user_id === user.id;
  if (!isOwner && !accounts.isAdmin(req)) return fail(req, res, 403, 'notYourSite');
  res.json(await sites.rename(site, req.body?.name, { ip: ipOf(req), by: isOwner ? 'owner' : 'admin' }));
});

// Password sites (whitelisted uploads): which saved passwords still work.
api.post('/my-sites', json, (req, res) => {
  if (auth.tooManyAttempts(req)) return fail(req, res, 429, 'tooManyAttempts');
  const entries = Array.isArray(req.body?.sites) ? req.body.sites.slice(0, 500) : [];
  const out = entries.map((entry) => {
    const name = String(entry?.name || '');
    const site = sites.activeSite(name);
    if (!site) return { name, status: 'missing' };
    if (sites.checkSitePassword(site, entry.password)) return { ...sites.publicSite(site), status: 'ok' };
    auth.recordFailure(req);
    return { name, status: 'wrong-password' };
  });
  res.json({ sites: out });
});

/* ---------- admin ---------- */

const admin = express.Router();
admin.use((req, res, next) => {
  if (accounts.isAdmin(req)) return next();
  fail(req, res, 404, 'notFound');
}, json);
const adminSite = (req, res) => {
  const site = sites.siteById(Number(req.params.id));
  if (!site) fail(req, res, 404, 'siteNotFound');
  return site;
};
const adminUser = (req, res) => {
  const user = accounts.userById(Number(req.params.id));
  if (!user) fail(req, res, 404, 'notFound');
  return user;
};

// Lists for the admin, a page at a time: ?q= searches, ?deleted=active|deleted|all.
const deletedFilter = (req) => (['active', 'deleted', 'all'].includes(req.query.deleted) ? req.query.deleted : 'active');
admin.get('/sites', (req, res) => {
  const only = ['review', 'hidden'].includes(req.query.only) ? req.query.only : '';
  const page = sites.listPage({ admin: true, deleted: deletedFilter(req), only, ...listQuery(req) });
  for (const item of page.items) if (item.spam) item.spamText = spam.describe(item.spam, langOf(req));
  res.json({
    ...page,
    active: sites.countSites(),
    storage: { used: sites.storageUsed(), limit: config.TOTAL_MAX_GB * 1024 ** 3, admin: sites.adminStorage() },
    review: sites.countReview(),
    claude: review.enabled(),
  });
});
admin.get('/sites/:id/audit', (req, res) => {
  const site = adminSite(req, res);
  if (site) res.json({ site: sites.publicSite(site), ...accounts.auditForSite(site.id, { cursor: req.query.cursor }) });
});
// Whether the rules or Claude pointed the site out (for the statement of reasons).
// Which automated checks pointed the site out: 'rules', 'ai', true (both) or false.
function flaggedByChecks(site) {
  const rules = Boolean(site.spam);
  const ai = ['spam', 'unsure'].includes(site.ai_verdict);
  return rules && ai ? true : rules ? 'rules' : ai ? 'ai' : false;
}
// The statement of reasons the admin wrote, Czech and English (either may be empty).
const reasonOf = (req) => ({
  cs: String(req.body?.reason || '').trim().slice(0, 4000),
  en: String(req.body?.reasonEn || '').trim().slice(0, 4000),
});
// Tells the owner about a measure taken by the admin, in Czech and English,
// with the reasons the admin wrote (only when there are some).
async function notifyMeasure(req, user, measure, params = {}) {
  const reason = reasonOf(req);
  if (!(reason.cs || reason.en) || !user || user.deleted_at && measure !== 'accountDeleted') return;
  const { automated, ...rest } = params;
  await sendMail(req, { to: user.email, kind: 'measure', userId: user.id, ...mail.measureParams({ measure, params: rest, automated: automated || false, reason }) });
}

// The files of a site (also a deleted one, from the trash), for browsing them.
admin.get('/sites/:id/files', async (req, res) => {
  const site = adminSite(req, res);
  if (site) res.json({ site: sites.publicSite(site), files: await sites.listFiles(site) });
});
// One file of a site. Never run as a page here: images keep their type, the
// rest comes as plain text (or a download with ?download=1), under a sandbox.
const VIEW_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp' };
admin.get('/sites/:id/file', async (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  const root = sites.siteRoot(site);
  const parts = String(req.query.path || '').split('/').filter((p) => p && p !== '.' && p !== '..');
  const file = root && parts.length ? path.join(root, ...parts) : '';
  const stat = file.startsWith(root + path.sep) ? await fs.promises.stat(file).catch(() => null) : null;
  if (!stat?.isFile()) return fail(req, res, 404, 'notFound');
  const ext = path.extname(file).slice(1).toLowerCase();
  const download = req.query.download === '1';
  res.set({
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Type': !download && VIEW_TYPES[ext] ? VIEW_TYPES[ext] : download ? 'application/octet-stream' : 'text/plain; charset=utf-8',
  });
  if (download) res.attachment(parts.at(-1));
  fs.createReadStream(file).pipe(res);
});

admin.post('/sites/:id/delete', async (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  if (!site.deleted_at) {
    await sites.softDelete(site, { by: 'admin', ip: ipOf(req) });
    await notifyMeasure(req, site.user_id && accounts.userById(site.user_id), 'siteDeleted', { name: site.name, automated: flaggedByChecks(site) });
  }
  res.json({ ok: true });
});
admin.post('/sites/:id/preview', async (req, res) => {
  const site = adminSite(req, res);
  if (site) res.json({ preview: await sites.previewDeleted(site, { userId: accounts.currentUser(req).id, ip: ipOf(req) }) });
});
admin.post('/sites/:id/purge', async (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  await sites.purgeSite(site);
  console.log(`purged site ${site.id} (${site.name})`);
  res.json({ ok: true });
});
admin.post('/sites/:id/rename', async (req, res) => {
  const site = adminSite(req, res);
  if (site) res.json(await sites.rename(site, req.body?.name, { ip: ipOf(req), by: 'admin' }));
});
// Every live site (?spam=1: only possible spam) as a list of addresses or as files.
admin.get('/export/sites.csv', (req, res) => exporter.csv(res, { onlySpam: req.query.spam === '1' }));
admin.get('/export/sites.zip', (req, res) =>
  exporter.zip(res, { onlySpam: req.query.spam === '1' }).catch((err) => {
    console.error('export failed:', err);
    res.destroy(err);
  }),
);
// Link spam statistics for the admin; ?days=7|30|90.
admin.get('/spam', (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  res.json(sites.spamStats(days));
});
// How far Claude got with the sites (for the Kontrola tab).
admin.get('/claude', (req, res) => res.json(sites.claudeStatus()));
// Claude checks every live site it has not checked yet, in the background.
admin.post('/review-now', (req, res) => {
  if (!review.enabled()) return fail(req, res, 400, 'reviewOff');
  res.json({ started: sites.reviewNow() });
});
admin.post('/review-all', (req, res) => {
  if (!review.enabled()) return fail(req, res, 400, 'reviewOff');
  const queued = sites.reviewAll();
  accounts.audit('admin.review_all', { ip: ipOf(req), detail: { queued } });
  res.json({ queued });
});
// A site on the review list is fine: off the list, shown to search engines.
admin.post('/sites/:id/not-spam', (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  sites.clearSpam(site, { ip: ipOf(req) });
  res.json({ ok: true });
});
// Hides a site from search engines (it stays online), with the reasons for
// its owner, or keeps hidden a site the automatic check hid.
admin.post('/sites/:id/hide', async (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  if (!site.hidden_at && !site.deleted_at) {
    sites.setHidden(site, true, { ip: ipOf(req) });
    await notifyMeasure(req, site.user_id && accounts.userById(site.user_id), 'siteHidden', { name: site.name, automated: flaggedByChecks(site) });
  } else if (site.hidden_auto) {
    // Hidden by the automatic check: the admin keeps it so (the owner already knows).
    sites.setHidden(site, true, { ip: ipOf(req) });
  }
  res.json({ ok: true });
});
admin.post('/sites/:id/unhide', (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  sites.setHidden(site, false, { ip: ipOf(req) });
  res.json({ ok: true });
});
// Asks Claude about one site now (it takes a few seconds).
admin.post('/sites/:id/review', async (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  if (!review.enabled()) return fail(req, res, 400, 'reviewOff');
  const after = await sites.reviewSite(site);
  if (!after?.ai_checked_at || after.ai_checked_at === site.ai_checked_at) return fail(req, res, 502, 'reviewFailed');
  res.json({ verdict: after.ai_verdict, reason: after.ai_reason });
});
// Every e-mail sent, and the ones waiting in the queue (mail.js).
admin.get('/emails', (req, res) => {
  const status = ['queued', 'failed'].includes(req.query.status) ? req.query.status : 'all';
  res.json(mail.listPage({ status, ...listQuery(req) }));
});
admin.post('/emails/:id/retry', async (req, res) => {
  const result = await mail.retry(Number(req.params.id));
  if (!result) return fail(req, res, 404, 'notFound');
  accounts.audit('admin.email_retry', { ip: ipOf(req), detail: { email: Number(req.params.id) } });
  res.json({ status: result });
});
// An e-mail as its recipient sees it, in a new tab (its own policy, as the preview below).
admin.get('/emails/:id/view', (req, res) => {
  const html = mail.emailHtml(Number(req.params.id));
  if (!html) return fail(req, res, 404, 'notFound');
  sendEmailPage(res, html);
});
// Announcements to every account: a change of the terms or a general notice.
admin.get('/announcements', (req, res) => res.json({ items: announce.list(), recipients: announce.recipientCount(), termsVersions: announce.termsVersions() }));
const announceFail = (req, res, err) => {
  if (!(err instanceof announce.AnnounceError)) throw err;
  return res.status(err.code === 'announceSentBefore' ? 409 : 400).json({ error: t(langOf(req), err.code), code: err.code, ...err.details });
};
// The preview opens in a new tab as the e-mail itself. It is kept for a few
// minutes under a random id, and served with its own policy: the admin
// page's one would block the e-mail's inline styles and embedded font.
const previews = new Map();
admin.post('/announcements/preview', (req, res) => {
  try {
    const rendered = announce.preview(req.body || {});
    const now = Date.now();
    for (const [key, p] of previews) if (p.expires < now) previews.delete(key);
    const id = crypto.randomBytes(12).toString('hex');
    previews.set(id, { html: rendered.html, expires: now + 10 * 60 * 1000 });
    res.json({ ...rendered, url: `/api/admin/announcements/preview/${id}` });
  } catch (err) {
    announceFail(req, res, err);
  }
});
admin.get('/announcements/preview/:id', (req, res) => {
  const preview = previews.get(req.params.id);
  if (!preview || preview.expires < Date.now()) return fail(req, res, 404, 'notFound');
  sendEmailPage(res, preview.html);
});
function sendEmailPage(res, html) {
  res.set({
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Type': 'text/html; charset=utf-8',
  });
  res.send(html);
}
admin.post('/announcements', (req, res) => {
  try {
    const body = req.body || {};
    res.json(announce.create(body, { userId: accounts.currentUser(req).id, ip: ipOf(req), onlyNew: body.onlyNew === true, again: body.again === true }));
  } catch (err) {
    announceFail(req, res, err);
  }
});
// A password on a site of the admin account (sitelock.js): { password } sets
// it, { random: true } makes one up, { password: null } removes it.
admin.post('/sites/:id/lock', (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  const password = sitelock.setPassword(site, req.body?.password ?? null, { ip: ipOf(req), random: req.body?.random === true });
  res.json({ locked: Boolean(password), password, url: sitelock.shareUrl(sites.siteById(site.id)) });
});
admin.post('/sites/:id/reset-password', (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  if (site.user_id) return fail(req, res, 400, 'accountSite');
  res.json({ name: site.name, password: sites.resetPassword(site) });
});

admin.get('/stats', (req, res) => {
  const range = String(req.query.range || '24h');
  if (!req.query.site) return res.json(stats.series({}, range));
  const site = sites.activeSite(String(req.query.site));
  if (!site) return fail(req, res, 404, 'siteNotFound');
  res.json(stats.series({ siteId: site.id }, range));
});
admin.get('/users', (req, res) => {
  const page = accounts.listUsersPage({ deleted: deletedFilter(req), ...listQuery(req) });
  // Names that look made up get a mark (spam.checkName).
  for (const u of page.items) u.nameFlag = u.isAdmin ? null : spam.checkName(u.firstName, u.lastName);
  res.json({ ...page, active: accounts.countUsers() });
});
admin.get('/users/:id/audit', (req, res) => {
  const user = adminUser(req, res);
  if (user) res.json({ user: accounts.publicUser(user), ...accounts.auditForUser(user.id, { forOwner: false, cursor: req.query.cursor }) });
});
admin.post('/users/:id/delete', async (req, res) => {
  const user = adminUser(req, res);
  if (!user) return;
  if (user.is_admin) return fail(req, res, 400, 'adminAccount');
  await notifyMeasure(req, user, 'accountDeleted');
  await accounts.deleteUser(user.id, { by: 'admin', ip: ipOf(req) });
  res.json({ ok: true });
});
admin.post('/users/:id/block', async (req, res) => {
  const user = adminUser(req, res);
  if (!user) return;
  if (user.is_admin) return fail(req, res, 400, 'adminAccount');
  accounts.setBlocked(user.id, Boolean(req.body?.blocked), ipOf(req));
  if (req.body?.blocked) await notifyMeasure(req, user, 'accountBlocked');
  res.json({ ok: true, blocked: Boolean(req.body?.blocked) });
});
admin.post('/users/:id/purge', async (req, res) => {
  const user = adminUser(req, res);
  if (!user) return;
  if (user.is_admin) return fail(req, res, 400, 'adminAccount');
  await accounts.purgeUser(user.id);
  console.log(`purged account ${user.id} on request`);
  res.json({ ok: true });
});

// Reports, a page at a time: ?status=open (default) or all.
admin.get('/reports', (req, res) =>
  res.json({ ...reports.listPage({ status: req.query.status === 'all' ? 'all' : 'open', cursor: req.query.cursor, limit: req.query.limit }), open: reports.countOpen() }),
);
const adminReport = (req, res) => {
  const report = reports.byId(Number(req.params.id));
  if (!report) fail(req, res, 404, 'notFound');
  return report;
};
// Closes a report; the reporter hears the decision when they left an e-mail.
admin.post('/reports/:id/close', async (req, res) => {
  const report = adminReport(req, res);
  if (!report) return;
  const closed = reports.close(report, req.body?.resolution);
  accounts.audit('report.closed', { siteId: report.site_id, siteName: report.site_name, ip: ipOf(req), detail: { report: report.id } });
  if (closed.reporter_email && closed.resolution) {
    await sendMail(req, { to: closed.reporter_email, kind: 'reportDecision', params: { url: closed.url, id: closed.id, resolution: closed.resolution, contact: config.ABUSE_EMAIL } });
  }
  res.json({ report: reports.publicReport(closed) });
});
// Deletes the reported site and puts a page saying why at its address (the
// name stays blocked). The owner and the reporter get the reason by e-mail.
admin.post('/reports/:id/take-down', async (req, res) => {
  const report = adminReport(req, res);
  if (!report) return;
  const site = report.site_id && sites.siteById(report.site_id);
  if (!site || site.purged_at) return fail(req, res, 404, 'siteNotFound');
  const reasonCs = String(req.body?.reasonCs || '').trim().slice(0, 4000);
  const reasonEn = String(req.body?.reasonEn || '').trim().slice(0, 4000);
  if (!reasonCs) return fail(req, res, 400, 'report.reasonMissing');
  await sites.takeDown(site, { reasonCs, reasonEn, reportId: report.id, ip: ipOf(req) });
  const owner = site.user_id && accounts.userById(site.user_id);
  if (owner && !owner.deleted_at) {
    await sendMail(req, {
      to: owner.email, kind: 'measure', userId: owner.id,
      ...mail.measureParams({ measure: 'siteDeleted', params: { name: site.name }, reason: { cs: reasonCs, en: reasonEn } }),
    });
  }
  const closed = report.status === 'open' ? reports.close(report, `Web ${site.name} jsme smazali. Důvod: ${reasonCs}`) : report;
  if (report.status === 'open') {
    accounts.audit('report.closed', { siteId: site.id, siteName: site.name, ip: ipOf(req), detail: { report: report.id } });
    if (closed.reporter_email) {
      await sendMail(req, { to: closed.reporter_email, kind: 'reportDecision', params: { url: closed.url, id: closed.id, resolution: closed.resolution, contact: config.ABUSE_EMAIL } });
    }
  }
  res.json({ report: reports.publicReport(closed) });
});
admin.post('/sites/:id/lift-takedown', (req, res) => {
  const site = adminSite(req, res);
  if (!site) return;
  sites.liftTakedown(site.name, { ip: ipOf(req) });
  res.json({ ok: true });
});
admin.post('/reports/:id/reopen', (req, res) => {
  const report = adminReport(req, res);
  if (report) res.json({ report: reports.publicReport(reports.reopen(report)) });
});

admin.get('/whitelist', (req, res) => res.json({ ips: accounts.listWhitelist(), yourIp: ipOf(req) }));
admin.post('/whitelist', (req, res) => {
  if (!accounts.addWhitelist(req.body?.ip, req.body?.note)) return fail(req, res, 400, 'ipInvalid');
  res.json({ ips: accounts.listWhitelist() });
});
admin.post('/whitelist/remove', (req, res) => {
  accounts.removeWhitelist(req.body?.ip);
  res.json({ ips: accounts.listWhitelist() });
});

api.use('/admin', admin);

if (config.MAIL_DEV_OUTBOX) {
  // Tests read sent e-mails here. Never enabled in production.
  api.get('/dev/outbox', (req, res) => res.json({ messages: mail.outbox }));
}

/* ---------- OAuth sign-in page (/oauth/authorize) ---------- */

api.post('/oauth/requests', json, (req, res) => {
  const result = oauth.startRequest(req.body || {}, ipOf(req));
  if (result.error) return fail(req, res, 400, `oauth.${result.error}`);
  const user = accounts.currentUser(req);
  res.json({ ...result, user: user && req._via === 'session' ? { email: user.email } : null });
});

api.get('/oauth/requests/:id', (req, res) => {
  const { status } = oauth.requestStatus(req.params.id);
  res.json({ status, redirect: status === 'approved' ? oauth.takeRedirect(req.params.id) : null });
});

// Signed in in this browser: one click.
api.post('/oauth/requests/:id/approve', (req, res) => {
  const user = accounts.currentUser(req);
  if (!user || req._via !== 'session') return fail(req, res, 401, 'loginRequired');
  const redirect = oauth.approve(req.params.id, user, ipOf(req));
  if (!redirect) return fail(req, res, 410, 'linkExpired');
  res.json({ redirect });
});

api.post('/oauth/requests/:id/deny', (req, res) => {
  const redirect = oauth.deny(req.params.id);
  if (!redirect) return fail(req, res, 410, 'linkExpired');
  res.json({ redirect });
});

// Not signed in: a link by e-mail approves the request (and creates the
// account when there is none yet).
api.post('/oauth/requests/:id/email', json, async (req, res) => {
  const request = oauth.activeRequest(req.params.id);
  if (!request || request.status !== 'pending') return fail(req, res, 410, 'linkExpired');
  const email = accounts.normEmail(req.body?.email);
  if (!email) return fail(req, res, 400, 'emailInvalid');
  const user = accounts.activeUserByEmail(email);
  const firstName = accounts.cleanName(req.body?.firstName);
  const lastName = accounts.cleanName(req.body?.lastName);
  if (!user && (!firstName || !lastName)) return res.status(400).json({ error: t(langOf(req), 'oauth.needName'), needName: true });
  if (!user && spam.checkName(firstName, lastName)?.level === 'fake') return fail(req, res, 400, 'nameFake');
  if (!user && spam.isThrowaway(email)) return fail(req, res, 400, 'emailThrowaway');
  if (!(await turnstile.verify(req, ipOf(req)))) return fail(req, res, 403, 'captchaFailed');
  if (!emailAllowed(`ip:${ipOf(req)}`, `to:${email}`)) return fail(req, res, 429, 'tooManyEmails');
  const client = oauth.clientById(request.client_id);
  const token = accounts.createEmailToken({
    purpose: 'oauth', email, userId: user?.id ?? null, ip: ipOf(req), minutes: oauth.REQUEST_MINUTES,
    payload: { request: request.id, name: client.name, firstName, lastName },
  });
  await sendMail(req, {
    to: email, kind: user ? 'oauth' : 'oauthRegister', userId: user?.id ?? null,
    params: { link: emailLink(token), client: client.name, minutes: oauth.REQUEST_MINUTES, terms: `${config.PUBLIC_URL}/podminky` },
  });
  res.json({ sent: true, email });
});

api.use((req, res) => fail(req, res, 404, 'notFound'));
// One file as the request body, into an upload an agent started over MCP:
// curl -T file https://…/api/uploads/<id>/files/<path>. The secret upload id
// is the permission, no sign-in or cookies, so it stays outside the API's
// same-origin check.
// <site>/.freepages/...: what freepages.dev answers on a site's own address:
// the password form (sitelock.js) and the site's stored data (sitedata.js).
const siteServices = express.Router();
const lockForm = express.urlencoded({ extended: false, limit: '10kb' });
siteServices.post('/.freepages/unlock', lockForm, (req, res) => {
  const site = sites.activeSite(req.siteName);
  if (!site || !sitelock.isLocked(site)) return res.redirect(303, `${req.basePath}/`);
  sitelock.unlock(req, res, site, req.basePath);
});
siteServices.post('/.freepages/lock', (req, res) => {
  const site = sites.activeSite(req.siteName);
  if (!site) return res.redirect(303, `${req.basePath}/`);
  sitelock.lock(req, res, site, req.basePath);
});
siteServices.use('/.freepages/data', sitedata.siteRoutes);
function siteService(req, res, next, name, basePath, rest) {
  if (!sites.NAME_RE.test(name)) return next();
  req.siteName = name;
  req.basePath = basePath;
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  req.url = rest + query;
  siteServices(req, res, (err) => (err ? next(err) : res.status(404).json({ error: 'Not found.' })));
}

// Stored data of the admin account's sites, read and written by their pages
// (sitedata.js), and the helper script for them.
app.use('/api/sites', sitedata.router);
app.get('/data.js', (req, res) => {
  res.set({ 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
  res.send(sitedata.script());
});

app.put('/api/uploads/:id/files/*path', securityHeaders, async (req, res) => {
  try {
    const relPath = [].concat(req.params.path).join('/');
    res.json(await sites.addRawFile(req, req.params.id, relPath, { append: req.query.append === '1', offset: req.query.offset }));
  } catch (err) {
    req.resume(); // read the rest of the body, so the client gets the answer
    throw err;
  }
});
// The files in it, with sizes and SHA-256, and one that was sent by mistake removed.
app.get('/api/uploads/:id/files', securityHeaders, async (req, res) => {
  res.json(await sites.listUpload(req.params.id, { open: true }));
});
app.delete('/api/uploads/:id/files/*path', securityHeaders, async (req, res) => {
  res.json(await sites.removeRawFile(req.params.id, [].concat(req.params.path).join('/')));
});
app.use('/api', api);
mcp.mount(app, express);

// 3. <PUBLIC_URL>/<name>/... → site (or redirect to its subdomain).
app.use((req, res, next) => {
  const match = /^\/([^/]+)(\/.*)?$/.exec(req.path);
  if (!match) return next();
  const [, name, rest = ''] = match;
  if (!config.SITE_DOMAIN && rest.startsWith('/.freepages/')) return siteService(req, res, next, name, `/${name}`, rest);
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send(t(langOf(req), 'methodNotAllowed'));
  if (config.SITE_DOMAIN && sites.NAME_RE.test(name)) {
    const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    return res.redirect(301, sites.siteUrl(name) + (rest || '/').slice(1) + query);
  }
  serveSite(req, res, name, rest, `/${name}`, sites.previewRoot(name)).catch(next);
});

app.use((req, res) => notFoundPage(req, res));

function notFoundPage(req, res) {
  const lang = langOf(req);
  res.set({ 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex' });
  res.status(404).type('html').send(page(lang, t(lang, 'pageNotFoundTitle'), `<h1>${t(lang, 'pageNotFound')}</h1><p>${t(lang, 'appPageNotFoundText')}</p>`, { code: '404' }));
}

// Errors: user-facing messages for expected problems, a generic one otherwise.
app.use((err, req, res, _next) => {
  if (res.headersSent) return res.end();
  if (err instanceof sites.UserError) {
    return res.status(err.status).json({ error: t(langOf(req), err.key, err.params), ...err.extra });
  }
  if (err.type === 'entity.parse.failed') return fail(req, res, 400, 'invalidJson');
  console.error(err);
  fail(req, res, 500, 'serverError');
});

db.open();
sites.init().then(() => {
  announce.init();
  mail.initQueue();
  const housekeeping = () =>
    accounts
      .cleanup()
      .then(() => stats.cleanup())
      .then(() => oauth.cleanup())
      .then(() => sites.cleanupUploads())
      .then(() => reports.cleanup())
      .then(() => mail.cleanup())
      .catch((err) => console.error('cleanup failed:', err));
  housekeeping();
  setInterval(housekeeping, 60_000).unref();
  app.listen(config.PORT, () => {
    console.log(`Website publisher listening on :${config.PORT}`);
    console.log(`  app:   ${config.PUBLIC_URL}`);
    console.log(`  sites: ${sites.siteUrl('<name>')}`);
    console.log(`  data:  ${config.DATA_DIR}`);
  });
});
