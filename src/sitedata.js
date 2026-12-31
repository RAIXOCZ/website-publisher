'use strict';
// Stored data for the admin account's own sites: a simple key-value store a
// site reads and writes with fetch (or the /data.js helper). Anyone who opens
// the site may read and write it, without signing in; writes are limited per
// IP address. A site with a password (sitelock.js) needs it for both. Sites of
// other accounts have none: their addresses answer 404.
//
// The site's pages use <site>/.freepages/data (their own address, so the
// password cookie goes along); scripts can use /api/sites/<name>/data with
// the password in X-Site-Password.

const express = require('express');
const config = require('./config');
const { one, all, run, now } = require('./db');
const accounts = require('./accounts');
const auth = require('./auth');
const sites = require('./sites');
const sitelock = require('./sitelock');

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const MAX_VALUE = 64 * 1024; // bytes of JSON per value
const MAX_KEYS = 1000;
const WRITES_PER_MINUTE = 120; // per IP address and site

const error = (res, status, message) => res.status(status).json({ error: message });

// The site, if the admin account owns it.
function adminSite(name) {
  const site = sites.activeSite(String(name || '').toLowerCase());
  if (!site || !site.user_id) return null;
  return accounts.userById(site.user_id)?.is_admin ? site : null;
}

// The site's own address, and the app's, may write from a browser.
function allowedOrigins(name) {
  const origins = new Set([new URL(config.PUBLIC_URL).origin]);
  try {
    origins.add(new URL(sites.siteUrl(name)).origin);
  } catch {}
  return origins;
}

function cors(req, res, next) {
  const origin = req.headers.origin;
  res.set('Vary', 'Origin');
  // Pages of other websites may read; only the site itself writes from a browser.
  res.set('Access-Control-Allow-Origin', origin && allowedOrigins(req.params.name).has(origin) ? origin : '*');
  if (req.method === 'OPTIONS') {
    res.set({
      'Access-Control-Allow-Methods': 'GET, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Site-Password',
      'Access-Control-Max-Age': '600',
    });
    return res.status(204).end();
  }
  res.set('Cache-Control', 'no-store');
  next();
}

function withSite(req, res, next) {
  const site = adminSite(req.siteName || req.params.name);
  if (!site) return error(res, 404, 'No stored data for this site.');
  req.site = site;
  if (!sitelock.unlocked(req, site)) return res.status(401).json({ error: 'This site has a password. Open the site and enter it, or send it in the X-Site-Password header.', locked: true });
  next();
}

// Writes: from the site's own pages (or a script without an Origin, like
// curl), at most WRITES_PER_MINUTE per IP address and site.
const writes = new Map();
function writeGuard(req, res, next) {
  const origin = req.headers.origin;
  if (origin && !allowedOrigins(req.site.name).has(origin)) return error(res, 403, 'Only the site itself can change its data.');
  const key = `${req.site.id}:${accounts.normIp(auth.clientIp(req))}`;
  const cutoff = Date.now() - 60_000;
  const recent = (writes.get(key) || []).filter((t) => t > cutoff);
  if (recent.length >= WRITES_PER_MINUTE) return error(res, 429, 'Too many changes, try again in a minute.');
  recent.push(Date.now());
  writes.set(key, recent);
  next();
}
// Forget the addresses once their minute is over.
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [key, times] of writes) if (!times.some((t) => t > cutoff)) writes.delete(key);
}, 60_000).unref();

const parse = (row) => ({ key: row.key, value: JSON.parse(row.value), updatedAt: row.updated_at });
const getAll = (siteId) => all('SELECT * FROM site_data WHERE site_id = ? ORDER BY key', siteId).map(parse);

