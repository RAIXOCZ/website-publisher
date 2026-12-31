'use strict';

// SQLite via Node's built-in node:sqlite (no native dependency).
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const config = require('./config');

let db;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  is_admin INTEGER NOT NULL DEFAULT 0,  -- the ADMIN_EMAIL account
  blocked_at TEXT,            -- set when the admin stops the account from adding/editing sites
  created_at TEXT NOT NULL,
  created_ip TEXT,
  deleted_at TEXT,
  deleted_by TEXT,            -- 'user' or 'admin'
  purge_after TEXT,           -- personal data is erased after this
  purged_at TEXT
);
-- One active account per e-mail; deleted accounts keep their row until purged.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_active ON users(email) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS sites (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  password_hash TEXT,         -- only for password sites published from whitelisted IPs
  salt TEXT,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  deleted_by TEXT,
  trash_dir TEXT,             -- where the files of a deleted site are kept
  purge_after TEXT,
  purged_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_name_active ON sites(name) WHERE deleted_at IS NULL;
-- Lists are read a page at a time, newest first (see sites.listPage).
CREATE INDEX IF NOT EXISTS sites_updated ON sites(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sites_user ON sites(user_id, updated_at DESC, id DESC);

-- Every e-mail sent, and the ones waiting to be sent (Resend's limits):
-- status is queued, sent, failed (will not be tried again) or expired (its
-- link ran out while it waited). E-mails with a sign-in or confirmation
-- link lose their text once sent; announcements keep only a reference.
CREATE TABLE IF NOT EXISTS emails (
  id INTEGER PRIMARY KEY,
  to_addr TEXT NOT NULL,
  user_id INTEGER,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  announcement_id INTEGER,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  next_at TEXT,
  expires_at TEXT,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS emails_queue ON emails(status, next_at);
CREATE INDEX IF NOT EXISTS emails_to ON emails(to_addr);

-- One-time links sent by e-mail (login, publish confirmation, account deletion).
CREATE TABLE IF NOT EXISTS email_tokens (
  hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  email TEXT NOT NULL,
  user_id INTEGER,
  payload TEXT,
  ip TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER,
  site_id INTEGER,
  site_name TEXT,
  action TEXT NOT NULL,
  ip TEXT,
  detail TEXT                 -- JSON; may contain e-mail addresses (admin only)
);
CREATE INDEX IF NOT EXISTS audit_user ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS audit_site ON audit_log(site_id);

CREATE TABLE IF NOT EXISTS previews (
  code TEXT PRIMARY KEY,
  user_id INTEGER,
  ip TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Page views per site and hour (no data about visitors).
CREATE TABLE IF NOT EXISTS site_views (
  site_id INTEGER NOT NULL,
  hour TEXT NOT NULL,           -- UTC, e.g. 2026-10-21T14
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, hour)
);
CREATE INDEX IF NOT EXISTS site_views_hour ON site_views(hour);

-- Apps (MCP clients) that registered themselves for OAuth sign-in.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,  -- JSON array
  created_at TEXT NOT NULL
);

-- An app asking for access; the user approves it in the browser or by e-mail.
CREATE TABLE IF NOT EXISTS oauth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT,
  user_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending, approved, denied, used
  code_hash TEXT,
  ip TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Reports of illegal content or breaches of the terms (notice and action, DSA art. 16).
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  site_id INTEGER,              -- the reported site, when it could be found
  site_name TEXT,
  url TEXT NOT NULL,            -- as the reporter typed it
  category TEXT NOT NULL,
  explanation TEXT NOT NULL,
  reporter_name TEXT,
  reporter_email TEXT,
  ip TEXT,
  status TEXT NOT NULL DEFAULT 'open',  -- open, closed
  closed_at TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS reports_status ON reports(status, id);

-- Addresses of sites the admin removed: they show a page saying why (in
-- Czech and English) and nobody can publish under the name again.
CREATE TABLE IF NOT EXISTS takedowns (
  name TEXT PRIMARY KEY,
  reason_cs TEXT NOT NULL,
  reason_en TEXT,
  site_id INTEGER,
  report_id INTEGER,
  created_at TEXT NOT NULL
);

-- Stored data of the admin account's sites (sitedata.js): key → JSON value.
CREATE TABLE IF NOT EXISTS site_data (
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site_id, key)
);

-- E-mails from the admin to every account: a change of the terms or a
-- general notice. Each recipient is a row, so sending resumes after a
-- restart and nobody gets the same notice twice.
CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,            -- 'terms' or 'notice'
  subject_cs TEXT NOT NULL,
  subject_en TEXT NOT NULL,
  text_cs TEXT NOT NULL,
  text_en TEXT NOT NULL,
  effective_on TEXT,             -- terms: the day the new version applies (YYYY-MM-DD)
  link TEXT,
  created_at TEXT NOT NULL,
  created_by INTEGER,
  status TEXT NOT NULL,          -- 'sending', 'paused' (quota), 'done'
  next_try_at TEXT,
  last_error TEXT,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS announcement_recipients (
  announcement_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  email TEXT NOT NULL,
  sent_at TEXT,
  error TEXT,
  PRIMARY KEY (announcement_id, user_id)
);

CREATE TABLE IF NOT EXISTS ip_whitelist (
  ip TEXT PRIMARY KEY,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
`;

function open() {
  if (db) return db;
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  db = new DatabaseSync(config.DB_FILE);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  // Columns added after the first release.
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userColumns.includes('is_admin')) db.exec('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0');
  if (!userColumns.includes('blocked_at')) db.exec('ALTER TABLE users ADD COLUMN blocked_at TEXT');
  // Link spam (see spam.js): why a site looks like it, and whether the admin said it is fine.
  const siteColumns = db.prepare('PRAGMA table_info(sites)').all().map((c) => c.name);
  if (!siteColumns.includes('spam')) db.exec('ALTER TABLE sites ADD COLUMN spam TEXT');
  if (!siteColumns.includes('spam_ok')) db.exec('ALTER TABLE sites ADD COLUMN spam_ok INTEGER NOT NULL DEFAULT 0');
  if (!siteColumns.includes('spam_checked_at')) db.exec('ALTER TABLE sites ADD COLUMN spam_checked_at TEXT');
  // How the site was first published: web, API key, MCP… (for the admin statistics).
  if (!siteColumns.includes('spam_rules')) db.exec('ALTER TABLE sites ADD COLUMN spam_rules INTEGER');
  if (!siteColumns.includes('published_via')) db.exec('ALTER TABLE sites ADD COLUMN published_via TEXT');
  // A password on a site of the admin account (sitelock.js): its hash, and the
  // password itself so the admin can copy a link with it.
  if (!siteColumns.includes('lock_hash')) db.exec('ALTER TABLE sites ADD COLUMN lock_hash TEXT');
  if (!siteColumns.includes('lock_password')) db.exec('ALTER TABLE sites ADD COLUMN lock_password TEXT');
  // Claude's review (see review.js): verdict, its reason, the site it promotes,
  // when it ran, failed tries, and when it is due next.
  for (const [col, type] of [['ai_verdict', 'TEXT'], ['ai_category', 'TEXT'], ['ai_reason', 'TEXT'], ['ai_promoted', 'TEXT'], ['ai_checked_at', 'TEXT'], ['ai_tries', 'INTEGER NOT NULL DEFAULT 0'], ['ai_due', 'TEXT'], ['ai_quiet', 'INTEGER NOT NULL DEFAULT 0'], ['ai_error', 'TEXT']]) {
    if (!siteColumns.includes(col)) db.exec(`ALTER TABLE sites ADD COLUMN ${col} ${type}`);
  }
  // The admin hid the site from search engines (served with noindex).
  if (!siteColumns.includes('hidden_at')) db.exec('ALTER TABLE sites ADD COLUMN hidden_at TEXT');
  // Hidden by the automatic check (Claude said spam), until the admin confirms or clears it.
  if (!siteColumns.includes('hidden_auto')) db.exec('ALTER TABLE sites ADD COLUMN hidden_auto INTEGER NOT NULL DEFAULT 0');
  return db;
}

const now = () => new Date().toISOString();
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const inDays = (days) => inMinutes(days * 24 * 60);

// Small helpers so callers stay short: one(sql, ...args), all(...), run(...).
const one = (sql, ...args) => open().prepare(sql).get(...args) ?? null;
const all = (sql, ...args) => open().prepare(sql).all(...args);
const run = (sql, ...args) => open().prepare(sql).run(...args);

function transaction(fn) {
  const d = open();
  d.exec('BEGIN');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  }
}

// Lists are paged with an opaque cursor: the sort key of the last row sent.
const encodeCursor = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}
// A LIKE pattern for "contains", with the user's % and _ taken literally.
const likeContains = (q) => `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const pageSize = (n, max = 100) => Math.min(max, Math.max(1, Number(n) || 50));

module.exports = { open, one, all, run, transaction, now, inMinutes, inDays, encodeCursor, decodeCursor, likeContains, pageSize };
