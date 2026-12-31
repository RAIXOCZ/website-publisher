'use strict';
// A password on a site of the admin account: the site opens only after the
// password is entered on its own address (or comes in a link with
// ?fp_password=...), and its stored data (sitedata.js) is read and written only
// with it. The unlocked browser keeps a cookie for that site's address: an
// HMAC of the site id keyed by the password hash, so changing or removing the
// password logs everyone out. Publishing new files keeps the password. The
// password itself is kept too, so the admin can copy a link with it.

const crypto = require('crypto');
const config = require('./config');
const { run } = require('./db');
const accounts = require('./accounts');
const auth = require('./auth');
const sites = require('./sites');
const { langOf, t } = require('./i18n');

const COOKIE_DAYS = 30;
const PARAM = 'fp_password';
const MIN_LENGTH = 4;

const isLocked = (site) => Boolean(site?.lock_hash);

function hash(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function checkPassword(site, password) {
  if (!isLocked(site) || !password) return false;
  const [salt, expected] = site.lock_hash.split('$');
  const actual = hash(String(password).trim(), salt);
  return actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

const token = (site) => crypto.createHmac('sha256', site.lock_hash).update(`site:${site.id}`).digest('base64url');
const cookieName = (site) => `fp_site_${site.id}`;

function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// Whether this request may see the site: the cookie, or the password in the
// X-Site-Password header (scripts and curl).
function unlocked(req, site) {
  if (!isLocked(site)) return true;
  const cookie = cookieOf(req, cookieName(site));
  const expected = token(site);
  if (cookie && cookie.length === expected.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(expected))) return true;
  const header = req.headers['x-site-password'];
  if (!header) return false;
  if (auth.tooManyAttempts(req)) return false;
  if (checkPassword(site, header)) return true;
  auth.recordFailure(req);
  return false;
}

// Sets (or, with null, removes) the password; `random` makes one up.
// Only sites of the admin account. Returns the password (or null).
function setPassword(site, password, { ip, random = false } = {}) {
  const owner = site.user_id && accounts.userById(site.user_id);
  if (!owner?.is_admin) throw new sites.UserError('lockAdminOnly', 400);
  if (random) password = sites.generatePassword();
  if (password === null || password === undefined || String(password).trim() === '') {
    run('UPDATE sites SET lock_hash = NULL, lock_password = NULL WHERE id = ?', site.id);
    accounts.audit('site.unlocked_by_admin', { userId: site.user_id, siteId: site.id, siteName: site.name, ip });
    return null;
  }
  const clean = String(password).trim();
  if (clean.length < MIN_LENGTH) throw new sites.UserError('lockTooShort', 400, {}, { min: MIN_LENGTH });
  if (clean.length > 200) throw new sites.UserError('lockTooLong', 400);
  const salt = crypto.randomBytes(16).toString('hex');
  run('UPDATE sites SET lock_hash = ?, lock_password = ? WHERE id = ?', `${salt}$${hash(clean, salt)}`, clean, site.id);
  accounts.audit('site.locked_by_admin', { userId: site.user_id, siteId: site.id, siteName: site.name, ip });
  return clean;
}

// The site's address with the password in it, to send to someone.
const shareUrl = (site) => (isLocked(site) && site.lock_password ? `${sites.siteUrl(site.name)}?${PARAM}=${encodeURIComponent(site.lock_password)}` : null);

const setCookie = (res, site, basePath) => {
  const secure = config.SCHEME === 'https' ? '; Secure' : '';
  res.append('Set-Cookie', `${cookieName(site)}=${token(site)}; Path=${basePath || '/'}; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_DAYS * 86400}${secure}`);
};

// A link with ?fp_password=...: with the right password, the cookie is set and
// the same address opens without it (so it stays out of the history). True
// when it answered the request.
function fromLink(req, res, site, basePath) {
  if (!isLocked(site) || !(PARAM in req.query)) return false;
  const url = new URL(req.originalUrl, 'http://x');
  const password = url.searchParams.get(PARAM);
  url.searchParams.delete(PARAM);
  const clean = url.pathname + url.search;
  if (auth.tooManyAttempts(req)) {
    lockPage(req, res, site, basePath, { blocked: true, next: clean });
    return true;
  }
  if (!checkPassword(site, password)) {
    auth.recordFailure(req);
    lockPage(req, res, site, basePath, { wrong: true, next: clean });
    return true;
  }
  setCookie(res, site, basePath);
  res.set('Referrer-Policy', 'no-referrer');
  res.redirect(303, clean);
  return true;
}

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The page asking for the password (401), at every address of a locked site.
function lockPage(req, res, site, basePath, { wrong = false, blocked = false, next = req.originalUrl } = {}) {
  const { page } = require('./serve');
  const lang = langOf(req);
  if (!next.startsWith(`${basePath}/`) || next.includes('/.freepages/')) next = `${basePath}/`;
  const error = blocked ? t(lang, 'tooManyAttempts') : wrong ? t(lang, 'lock.wrong') : '';
  const body = `<h1>${escape(t(lang, 'lock.title'))}</h1><p>${escape(t(lang, 'lock.text', { name: site.name }))}</p>
<form class="lock" method="post" action="${escape(basePath)}/.freepages/unlock">
<input type="hidden" name="next" value="${escape(next)}">
<input type="password" name="password" autocomplete="current-password" required autofocus aria-label="${escape(t(lang, 'lock.password'))}" placeholder="${escape(t(lang, 'lock.password'))}">
<button class="btn primary" type="submit">${escape(t(lang, 'lock.open'))}</button>
</form>${error ? `<p class="lock-error" role="alert">${escape(error)}</p>` : ''}`;
  res.status(401).set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  res.type('html').send(page(lang, t(lang, 'lock.title'), body, { actions: [], help: false }));
}

// POST <site>/.freepages/unlock (a form): the password, then back to the page.
function unlock(req, res, site, basePath) {
  const password = String(req.body?.password || '');
  const next = String(req.body?.next || '');
  const target = next.startsWith(`${basePath}/`) && !next.startsWith('//') && !next.includes('\\') ? next : `${basePath}/`;
  if (auth.tooManyAttempts(req)) return lockPage(req, res, site, basePath, { blocked: true });
  if (!checkPassword(site, password)) {
    auth.recordFailure(req);
    return lockPage(req, res, site, basePath, { wrong: true });
  }
  setCookie(res, site, basePath);
  res.redirect(303, target);
}

// POST <site>/.freepages/lock: forget the password in this browser.
function lock(req, res, site, basePath) {
  res.append('Set-Cookie', `${cookieName(site)}=; Path=${basePath || '/'}; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.redirect(303, `${basePath}/`);
}

module.exports = { isLocked, unlocked, setPassword, lockPage, unlock, lock, checkPassword, shareUrl, fromLink, PARAM };