function setValue(site, key, value) {
  if (!KEY_RE.test(key)) throw Object.assign(new Error(`Invalid key "${String(key).slice(0, 50)}": letters, digits and . _ : / - only, at most 200 characters.`), { status: 400 });
  if (value === undefined) throw Object.assign(new Error(`No value for "${key}". Send {"value": …}; to delete, use DELETE.`), { status: 400 });
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > MAX_VALUE) throw Object.assign(new Error(`The value of "${key}" is over 64 KB.`), { status: 413 });
  const exists = one('SELECT 1 AS x FROM site_data WHERE site_id = ? AND key = ?', site.id, key);
  if (!exists && (one('SELECT COUNT(*) AS n FROM site_data WHERE site_id = ?', site.id)?.n || 0) >= MAX_KEYS) {
    throw Object.assign(new Error(`A site can store at most ${MAX_KEYS} keys.`), { status: 413 });
  }
  run(
    `INSERT INTO site_data (site_id, key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(site_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    site.id, key, json, now(),
  );
}

const json = express.json({ limit: '1mb' });
const dataRoutes = express.Router();

// Everything: { data: { key: value }, updatedAt: { key: time } }.
dataRoutes.get('/', (req, res) => {
  const rows = getAll(req.site.id);
  res.json({ site: req.site.name, data: Object.fromEntries(rows.map((r) => [r.key, r.value])), updatedAt: Object.fromEntries(rows.map((r) => [r.key, r.updatedAt])) });
});
// Several keys at once: { key: value, … }; null deletes the key.
dataRoutes.patch('/', writeGuard, json, (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error(res, 400, 'Send an object: {"key": value, …}.');
  try {
    for (const [key, value] of Object.entries(body)) {
      if (value === null) run('DELETE FROM site_data WHERE site_id = ? AND key = ?', req.site.id, key);
      else setValue(req.site, key, value);
    }
  } catch (err) {
    return error(res, err.status || 400, err.message);
  }
  const rows = getAll(req.site.id);
  res.json({ site: req.site.name, data: Object.fromEntries(rows.map((r) => [r.key, r.value])) });
});
dataRoutes.get('/*key', (req, res) => {
  const key = [].concat(req.params.key).join('/');
  const row = one('SELECT * FROM site_data WHERE site_id = ? AND key = ?', req.site.id, key);
  if (!row) return error(res, 404, `No value for "${key}".`);
  res.json(parse(row));
});
// One key: { "value": … }.
dataRoutes.put('/*key', writeGuard, json, (req, res) => {
  const key = [].concat(req.params.key).join('/');
  try {
    setValue(req.site, key, req.body?.value);
  } catch (err) {
    return error(res, err.status || 400, err.message);
  }
  res.json(parse(one('SELECT * FROM site_data WHERE site_id = ? AND key = ?', req.site.id, key)));
});
dataRoutes.delete('/*key', writeGuard, (req, res) => {
  const key = [].concat(req.params.key).join('/');
  const { changes } = run('DELETE FROM site_data WHERE site_id = ? AND key = ?', req.site.id, key);
  res.json({ key, deleted: Number(changes) > 0 });
});

// /api/sites/<name>/data, from anywhere.
const router = express.Router();
router.use('/:name/data', cors, withSite, dataRoutes);
// <site>/.freepages/data, from the site's own pages (req.siteName set by the caller).
const siteRoutes = express.Router();
siteRoutes.use((req, res, next) => (res.set('Cache-Control', 'no-store'), next()), withSite, dataRoutes);

// The helper for a site's pages: <script src="https://freepages.dev/data.js"></script>
const script = () => `/* freepages.dev stored data: ${config.PUBLIC_URL}/docs */
(function () {
  // The site's own address: <name>.<domain>, or <app>/<name> without subdomains.
  var suffix = ${JSON.stringify(config.SITE_DOMAIN ? `.${config.SITE_DOMAIN}` : '')};
  var host = location.hostname;
  var onSubdomain = suffix && host.slice(-suffix.length) === suffix;
  var name = onSubdomain ? host.slice(0, -suffix.length) : location.pathname.split('/')[1];
  var BASE = location.origin + (onSubdomain ? '' : '/' + name) + '/.freepages/data';
  function call(method, path, body) {
    var options = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(BASE + path, options).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
        return data;
      });
    });
  }
  var key = function (k) { return '/' + String(k).split('/').map(encodeURIComponent).join('/'); };
  var store = {
    site: name,
    all: function () { return call('GET', '').then(function (r) { return r.data; }); },
    get: function (k, fallback) {
      return call('GET', key(k)).then(function (r) { return r.value; }, function () { return fallback; });
    },
    set: function (k, value) { return call('PUT', key(k), { value: value }).then(function (r) { return r.value; }); },
    setMany: function (values) { return call('PATCH', '', values).then(function (r) { return r.data; }); },
    remove: function (k) { return call('DELETE', key(k)).then(function (r) { return r.deleted; }); },
    // <input type="checkbox" data-store="key">: shows the stored value; a click saves it.
    bind: function (root) {
      var boxes = Array.prototype.slice.call((root || document).querySelectorAll('input[type=checkbox][data-store]'));
      return store.all().then(function (data) {
        boxes.forEach(function (box) {
          var k = box.getAttribute('data-store');
          if (k in data) box.checked = Boolean(data[k]);
          box.addEventListener('change', function () {
            store.set(k, box.checked).catch(function (err) {
              box.checked = !box.checked;
              alert(err.message);
            });
          });
        });
        return data;
      });
    },
  };
  window.freepages = window.freepages || {};
  window.freepages.data = store;
  if (document.currentScript && document.currentScript.hasAttribute('data-bind')) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { store.bind(); });
    else store.bind();
  }
})();
`;

module.exports = { router, siteRoutes, script, adminSite, WRITES_PER_MINUTE };
