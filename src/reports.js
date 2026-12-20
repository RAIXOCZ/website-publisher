'use strict';

// Reports of illegal content or of breaches of the terms (notice and action
// under the Digital Services Act, art. 16). Anyone can send one from the
// /nahlasit page; the admin reviews them in the admin panel, and the reporter
// (when they left an e-mail) hears that it arrived and what was decided.
const config = require('./config');
const sites = require('./sites');
const { one, all, run, now, encodeCursor, decodeCursor, pageSize } = require('./db');

const CATEGORIES = ['spam', 'phishing', 'malware', 'csam', 'copyright', 'hate', 'privacy', 'other'];
// For e-mails; the page has the same labels in public/i18n.js.
const CATEGORY_LABELS = {
  cs: {
    spam: 'spam nebo web jen kvůli odkazům', phishing: 'phishing nebo podvod', malware: 'malware nebo škodlivý software', csam: 'sexuální zneužívání dětí',
    copyright: 'porušení autorských práv nebo ochranné známky', hate: 'násilí, nenávist nebo terorismus',
    privacy: 'osobní údaje, pomluva nebo obtěžování', other: 'jiné porušení zákona nebo podmínek',
  },
  en: {
    spam: 'spam or a site only for links', phishing: 'phishing or fraud', malware: 'malware or harmful software', csam: 'child sexual abuse',
    copyright: 'copyright or trademark infringement', hate: 'violence, hatred or terrorism',
    privacy: 'personal data, defamation or harassment', other: 'other breach of the law or the terms',
  },
};
const categoryLabel = (lang, category) => (CATEGORY_LABELS[lang] || CATEGORY_LABELS.cs)[category] || category;
// Reports of child sexual abuse material may be anonymous (DSA art. 16(2)(c)).
const ANONYMOUS_OK = new Set(['csam']);

const clean = (value, max) => String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);

/** The name of the site a typed URL (or bare name) points at, or ''. */
function siteNameFrom(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  if (sites.NAME_RE.test(text.toLowerCase())) return text.toLowerCase();
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return '';
  }
  const host = url.hostname.toLowerCase();
  const domain = config.SITE_DOMAIN;
  if (domain && host.endsWith(`.${domain}`)) {
    const sub = host.slice(0, -domain.length - 1);
    if (!sub.includes('.')) return sub;
  }
  if (host === new URL(config.PUBLIC_URL).hostname.toLowerCase() || host === domain) {
    return decodeURIComponent(url.pathname.split('/')[1] || '').toLowerCase();
  }
  return '';
}

// The published site a report is about, or null: only live sites can be reported.
function findSite(input) {
  const name = siteNameFrom(input);
  return name ? sites.activeSite(name) : null;
}

/** Checks a sent form. Returns { data } or { error } (a key of src/i18n.js). */
function validate(body) {
  const url = clean(body?.url, 2000);
  const category = CATEGORIES.includes(body?.category) ? body.category : '';
  const explanation = clean(body?.explanation, 10_000);
  const name = clean(body?.name, 160);
  const email = clean(body?.email, 254).toLowerCase();
  if (!url) return { error: 'report.urlMissing' };
  if (!findSite(url)) return { error: 'report.siteNotFound' };
  if (!category) return { error: 'report.categoryMissing' };
  if (explanation.length < 10) return { error: 'report.explanationMissing' };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'emailInvalid' };
  if (!ANONYMOUS_OK.has(category) && (!name || !email)) return { error: 'report.contactMissing' };
  if (body?.goodFaith !== true) return { error: 'report.goodFaithMissing' };
  return { data: { url, category, explanation, name, email } };
}

function create({ url, category, explanation, name, email }, { ip }) {
  const site = findSite(url);
  const { lastInsertRowid } = run(
    `INSERT INTO reports (created_at, site_id, site_name, url, category, explanation, reporter_name, reporter_email, ip)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    now(), site?.id ?? null, site?.name ?? null, url, category, explanation, name || null, email || null, ip,
  );
  return byId(Number(lastInsertRowid));
}

const byId = (id) => one('SELECT * FROM reports WHERE id = ?', id);

function publicReport(row) {
  const site = row.site_id ? sites.siteById(row.site_id) : null;
  return {
    id: row.id,
    createdAt: row.created_at,
    url: row.url,
    category: row.category,
    explanation: row.explanation,
    reporterName: row.reporter_name,
    reporterEmail: row.reporter_email,
    ip: row.ip,
    status: row.status,
    closedAt: row.closed_at,
    resolution: row.resolution,
    siteName: row.site_name,
    site: site && !site.purged_at
      ? { ...sites.publicSite(site), deletedAt: site.deleted_at, ownerId: site.user_id, takenDown: Boolean(site.deleted_at && sites.takedownFor(site.name)?.site_id === site.id) }
      : null,
  };
}

/** One page of reports, newest first; `status` is 'open' (default) or 'all'. */
function listPage({ status = 'open', cursor = null, limit } = {}) {
  const where = [];
  const args = [];
  if (status !== 'all') where.push("status = 'open'");
  const after = decodeCursor(cursor);
  if (Number.isInteger(after)) {
    where.push('id < ?');
    args.push(after);
  }
  const size = pageSize(limit);
  const rows = all(`SELECT * FROM reports ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`, ...args, size + 1);
  const more = rows.length > size;
  const items = rows.slice(0, size);
  return { items: items.map(publicReport), next: more ? encodeCursor(items.at(-1).id) : null };
}

const countOpen = () => one("SELECT COUNT(*) AS n FROM reports WHERE status = 'open'").n;

function close(report, resolution) {
  run("UPDATE reports SET status = 'closed', closed_at = ?, resolution = ? WHERE id = ?", now(), clean(resolution, 4000) || null, report.id);
  return byId(report.id);
}

function reopen(report) {
  run("UPDATE reports SET status = 'open', closed_at = NULL, resolution = NULL WHERE id = ?", report.id);
  return byId(report.id);
}

// Handled reports are kept for 3 years (the privacy policy says so).
function cleanup() {
  run("DELETE FROM reports WHERE status = 'closed' AND closed_at < ?", new Date(Date.now() - 3 * 365 * 24 * 3600_000).toISOString());
}

module.exports = { cleanup, findSite, CATEGORIES, categoryLabel, siteNameFrom, validate, create, byId, publicReport, listPage, countOpen, close, reopen };
