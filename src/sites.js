'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');
const Busboy = require('busboy');
const yauzl = require('yauzl');
const config = require('./config');
const { one, all, run, now, inMinutes, inDays, encodeCursor, decodeCursor, likeContains, pageSize } = require('./db');
const accounts = require('./accounts');
const mail = require('./mail');
const spam = require('./spam');
const review = require('./review');
const terms = require('./terms');

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED = new Set([
  'admin', 'api', 'app', 'docs', 'podminky', 'soukromi', 'terms', 'privacy', 'ucet', 'account', 'email', 'www', 'static',
  'assets', 'login', 'logout', 'mail', 'ftp', 'dashboard', 'favicon.ico', 'robots.txt', 'preview', 'mcp',
]);
// preview-xxxxxx addresses belong to temporary previews; no site may use them.
const PREVIEW_PREFIX = 'preview-';
// Files that operating systems sprinkle into folders and nobody wants published.
const JUNK = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '__macosx', '.git']);

// An expected problem to report to the user. `key` refers to a message in
// i18n.js and is translated when the response is sent.
class UserError extends Error {
  constructor(key, status = 400, extra = {}, params = {}) {
    super(key);
    this.key = key;
    this.status = status;
    this.extra = extra;
    this.params = params;
  }
}

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const randomCode = (length) => [...crypto.randomBytes(length)].map((b) => ALNUM[b % ALNUM.length]).join('');

function slugify(input) {
  return String(input || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\.zip$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
}

function validateName(name) {
  if (!name) return 'nameMissing';
  if (!NAME_RE.test(name)) return 'nameInvalid';
  if (RESERVED.has(name) || name.startsWith(PREVIEW_PREFIX) || `${name}.${config.SITE_DOMAIN}` === config.APP_HOSTNAME) {
    return 'nameReserved';
  }
  if (takedownFor(name)) return 'nameTakenDown';
  return null;
}

/* ---------- removed sites (a page says why; the name stays blocked) ---------- */

const takedownFor = (name) => one('SELECT * FROM takedowns WHERE name = ?', name);

// Deletes the site and puts a page saying why at its address.
async function takeDown(site, { reasonCs, reasonEn = '', reportId = null, ip }) {
  if (!site.deleted_at) await softDelete(site, { by: 'admin', ip });
  run(
    `INSERT INTO takedowns (name, reason_cs, reason_en, site_id, report_id, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET reason_cs = excluded.reason_cs, reason_en = excluded.reason_en, site_id = excluded.site_id, report_id = excluded.report_id`,
    site.name, reasonCs, reasonEn || null, site.id, reportId, now(),
  );
  accounts.audit('site.taken_down', { userId: site.user_id, siteId: site.id, siteName: site.name, ip, detail: { reason: reasonCs } });
}

// The address is free again (the site stays deleted).
function liftTakedown(name, { ip }) {
  const row = takedownFor(name);
  if (!row) return;
  run('DELETE FROM takedowns WHERE name = ?', name);
  accounts.audit('site.takedown_lifted', { siteId: row.site_id, siteName: name, ip });
}

const siteDir = (name) => path.join(config.SITES_DIR, name);

function siteUrl(name) {
  if (config.SITE_DOMAIN) return `${config.SCHEME}://${name}.${config.SITE_DOMAIN}/`;
  return `${config.PUBLIC_URL}/${name}/`;
}

const activeSite = (name) => (NAME_RE.test(name || '') ? one('SELECT * FROM sites WHERE name = ? AND deleted_at IS NULL', name) : null);
const siteById = (id) => one('SELECT * FROM sites WHERE id = ?', id);
const exists = (name) => Boolean(activeSite(name));

function publicSite(row) {
  return {
    id: row.id,
    name: row.name,
    url: siteUrl(row.name),
    files: row.files,
    bytes: row.bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasPassword: Boolean(row.password_hash),
  };
}

// Turns a client-supplied relative path into safe path segments, or null if
// the file should be skipped.
// File systems allow 255 bytes per name; whole paths are kept well below
// their limit too.
const NAME_MAX_BYTES = 255;
const PATH_MAX_BYTES = 1024;
const shortPath = (raw) => (String(raw).length > 80 ? `${String(raw).slice(0, 77)}...` : String(raw));

function cleanPath(raw) {
  const parts = String(raw || '').replace(/\\/g, '/').split('/');
  const out = [];
  if (Buffer.byteLength(String(raw || '')) > PATH_MAX_BYTES) throw new UserError('pathTooLong', 400, {}, { path: shortPath(raw), max: NAME_MAX_BYTES });
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..' || part.includes('\0')) throw new UserError('invalidPath', 400, {}, { path: shortPath(raw) });
    if (Buffer.byteLength(part) > NAME_MAX_BYTES) throw new UserError('pathTooLong', 400, {}, { path: shortPath(raw), max: NAME_MAX_BYTES });
    if (JUNK.has(part.toLowerCase()) || part.startsWith('._')) return null;
    out.push(part);
  }
  return out.length ? out : null;
}

class Budget {
  constructor(maxBytes = config.MAX_UPLOAD_MB * 1024 * 1024, { unlimited = false } = {}) {
    this.files = 0;
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.unlimited = unlimited; // the admin: no file count limit, only the free disk space
  }

  addFile() {
    if (++this.files > config.MAX_FILES && !this.unlimited) throw new UserError('tooManyFiles', 413, {}, { limit: config.MAX_FILES });
  }

  // A file sent again (a retried part) replaces the one received before.
  release(bytes, files = 0) {
    this.bytes = Math.max(0, this.bytes - bytes);
    this.files = Math.max(0, this.files - files);
  }

  addBytes(n) {
    this.bytes += n;
    if (this.bytes > this.maxBytes) {
      if (this.unlimited || this.maxBytes > config.MAX_UPLOAD_MB * 1024 * 1024) throw new UserError('storageFull', 507);
      throw new UserError('tooLarge', 413, {}, { limit: Math.floor(this.maxBytes / 1024 / 1024) });
    }
  }
}

// Stream that counts bytes against the budget and aborts when it is exceeded.
function counter(budget) {
  const { Transform } = require('stream');
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        budget.addBytes(chunk.length);
        cb(null, chunk);
      } catch (err) {
        cb(err);
      }
    },
  });
}

// `append` adds to a file received earlier (the next part of a big file).
// With `offset` (where the part starts in the file), a part sent again after
// a failed attempt replaces what that attempt wrote instead of doubling it.
// A file sent again without `append` replaces the earlier one.
async function writeFile(root, segments, source, budget, { append = false, offset = null } = {}) {
  const target = path.join(root, ...segments);
  if (!target.startsWith(root + path.sep)) throw new UserError('invalidPath', 400, {}, { path: segments.join('/') });
  const before = await fsp.stat(target).catch(() => null);
  if (append) {
    if (!before) throw new UserError('partWithoutStart', 400, {}, { path: shortPath(segments.join('/')) });
    if (offset !== null) {
      if (before.size < offset) throw new UserError('partWithoutStart', 400, {}, { path: shortPath(segments.join('/')) });
      if (before.size > offset) {
        await fsp.truncate(target, offset);
        budget.release(before.size - offset);
      }
    }
  } else {
    if (before) budget.release(before.size, 1);
    budget.addFile();
    await fsp.mkdir(path.dirname(target), { recursive: true });
  }
  await pipeline(source, counter(budget), fs.createWriteStream(target, { flags: append ? 'a' : 'w' }));
}

function openZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, decodeStrings: true }, (err, zip) => (err ? reject(err) : resolve(zip)));
  });
}

async function extractZip(zipFile, root, budget) {
  let zip;
  try {
    zip = await openZip(zipFile);
  } catch {
    throw new UserError('zipUnreadable');
  }
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        const handle = async () => {
          if (/\/$/.test(entry.fileName)) return;
          const segments = cleanPath(entry.fileName);
          if (!segments) return;
          const stream = await new Promise((res, rej) =>
            zip.openReadStream(entry, (err, s) => (err ? rej(err) : res(s))),
          );
          await writeFile(root, segments, stream, budget);
        };
        handle().then(() => zip.readEntry(), reject);
      });
      zip.readEntry();
    });
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('zipFailed', 400, {}, { reason: err.message });
  } finally {
    zip.close();
  }
}

// If everything sits inside a single top-level folder (the usual case when
// you drop "my-site/"), publish the contents of that folder instead.
async function unwrapSingleFolder(root) {
  let dir = root;
  let wrapper = null;
  for (;;) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) break;
    wrapper = wrapper || entries[0].name;
    dir = path.join(dir, entries[0].name);
  }
  return { dir, wrapper };
}

async function stats(dir) {
  let files = 0;
  let bytes = 0;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    files++;
    bytes += (await fsp.stat(path.join(entry.parentPath ?? entry.path, entry.name))).size;
  }
  return { files, bytes };
}

const busy = new Set();

// `name` if it is free, otherwise `name-xyz` with a random 3-character suffix.
function freeName(name) {
  if (!busy.has(name) && !exists(name)) return name;
  const base = name.slice(0, 59).replace(/-+$/, '');
  for (;;) {
    const candidate = `${base}-${randomCode(3)}`;
    if (!validateName(candidate) && !busy.has(candidate) && !exists(candidate)) return candidate;
  }
}

/* ---------- passwords (only for uploads from whitelisted IPs) ---------- */

// Passwords are generated by the server (~60 random bits), so a fast salted
// hash is enough; there is nothing to gain from a slow KDF here.
const PASSWORD_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function generatePassword() {
  const chars = [...crypto.randomBytes(12)].map((b) => PASSWORD_ALPHABET[b % PASSWORD_ALPHABET.length]).join('');
  return chars.match(/.{4}/g).join('-');
}

const hashPassword = (password, salt) => crypto.createHash('sha256').update(`${salt}:${password}`).digest('hex');

function checkSitePassword(site, password) {
  if (!site?.password_hash || !password) return false;
  const expected = Buffer.from(site.password_hash, 'hex');
  const actual = Buffer.from(hashPassword(String(password).trim().toLowerCase(), site.salt), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function resetPassword(site) {
  const password = generatePassword();
  const salt = crypto.randomBytes(16).toString('hex');
  run('UPDATE sites SET password_hash = ?, salt = ? WHERE id = ?', hashPassword(password, salt), salt, site.id);
  return password;
}

// The admin account has no limits: an upload of it may take the disk's free
// space, less a reserve so the service keeps running.
const DISK_RESERVE = 512 * 1024 * 1024;
async function adminBudget() {
  let free = Infinity;
  try {
    const disk = await fsp.statfs(config.DATA_DIR);
    free = Math.max(0, disk.bavail * disk.bsize - DISK_RESERVE);
  } catch {}
  return new Budget(free, { unlimited: true });
}
const budgetFor = (user) => (user?.is_admin ? adminBudget() : new Budget());

/* ---------- reading uploads ---------- */

// Reads a multipart request (p + f pairs, or plain files) into `raw`, adding
// the received paths to `uploaded`. Resolves with the other form fields.
function receiveFiles(req, raw, budget, uploaded, { append = false, offset = null } = {}) {
  const seen = new Set(uploaded.map((segments) => segments.join('/')));
  return new Promise((resolve, reject) => {
    const fields = {};
    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: budget.unlimited
          ? { fieldSize: 5 * 1024 * 1024 }
          : { files: config.MAX_FILES, fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, fields: config.MAX_FILES + 20, fieldSize: 5 * 1024 * 1024 },
      });
    } catch {
      return reject(new UserError('expectedUpload'));
    }
    const writes = [];
    let pendingPath = null;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      req.unpipe(bb);
      req.resume();
      reject(err);
    };

    bb.on('field', (field, value) => {
      if (field === 'p') pendingPath = value;
      else fields[field] = value;
    });
    bb.on('file', (_field, stream, info) => {
      const relPath = pendingPath || info.filename;
      pendingPath = null;
      let segments;
      try {
        segments = cleanPath(relPath);
      } catch (err) {
        stream.resume();
        return fail(err);
      }
      if (!segments || failed) return stream.resume();
      if (!append && !seen.has(segments.join('/'))) {
        seen.add(segments.join('/'));
        uploaded.push(segments);
      }
      stream.on('limit', () => fail(new UserError('tooLarge', 413, {}, { limit: config.MAX_UPLOAD_MB })));
      writes.push(writeFile(raw, segments, stream, budget, { append, offset }).catch(fail));
    });
    bb.on('filesLimit', () => fail(new UserError('tooManyFiles', 413, {}, { limit: config.MAX_FILES })));
    bb.on('error', (err) => fail(new UserError('uploadFailed', 400, {}, { reason: err.message })));
    bb.on('close', () => Promise.all(writes).then(() => !failed && resolve(fields), fail));
    req.on('aborted', () => fail(new UserError('uploadAborted')));
    req.pipe(bb);
  });
}

/**
 * Reads a multipart upload into a temporary folder. Fields (all optional):
 *   name, overwrite ("1"), password, email, firstName, lastName, preview ("1"),
 *   exact ("1": paths are final, do not unwrap a single top folder),
 *   unzip ("0": keep a lone .zip as a file instead of extracting it),
 *   base (site to copy kept files from) and keep (JSON [{ path, from }]),
 *   then pairs of p (relative path) + f (file), or just files.
 */
async function parseUpload(req, { user = null } = {}) {
  const work = path.join(config.TMP_DIR, `up-${crypto.randomUUID()}`);
  const raw = path.join(work, 'raw');
  await fsp.mkdir(raw, { recursive: true });
  const budget = await budgetFor(user);
  const uploaded = [];
  const cleanup = () => fsp.rm(work, { recursive: true, force: true }).catch(() => {});

  let fields;
  try {
    fields = await receiveFiles(req, raw, budget, uploaded);
  } catch (err) {
    await cleanup();
    throw err;
  }

  const flag = (v) => v === '1' || v === 'true';
  let keep = [];
  if (fields.keep) {
    try {
      keep = JSON.parse(fields.keep);
    } catch {
      await cleanup();
      throw new UserError('invalidJson');
    }
    if (!Array.isArray(keep)) keep = [];
  }
  return {
    work,
    raw,
    uploaded,
    keep,
    budget,
    cleanup,
    fields: {
      name: fields.name || '',
      overwrite: flag(fields.overwrite),
      preview: flag(fields.preview),
      exact: flag(fields.exact),
      unzip: fields.unzip !== '0' && fields.unzip !== 'false',
      password: fields.password || '',
      email: fields.email || '',
      firstName: fields.firstName || '',
      lastName: fields.lastName || '',
      base: fields.base || '',
      replacePreview: fields.replacePreview || '',
      upload: fields.upload || '',
    },
  };
}

/* ---------- uploads in parts ---------- */

// A request can carry at most MAX_UPLOAD_MB (Cloudflare's limit), and a long
// request fails as a whole when the connection drops for a moment. So bigger
// sites go in parts: files go to an upload started with startUpload (a big
// file in pieces, each piece after the first with append), then POST
// /api/sites with upload=<id> publishes them like a normal upload. A part
// that failed can be sent again.
//
// The upload id is a secret. An upload of a signed-in visitor takes parts
// from that account only; an "open" one (started over MCP, for an agent that
// sends files with curl, or by a visitor without an account) from anyone who
// has the id. Only the owner can publish an upload that has one.
const uploads = new Map();
// An upload an agent fills with curl expires UPLOAD_IDLE_SECONDS (a minute)
// after its last request; one from the web page (parts sent one after
// another) after ten minutes.
const PAGE_IDLE_MS = 10 * 60 * 1000;
const OPEN_UPLOADS_PER_KEY = 3;
const partBytes = () => Math.min(8 * MB, Math.floor(config.MAX_UPLOAD_MB * MB * 0.8));

async function startUpload({ user = null, ip = '', open = false } = {}) {
  await cleanupUploads();
  // A few unfinished uploads per account or address; the oldest goes first.
  const key = user ? `u${user.id}` : `ip${ip}`;
  const mine = [...uploads.entries()].filter(([, u]) => u.key === key).sort((a, b) => a[1].touched - b[1].touched);
  while (mine.length >= OPEN_UPLOADS_PER_KEY) await dropUpload(mine.shift()[0]);

  const id = crypto.randomUUID();
  const work = path.join(config.TMP_DIR, `parts-${id}`);
  const raw = path.join(work, 'raw');
  await fsp.mkdir(raw, { recursive: true });
  // The admin: no upload limit, only the free disk space.
  const budget = user?.is_admin ? await adminBudget() : new Budget(config.SITE_MAX_MB * MB);
  const idleMs = open ? config.UPLOAD_IDLE_SECONDS * 1000 : PAGE_IDLE_MS;
  uploads.set(id, { userId: user?.id ?? null, key, open: open || !user, idleMs, work, raw, uploaded: [], budget, touched: Date.now(), busy: false });
  return { id, partBytes: partBytes(), maxBytes: Number.isFinite(budget.maxBytes) ? budget.maxBytes : null, unlimited: budget.unlimited, idleSeconds: idleMs / 1000 };
}

async function dropUpload(id) {
  const upload = uploads.get(id);
  if (!upload) return;
  uploads.delete(id);
  await fsp.rm(upload.work, { recursive: true, force: true }).catch(() => {});
}

const expired = (upload) => !upload.busy && Date.now() - upload.touched > upload.idleMs;

// The upload `id`, unless it has expired; every request to it counts as activity.
function liveUpload(id) {
  const upload = uploads.get(String(id));
  if (!upload) return null;
  if (expired(upload)) {
    dropUpload(String(id));
    return null;
  }
  upload.touched = Date.now();
  return upload;
}

// The upload `id` if `user` may send parts to it.
function partsTarget(id, user) {
  const upload = liveUpload(id);
  if (!upload || (!upload.open && upload.userId !== (user?.id ?? null))) throw new UserError('uploadNotFound', 404);
  return upload;
}

// An upload an agent works on with curl: the secret id is the permission.
function openTarget(id) {
  const upload = liveUpload(id);
  if (!upload || !upload.open) throw new UserError('uploadNotFound', 404);
  return upload;
}

async function addPart(upload, receive) {
  if (upload.busy) throw new UserError('uploadBusy', 409);
  upload.busy = true;
  try {
    await receive();
  } finally {
    upload.busy = false;
    upload.touched = Date.now();
  }
  return { files: upload.budget.files, bytes: upload.budget.bytes };
}

const partOffset = (value) => (value === undefined || value === null || value === '' ? null : Math.max(0, Number.parseInt(value, 10) || 0));

// One part: files (multipart), or (append) the next piece of a file sent before.
async function addUploadPart(req, id, user, { append = false, offset = null } = {}) {
  const upload = partsTarget(id, user);
  return addPart(upload, () => receiveFiles(req, upload.raw, upload.budget, upload.uploaded, { append, offset: partOffset(offset) }));
}

function uploadPath(relPath) {
  if (!String(relPath || '').replace(/[\\/.\s]/g, '')) throw new UserError('emptyPath', 400);
  const segments = cleanPath(relPath);
  if (!segments) throw new UserError('invalidPath', 400, {}, { path: shortPath(relPath) });
  return segments;
}

async function fileHash(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

// One file as the raw request body (PUT /api/uploads/<id>/files/<path>), for
// agents with curl. Answers with the file's size and SHA-256 as received.
async function addRawFile(req, id, relPath, { append = false, offset = null } = {}) {
  const upload = openTarget(id);
  const segments = uploadPath(relPath);
  const length = Number(req.headers['content-length']);
  if (!upload.budget.unlimited && length > config.MAX_UPLOAD_MB * MB) throw new UserError('tooLarge', 413, {}, { limit: config.MAX_UPLOAD_MB });
  let file;
  const result = await addPart(upload, async () => {
    await writeFile(upload.raw, segments, req, upload.budget, { append, offset: partOffset(offset) });
    if (!append && !upload.uploaded.some((s) => s.join('/') === segments.join('/'))) upload.uploaded.push(segments);
    const target = path.join(upload.raw, ...segments);
    file = { path: segments.join('/'), size: (await fsp.stat(target)).size, sha256: await fileHash(target) };
  });
  return { ...file, totalFiles: result.files, totalBytes: result.bytes };
}

// Removes a file sent by mistake (DELETE /api/uploads/<id>/files/<path>).
async function removeRawFile(id, relPath) {
  const upload = openTarget(id);
  const key = uploadPath(relPath).join('/');
  const result = await addPart(upload, async () => {
    const index = upload.uploaded.findIndex((s) => s.join('/') === key);
    if (index < 0) throw new UserError('uploadFileNotFound', 404, {}, { path: shortPath(key) });
    const target = path.join(upload.raw, ...upload.uploaded[index]);
    const { size } = await fsp.stat(target);
    await fsp.rm(target, { force: true });
    upload.budget.release(size, 1);
    upload.uploaded.splice(index, 1);
  });
  return { removed: key, totalFiles: result.files, totalBytes: result.bytes };
}

// What an upload holds: path, size and SHA-256 of each file, and a
// fingerprint of all of them. Publishing with that fingerprint makes sure
// nothing changed in between (the URL works for anyone who has it).
async function describeUpload(upload) {
  const files = [];
  for (const segments of upload.uploaded) {
    const target = path.join(upload.raw, ...segments);
    files.push({ path: segments.join('/'), size: (await fsp.stat(target)).size, sha256: await fileHash(target) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const fingerprint = crypto.createHash('sha256').update(files.map((f) => `${f.path}\t${f.size}\t${f.sha256}\n`).join('')).digest('hex');
  return { files, totalFiles: files.length, totalBytes: files.reduce((sum, f) => sum + f.size, 0), fingerprint, expiresAfterIdleSeconds: upload.idleMs / 1000 };
}

async function listUpload(id, { userId = null, open = false } = {}) {
  const upload = open ? openTarget(id) : liveUpload(id);
  if (!upload || (!open && upload.userId !== null && upload.userId !== userId)) throw new UserError('uploadNotFound', 404);
  if (upload.busy) throw new UserError('uploadBusy', 409);
  upload.busy = true;
  try {
    return await describeUpload(upload);
  } finally {
    upload.busy = false;
    upload.touched = Date.now();
  }
}

// Takes an upload out of the list to publish it; `userId` is the publisher.
// With `fingerprint` (from listUpload), only if the files are still the same.
async function takeUpload(id, userId, { fingerprint = '' } = {}) {
  const upload = liveUpload(id);
  if (!upload || (upload.userId !== null && upload.userId !== userId)) throw new UserError('uploadNotFound', 404);
  if (upload.busy) throw new UserError('uploadBusy', 409);
  if (fingerprint) {
    upload.busy = true;
    let now;
    try {
      now = await describeUpload(upload);
    } finally {
      upload.busy = false;
    }
    if (now.fingerprint !== String(fingerprint)) throw new UserError('uploadChanged', 409, { upload: now });
  }
  uploads.delete(String(id));
  const cleanup = () => fsp.rm(upload.work, { recursive: true, force: true }).catch(() => {});
  return { work: upload.work, raw: upload.raw, uploaded: upload.uploaded, budget: upload.budget, cleanup };
}

// Swaps the (empty) files of a publish request for those of an upload.
async function useUpload(parsed, id, userId) {
  const upload = await takeUpload(id, userId);
  await parsed.cleanup();
  return { ...parsed, ...upload };
}

// Expired uploads are dropped (also checked on every request to one).
async function cleanupUploads() {
  for (const [id, upload] of uploads) if (expired(upload)) await dropUpload(id);
}

// The same kind of upload as parseUpload gives, from files sent as data
// ({ path, content, encoding: 'utf8' | 'base64' }), for the MCP server.
// Standard or URL-safe base64, padding optional, whitespace allowed.
function isBase64(text) {
  const s = text.replace(/\s/g, '');
  return /^[A-Za-z0-9+/_-]*={0,2}$/.test(s) && s.replace(/=+$/, '').length % 4 !== 1;
}

// With `upload` (from takeUpload), the files are added to the files sent
// to that upload before.
async function uploadFromFiles(files, { name = '', keep = [], upload = null, user = null } = {}) {
  let work, raw, budget, uploaded, cleanup;
  if (upload) ({ work, raw, budget, uploaded, cleanup } = upload);
  else {
    work = path.join(config.TMP_DIR, `up-${crypto.randomUUID()}`);
    raw = path.join(work, 'raw');
    await fsp.mkdir(raw, { recursive: true });
    budget = await budgetFor(user);
    uploaded = [];
    cleanup = () => fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  try {
    for (const file of Array.isArray(files) ? files : []) {
      if (!String(file?.path ?? '').replace(/[\\/.\s]/g, '')) throw new UserError('emptyPath', 400);
      const segments = cleanPath(file.path);
      if (!segments) continue;
      const content = String(file.content ?? '');
      if (file.encoding === 'base64' && !isBase64(content)) throw new UserError('invalidBase64', 400, {}, { path: shortPath(file.path) });
      const data = Buffer.from(content, file.encoding === 'base64' ? 'base64' : 'utf8');
      await writeFile(raw, segments, Readable.from([data]), budget);
      if (!uploaded.some((s) => s.join('/') === segments.join('/'))) uploaded.push(segments);
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  // Files sent to an upload keep their folders as they are; a lone .zip is
  // extracted (and a single top folder in it unwrapped).
  const lone = uploaded.length === 1 && /\.zip$/i.test(uploaded[0].at(-1));
  return { work, raw, uploaded, keep, budget, cleanup, fields: { name, exact: !(upload && lone) } };
}

/**
 * Turns a parsed upload into the folder that will be published. Kept files
 * are copied from `baseDir` (an existing site the caller may edit).
 */
async function assemble(upload, { baseDir = null } = {}) {
  const { raw, work, uploaded, keep, fields } = upload;
  if (keep.length && baseDir) {
    for (const entry of upload.budget?.unlimited ? keep : keep.slice(0, config.MAX_FILES)) {
      const to = cleanPath(entry?.path);
      const from = cleanPath(entry?.from);
      if (!to || !from) continue;
      const source = path.join(baseDir, ...from);
      const target = path.join(raw, ...to);
      if (!source.startsWith(baseDir + path.sep) || !target.startsWith(raw + path.sep) || fs.existsSync(target)) continue;
      const st = await fsp.stat(source).catch(() => null);
      if (!st?.isFile()) continue;
      upload.budget.addFile();
      upload.budget.addBytes(st.size);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      // A hard link: published files are never changed in place (a new
      // version is a new folder), so the kept file costs no copy and no space.
      await fsp.link(source, target).catch(() => fsp.copyFile(source, target));
    }
  }
  const total = uploaded.length + keep.length;
  if (!total) throw new UserError('noFiles');

  let content = raw;
  let fallbackName = uploaded[0] && uploaded[0].length > 1 ? uploaded[0][0] : '';
  if (fields.unzip !== false && uploaded.length === 1 && !keep.length && /\.zip$/i.test(uploaded[0].at(-1))) {
    fallbackName = uploaded[0].at(-1);
    content = path.join(work, 'zip');
    await fsp.mkdir(content);
    const unlimited = Boolean(upload.budget?.unlimited);
    await extractZip(path.join(raw, ...uploaded[0]), content, new Budget(unlimited ? Infinity : Math.max(upload.budget.maxBytes, config.MAX_UPLOAD_MB * MB), { unlimited }));
  }
  let dir = content;
  let wrapper = null;
  if (!fields.exact) ({ dir, wrapper } = await unwrapSingleFolder(content));
  if ((await fsp.readdir(dir)).length === 0) throw new UserError('emptyUpload');
  const requested = slugify(fields.name || fallbackName || wrapper) || randomCode(6);
  return { dir, requested };
}

/* ---------- publishing ---------- */

async function moveInto(sourceDir, target) {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.rename(sourceDir, target);
}

/* ---------- storage limits ---------- */

const MB = 1024 * 1024;

// Bytes used by everything stored: published sites and deleted ones that
// are kept until purged.
// What TOTAL_MAX_GB counts: everything but the admin account's sites, which have no limit.
// What the admin account's sites take (outside TOTAL_MAX_GB).
const adminStorage = () =>
  one('SELECT COALESCE(SUM(bytes), 0) AS n FROM sites WHERE user_id IN (SELECT id FROM users WHERE is_admin = 1)')?.n || 0;
const storageUsed = () =>
  one('SELECT COALESCE(SUM(bytes), 0) AS n FROM sites WHERE user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE is_admin = 1)')?.n || 0;
const accountUsed = (userId) => one('SELECT COALESCE(SUM(bytes), 0) AS n FROM sites WHERE user_id = ? AND deleted_at IS NULL', userId)?.n || 0;

// Who is signed in, for the API (GET /api/whoami) and MCP (get_account):
// the account, how it signed in (and with which key) and its storage.
function whoami(user, req) {
  return {
    email: user.email,
    firstName: user.first_name,
    lastName: user.last_name,
    createdAt: user.created_at,
    blocked: Boolean(user.blocked_at),
    signedInWith: req._via === 'token' ? 'apiKey' : 'session',
    apiKey: req._via === 'token' ? req._key : null,
    siteCount: countSites(user.id),
    usage: usage(user.id),
  };
}

function usage(userId) {
  const user = userId && accounts.userById(userId);
  return {
    used: userId ? accountUsed(userId) : 0,
    limit: user && !user.is_admin ? config.ACCOUNT_MAX_MB * MB : null,
    siteLimit: user?.is_admin ? null : config.SITE_MAX_MB * MB,
  };
}

/**
 * Refuses content that would break a limit: SITE_MAX_MB per site and
 * ACCOUNT_MAX_MB per account and TOTAL_MAX_GB for the whole service (the
 * admin account has none of them; only the free disk space). `replacing` is the site whose current
 * files go away.
 */
async function assertQuota(dir, { ownerId = null, replacing = null } = {}) {
  const { bytes } = await stats(dir);
  const owner = ownerId && accounts.userById(ownerId);
  if (!owner?.is_admin && bytes > config.SITE_MAX_MB * MB) {
    throw new UserError('siteTooLarge', 413, {}, { size: (bytes / MB).toFixed(1), limit: config.SITE_MAX_MB });
  }
  const freed = replacing ? replacing.bytes : 0;
  if (!owner?.is_admin && storageUsed() - freed + bytes > config.TOTAL_MAX_GB * 1024 * MB) throw new UserError('storageFull', 507);
  if (owner && !owner.is_admin) {
    const used = accountUsed(owner.id) - (replacing && replacing.user_id === owner.id && !replacing.deleted_at ? freed : 0);
    if (used + bytes > config.ACCOUNT_MAX_MB * MB) {
      throw new UserError('accountFull', 413, {}, { used: (used / MB).toFixed(1), limit: config.ACCOUNT_MAX_MB });
    }
  }
  return bytes;
}

/**
 * Reads the site's pages and stores whether it looks like link spam (see
 * spam.js). A site the admin marked as fine is not flagged again. A failed
 * check never fails a publish.
 */
async function checkSpam(site) {
  try {
    // The admin's own sites and sites the admin cleared are never flagged.
    const owner = site.user_id ? accounts.userById(site.user_id) : null;
    const reason = site.spam_ok || owner?.is_admin
      ? null
      : await spam.scan(siteDir(site.name), { siteName: site.name, ownerEmail: owner?.email, ownerName: owner && `${owner.first_name} ${owner.last_name}` });
    const was = site.spam;
    run('UPDATE sites SET spam = ?, spam_checked_at = ?, spam_rules = ? WHERE id = ?', reason ? JSON.stringify(reason) : null, now(), spam.RULES_VERSION, site.id);
    if (reason && was) return; // still flagged: no new history entry
    if (reason) accounts.audit('site.spam_flagged', { userId: site.user_id, siteId: site.id, siteName: site.name, detail: { reason: spam.describe(reason) } });
  } catch (err) {
    console.error('spam check failed:', site.name, err.message);
    run('UPDATE sites SET spam_checked_at = ?, spam_rules = ? WHERE id = ?', now(), spam.RULES_VERSION, site.id); // not again and again
  }
}

// Whether the admin hid a live site from search engines (served with noindex).
const isHidden = (name) => Boolean(one('SELECT hidden_at FROM sites WHERE name = ? AND deleted_at IS NULL', name)?.hidden_at);

// Sites that may be spam: Claude says so or is unsure, or (without Claude's
// verdict) the rules in spam.js flagged them, and the admin has not decided
// yet. Also sites the admin hid. Used with the table alias "s".
const SUSPECT = `(s.hidden_at IS NOT NULL OR (s.spam_ok = 0 AND (s.ai_verdict IN ('spam', 'unsure') OR (s.ai_verdict IS NULL AND s.spam IS NOT NULL))))`;
// Waiting for the admin's decision: suspicious and not hidden yet, or hidden
// by the automatic check and not confirmed yet.
const TO_REVIEW = `(s.deleted_at IS NULL AND s.spam_ok = 0 AND (s.hidden_auto = 1 OR (s.hidden_at IS NULL AND (s.ai_verdict IN ('spam', 'unsure') OR (s.ai_verdict IS NULL AND s.spam IS NOT NULL)))))`;
// The same for one row.
const inReview = (row) =>
  Boolean(row && !row.deleted_at && !row.spam_ok && (row.hidden_auto || (!row.hidden_at && (['spam', 'unsure'].includes(row.ai_verdict) || (!row.ai_verdict && row.spam)))));

const countReview = () => one(`SELECT COUNT(*) AS n FROM sites s WHERE ${TO_REVIEW}`).n;

// The admin says a site is fine: off the review list, shown to search
// engines and never flagged again.
function clearSpam(site, { ip }) {
  run('UPDATE sites SET spam = NULL, spam_ok = 1, hidden_at = NULL, hidden_auto = 0 WHERE id = ?', site.id);
  accounts.audit('site.spam_cleared', { userId: site.user_id, siteId: site.id, siteName: site.name, ip });
}

// The admin hides a site from search engines (it stays online), or shows it
// again. Hiding a site the automatic check hid confirms it.
function setHidden(site, hidden, { ip, auto = false }) {
  if (hidden && site.hidden_at && site.hidden_auto && !auto) {
    run('UPDATE sites SET hidden_auto = 0 WHERE id = ?', site.id);
    accounts.audit('site.hidden_confirmed', { userId: site.user_id, siteId: site.id, siteName: site.name, ip });
    return;
  }
  run('UPDATE sites SET hidden_at = ?, hidden_auto = ? WHERE id = ?', hidden ? now() : null, hidden && auto ? 1 : 0, site.id);
  accounts.audit(hidden ? 'site.hidden' : 'site.unhidden', { userId: site.user_id, siteId: site.id, siteName: site.name, ip, detail: auto ? { auto: true } : undefined });
}

// The statement of reasons for a site Claude calls spam, { cs, en }: only
// the name of the category, never Claude's own words. Null when there is none.
const preparedReason = (row) => (row.ai_verdict === 'spam' ? review.ownerReason(row.ai_category) : null);
// What would happen automatically: 'hide' for spam with a prepared reason,
// 'review' for the rest that is suspicious. Before AUTO_HIDE_FROM, the admin
// sees this as Claude's suggestion and acts on it by hand.
const prediction = (row) => (preparedReason(row) ? 'hide' : row.ai_verdict === 'unsure' ? 'review' : null);

// Whether sites Claude calls spam are hidden from search engines on their own.
const autoHideOn = () => /^\d{4}-\d{2}-\d{2}$/.test(config.AUTO_HIDE_FROM) && terms.today() >= config.AUTO_HIDE_FROM;

// After Claude's verdict: spam is hidden from search engines right away, with
// a statement of reasons for the owner; a site hidden this way that Claude
// later finds fine (the owner fixed it) is shown again.
function applyVerdict(before, after) {
  if (after.spam_ok || after.deleted_at) return;
  const reason = preparedReason(after);
  if (reason && !after.hidden_at && autoHideOn()) {
    setHidden(after, true, { auto: true });
    const owner = after.user_id ? accounts.userById(after.user_id) : null;
    if (owner && !owner.deleted_at) {
      mail
        .send({ to: owner.email, userId: owner.id, kind: 'measure', ...mail.measureParams({ measure: 'siteHidden', params: { name: after.name }, automated: 'auto', reason }) })
        .catch((err) => console.error('measure e-mail failed:', err.message));
      accounts.audit('email.sent', { userId: owner.id, detail: { to: owner.email, kind: 'measure' } });
    }
  } else if (after.ai_verdict === 'legit' && after.hidden_auto) {
    setHidden(after, false, {});
  }
}

/* Claude's review (review.js): new sites right away, changed sites a while
   after the last change, failed reviews again later. Sites wait in the
   database (ai_due), so a restart loses nothing. */
const reviewing = new Set();
const REVIEW_TRIES = 5;

function queueReview(site, minutes = 0) {
  if (!review.enabled()) return;
  run('UPDATE sites SET ai_due = ? WHERE id = ?', new Date(Date.now() + minutes * 60_000).toISOString(), site.id);
}

// Reviews one site now and stores Claude's verdict. Returns the updated site.
// With `notify`, the admin hears when the site has just come up for review.
async function reviewSite(site, { notify = false } = {}) {
  if (!review.enabled() || reviewing.has(site.id)) return siteById(site.id);
  reviewing.add(site.id);
  try {
    const owner = site.user_id ? accounts.userById(site.user_id) : null;
    const fresh = siteById(site.id);
    if (!fresh || fresh.deleted_at || owner?.is_admin) {
      run('UPDATE sites SET ai_due = NULL WHERE id = ?', site.id);
      return fresh;
    }
    try {
      const result = await review.review(siteDir(fresh.name), {
        url: siteUrl(fresh.name),
        owner: owner ? `${owner.first_name} ${owner.last_name} <${owner.email}>${spam.checkName(owner.first_name, owner.last_name) ? ' (the name looks made up)' : ''}` : '',
        via: fresh.published_via,
        rules: fresh.spam ? spam.describe(JSON.parse(fresh.spam), 'en') : '',
      });
      run(
        'UPDATE sites SET ai_verdict = ?, ai_category = ?, ai_reason = ?, ai_promoted = ?, ai_checked_at = ?, ai_tries = 0, ai_due = NULL, ai_quiet = 0, ai_error = NULL WHERE id = ?',
        result.verdict, result.category || null, result.reason, result.promoted || null, now(), site.id,
      );
      if (result.verdict !== 'legit' && fresh.ai_verdict !== result.verdict) {
        accounts.audit('site.ai_flagged', { userId: fresh.user_id, siteId: fresh.id, siteName: fresh.name, detail: { verdict: result.verdict, category: result.category, reason: result.reason } });
      }
      applyVerdict(fresh, siteById(site.id));
      // Sites checked all at once (reviewAll) do not send an e-mail each.
      if (notify && !fresh.ai_quiet && !inReview(fresh) && inReview(siteById(site.id))) notifyAdmin(siteById(site.id), { changed: true });
    } catch (err) {
      const tries = (fresh.ai_tries || 0) + 1;
      console.error('review failed:', fresh.name, err.message);
      run(
        'UPDATE sites SET ai_tries = ?, ai_due = ?, ai_error = ? WHERE id = ?',
        tries, tries < REVIEW_TRIES ? new Date(Date.now() + 5 * 2 ** tries * 60_000).toISOString() : null, String(err.message).slice(0, 300), site.id,
      );
    }
    return siteById(site.id);
  } finally {
    reviewing.delete(site.id);
  }
}

// The admin asks Claude to check every live site it has not checked yet
// (the admin's own aside). They wait in the queue like any other and are
// reviewed one at a time, without an e-mail each. Returns how many.
function reviewAll() {
  if (!review.enabled()) return 0;
  const { changes } = run(
    `UPDATE sites SET ai_due = ?, ai_quiet = 1, ai_tries = 0
     WHERE deleted_at IS NULL AND ai_verdict IS NULL AND ai_due IS NULL
       AND (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE is_admin = 1))`,
    now(),
  );
  reviewDue();
  return Number(changes);
}

// How far Claude got: live sites checked, not checked yet, and waiting in the queue.
function claudeStatus() {
  const live = `deleted_at IS NULL AND (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE is_admin = 1))`;
  const t = now();
  const row = one(
    `SELECT SUM(ai_verdict IS NOT NULL) AS checked, SUM(ai_verdict IS NULL AND ai_due IS NULL) AS unchecked,
            SUM(ai_due IS NOT NULL) AS queued, SUM(ai_due IS NOT NULL AND ai_due <= ?) AS due
     FROM sites WHERE ${live}`,
    t,
  );
  // Sites waiting for later: changed a moment ago (checked a while after the
  // last change) or a check that failed and is tried again.
  const waiting = all(`SELECT name, ai_due AS due, ai_tries AS tries, ai_error AS error FROM sites WHERE ${live} AND ai_due > ? ORDER BY ai_due LIMIT 5`, t);
  return { enabled: review.enabled(), checked: row.checked || 0, unchecked: row.unchecked || 0, queued: row.queued || 0, due: row.due || 0, waiting };
}

/** Checks the sites waiting for later right away (the admin's button). */
function reviewNow() {
  if (!review.enabled()) return 0;
  const { changes } = run(`UPDATE sites SET ai_due = ? WHERE ai_due > ? AND deleted_at IS NULL`, now(), now());
  reviewDue();
  return Number(changes);
}

// Reviews the sites that are due, one at a time.
let reviewLoop = null;
function reviewDue() {
  if (!review.enabled() || reviewLoop) return reviewLoop;
  reviewLoop = (async () => {
    for (;;) {
      const site = one("SELECT * FROM sites WHERE ai_due IS NOT NULL AND ai_due <= ? AND deleted_at IS NULL ORDER BY ai_due LIMIT 1", now());
      if (!site) return;
      if (reviewing.has(site.id)) return; // being reviewed right now; next round
      await reviewSite(site, { notify: true });
    }
  })()
    .catch((err) => console.error('review failed:', err))
    .finally(() => (reviewLoop = null));
  return reviewLoop;
}

// Sites not checked by the current rules are checked once, one at a time, in the background.
async function checkUnscanned() {
  for (let last = 0; ;) {
    const batch = all(
      `SELECT * FROM sites WHERE id > ? AND deleted_at IS NULL AND purged_at IS NULL
       AND (spam_rules IS NULL OR spam_rules < ?) ORDER BY id LIMIT 50`,
      last, spam.RULES_VERSION,
    );
    if (!batch.length) return;
    for (const site of batch) await checkSpam(site);
    last = batch.at(-1).id;
  }
}

// How a site was published, from the text stored at publish time.
const VIA_KEYS = { web: 'web', 'web (potvrzení e-mailem)': 'email', 'API klíč': 'apiKey', MCP: 'mcp', 'web (heslo k webu)': 'password' };

/**
 * Link spam over the last `days` days, by the day a site was published:
 * totals, sites per day (all and flagged), and what the flagged sites have
 * in common: how they were published, accounts and the sites they link to.
 * Flagged sites deleted since count too.
 */
function spamStats(days = 30) {
  const since = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
  const range = "s.created_at >= ? AND s.purged_at IS NULL";
  const isSuspect = `(${SUSPECT})`;
  const daily = new Map(all(
    `SELECT substr(s.created_at, 1, 10) AS day, COUNT(*) AS sites, SUM(${isSuspect}) AS spam
     FROM sites s WHERE ${range} GROUP BY day`, since,
  ).map((r) => [r.day, r]));
  const buckets = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    buckets.push({ t: `${day}T00`, views: daily.get(day)?.sites ?? 0, spam: daily.get(day)?.spam ?? 0 });
  }
  const totals = one(
    `SELECT COUNT(*) AS sites, SUM(${isSuspect}) AS spam FROM sites s WHERE ${range}`, since,
  );
  const flagged = all(
    `SELECT s.spam, s.ai_promoted, s.user_id FROM sites s WHERE ${range} AND ${isSuspect}`, since,
  );
  const tally = (key) => {
    const counts = new Map();
    for (const row of flagged) for (const value of new Set([].concat(key(row) ?? []))) counts.set(value, (counts.get(value) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]);
  };
  // Channels: every site in the range, flagged or not.
  const channels = all(
    `SELECT s.published_via AS via, COUNT(*) AS sites, SUM(${isSuspect}) AS spam FROM sites s WHERE ${range} GROUP BY via ORDER BY spam DESC, sites DESC`, since,
  ).map((r) => ({ via: r.via == null ? 'unknown' : VIA_KEYS[r.via] || r.via, sites: r.sites, spam: r.spam }));
  const accounts = all(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.created_at, u.created_ip, u.blocked_at, u.deleted_at,
       COUNT(*) AS spam, (SELECT COUNT(*) FROM sites x WHERE x.user_id = u.id AND x.purged_at IS NULL) AS sites
     FROM sites s JOIN users u ON u.id = s.user_id WHERE ${range} AND ${isSuspect}
     GROUP BY u.id ORDER BY spam DESC, u.id DESC LIMIT 10`, since,
  ).map((u) => ({
    id: u.id, email: u.email, name: `${u.first_name} ${u.last_name}`.trim(), createdAt: u.created_at, createdIp: u.created_ip,
    blocked: Boolean(u.blocked_at), deleted: Boolean(u.deleted_at), spam: u.spam, sites: u.sites,
  }));
  const top = (pairs, n = 10) => pairs.slice(0, n).map(([value, count]) => ({ value, count }));
  return {
    days,
    now: countReview(),
    claude: claudeStatus(),
    totals: { sites: totals.sites, spam: totals.spam ?? 0 },
    buckets,
    channels,
    accounts,
    accountCount: new Set(flagged.filter((r) => r.user_id).map((r) => r.user_id)).size,
    targets: top(tally((r) => [r.ai_promoted, ...(r.spam ? JSON.parse(r.spam).targets || [] : [])].filter(Boolean))),
  };
}

// What the rules and Claude say about a site, for the admin's e-mail.
function reviewNote(site, lang) {
  const cs = lang !== 'en';
  const lines = [];
  if (site.spam) lines.push(`${cs ? 'Pravidla: možný spam' : 'Rules: possible spam'} (${spam.describe(JSON.parse(site.spam), lang)})`);
  if (site.ai_verdict) {
    const verdict = { spam: cs ? 'spam' : 'spam', unsure: cs ? 'nejistý' : 'unsure', legit: cs ? 'v pořádku' : 'fine' }[site.ai_verdict];
    const category = review.CATEGORIES[site.ai_category]?.label;
    lines.push(`Claude: ${verdict}${category ? ` (${category})` : ''}. ${site.ai_reason || ''}`.trim());
  }
  // Before automatic hiding starts: what Claude suggests, for the admin to do by hand.
  if (!site.hidden_at && !site.spam_ok && prediction(site) === 'hide' && !autoHideOn()) {
    const [y, m, d] = config.AUTO_HIDE_FROM.split('-').map(Number);
    const from = cs ? (y ? `od ${d}. ${m}. ${y} se to stane automaticky` : 'automaticky se to nestane') : y ? `automatic from ${config.AUTO_HIDE_FROM}` : 'not done automatically';
    lines.push(cs
      ? `Návrh: skrýt před vyhledávači (${from}). Vlastník by dostal odůvodnění: ${preparedReason(site).cs}`
      : `Suggestion: hide from search engines (${from}). The owner would get the reasons: ${preparedReason(site).en}`);
  }
  if (site.hidden_auto) lines.push(cs ? 'Web jsme automaticky skryli před vyhledávači a vlastníkovi poslali odůvodnění.' : 'The site was hidden from search engines automatically and its owner got the reasons.');
  if (inReview(site)) lines.push(cs ? 'Čeká na kontrolu v administraci.' : 'Waiting for review in the admin panel.');
  return lines.length ? `\n${lines.join('\n')}` : '';
}

// Tells the admin by e-mail about a site waiting for review, new or
// changed, or (with ADMIN_NOTIFY=all) about every new site. Never about the
// admin's own. Sent in the background: a failed e-mail never fails the publish.
function notifyAdmin(site, { via = site.published_via, changed = false } = {}) {
  const queued = inReview(site);
  if (config.ADMIN_NOTIFY === 'off' || (!queued && (config.ADMIN_NOTIFY !== 'all' || changed))) return;
  const owner = site.user_id ? accounts.userById(site.user_id) : null;
  if (owner?.is_admin) return;
  const mb = site.bytes / (1024 * 1024);
  mail
    .send({
      to: config.ADMIN_EMAIL,
      kind: queued ? 'adminReview' : 'adminNewSite',
      params: {
        event: changed ? 'změněný' : 'nový',
        eventEn: changed ? 'changed' : 'new',
        name: site.name,
        url: siteUrl(site.name),
        link: queued ? `${config.PUBLIC_URL}/admin/review` : siteUrl(site.name),
        owner: owner ? `${owner.first_name} ${owner.last_name} <${owner.email}>`.trim() : 'bez účtu (web s heslem)',
        files: site.files,
        size: mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(site.bytes / 1024))} kB`,
        via: via || '–',
        spamCs: reviewNote(site, 'cs'),
        spamEn: reviewNote(site, 'en'),
        admin: `${config.PUBLIC_URL}/admin`,
      },
    })
    .catch((err) => console.error('admin notification failed:', err.message));
}

async function createSite({ requested, dir, userId = null, withPassword = false, ip, via = '' }) {
  const invalid = validateName(requested);
  if (invalid) throw new UserError(invalid, 400, {}, { name: requested });
  await assertQuota(dir, { ownerId: userId });
  const name = freeName(requested);
  busy.add(name);
  try {
    await moveInto(dir, siteDir(name));
    const { files, bytes } = await stats(siteDir(name));
    let password = null;
    let salt = null;
    let hash = null;
    if (withPassword) {
      password = generatePassword();
      salt = crypto.randomBytes(16).toString('hex');
      hash = hashPassword(password, salt);
    }
    const t = now();
    const info = run(
      'INSERT INTO sites (name, user_id, password_hash, salt, files, bytes, created_at, updated_at, published_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      name, userId, hash, salt, files, bytes, t, t, via || null,
    );
    const site = siteById(Number(info.lastInsertRowid));
    accounts.audit('site.published', { userId, siteId: site.id, siteName: name, ip, detail: { files, bytes, email: accounts.userById(userId)?.email, via: VIA_KEYS[via] } });
    await checkSpam(site);
    const result = { ...publicSite(site), replaced: false, hasIndex: fs.existsSync(path.join(siteDir(name), 'index.html')) };
    if (password) result.password = password;
    if (name !== requested) result.requestedName = requested;
    // With Claude, the admin's e-mail waits for its verdict (in the background).
    if (review.enabled() && !accounts.userById(userId)?.is_admin) {
      queueReview(site, 0);
      reviewSite(site).finally(() => notifyAdmin(siteById(site.id), { via }));
    } else {
      notifyAdmin(siteById(site.id), { via });
    }
    return result;
  } finally {
    busy.delete(name);
  }
}

// Swap the new folder into place: visitors see the old or the new version, never half of it.
async function replaceSite(site, dir, { userId = null, ip, by = 'owner', via = '' }) {
  if (busy.has(site.name)) throw new UserError('busy', 409);
  await assertQuota(dir, { ownerId: site.user_id, replacing: site });
  busy.add(site.name);
  try {
    const target = siteDir(site.name);
    const old = path.join(config.TMP_DIR, `old-${crypto.randomUUID()}`);
    await fsp.rename(target, old).catch(() => {});
    await moveInto(dir, target);
    fsp.rm(old, { recursive: true, force: true }).catch(() => {});
    const { files, bytes } = await stats(target);
    run('UPDATE sites SET files = ?, bytes = ?, updated_at = ? WHERE id = ?', files, bytes, now(), site.id);
    accounts.audit(by === 'admin' ? 'site.updated_by_admin' : 'site.updated', {
      userId: site.user_id ?? userId, siteId: site.id, siteName: site.name, ip,
      detail: { files, bytes, email: accounts.userById(userId)?.email, via: VIA_KEYS[via] },
    });
    await checkSpam(site);
    // Reviewed again a while after the last change (not after every save).
    if (!site.spam_ok) queueReview(site, config.REVIEW_UPDATE_DELAY_MIN);
    // Without Claude, the rules alone put it up for review.
    if (!review.enabled() && !inReview(site) && inReview(siteById(site.id))) notifyAdmin(siteById(site.id), { changed: true });
    return { ...publicSite(siteById(site.id)), replaced: true, hasIndex: fs.existsSync(path.join(target, 'index.html')) };
  } finally {
    busy.delete(site.name);
  }
}

// Keeps an upload until its owner confirms their e-mail address.
async function savePending(dir, { ownerId = null } = {}) {
  await assertQuota(dir, { ownerId });
  const id = crypto.randomUUID();
  await moveInto(dir, path.join(config.PENDING_DIR, id));
  return id;
}

function pendingDir(id) {
  const dir = path.join(config.PENDING_DIR, path.basename(String(id || '')));
  return fs.existsSync(dir) ? dir : null;
}

/* ---------- previews ---------- */

const previewUrl = (code) =>
  config.SITE_DOMAIN ? `${config.SCHEME}://${PREVIEW_PREFIX}${code}.${config.SITE_DOMAIN}/` : `${config.PUBLIC_URL}/${PREVIEW_PREFIX}${code}/`;

async function savePreview(dir, { userId = null, ip, siteName = null, replace = '' }) {
  await assertQuota(dir, { ownerId: userId });
  // One preview at a time: a new one deletes the account's previous previews.
  // Without an account, the page names the preview it replaces (IP addresses
  // can be shared by many people, so they are only a check).
  const previous = userId
    ? all('SELECT code FROM previews WHERE user_id = ?', userId)
    : all('SELECT code FROM previews WHERE code = ? AND user_id IS NULL AND ip = ?', String(replace).replace(PREVIEW_PREFIX, ''), ip);
  for (const { code } of previous) {
    run('DELETE FROM previews WHERE code = ?', code);
    await fsp.rm(path.join(config.PREVIEWS_DIR, code), { recursive: true, force: true });
  }
  const code = randomCode(6);
  await moveInto(dir, path.join(config.PREVIEWS_DIR, code));
  const expiresAt = inMinutes(config.PREVIEW_MINUTES);
  run('INSERT INTO previews (code, user_id, ip, created_at, expires_at) VALUES (?, ?, ?, ?, ?)', code, userId, ip, now(), expiresAt);
  accounts.audit('preview.created', { userId, siteName, ip, detail: { preview: `${PREVIEW_PREFIX}${code}` } });
  return { code, url: previewUrl(code), expiresAt, minutes: config.PREVIEW_MINUTES };
}

// A deleted site, shown to the admin as a temporary preview. The files stay
// in the trash; the preview gets a copy.
async function previewDeleted(site, { userId, ip }) {
  if (!site.deleted_at || !site.trash_dir || !fs.existsSync(site.trash_dir)) throw new UserError('siteNotFound', 404);
  const copy = path.join(config.TMP_DIR, `trash-preview-${crypto.randomUUID()}`);
  await fsp.cp(site.trash_dir, copy, { recursive: true });
  try {
    return await savePreview(copy, { userId, ip, siteName: site.name });
  } finally {
    await fsp.rm(copy, { recursive: true, force: true });
  }
}

// Folder of a live preview ("preview-abc123"), or null when unknown or expired.
function previewRoot(name) {
  if (!String(name).startsWith(PREVIEW_PREFIX)) return null;
  const code = name.slice(PREVIEW_PREFIX.length);
  if (!/^[a-z0-9]{6}$/.test(code)) return null;
  const row = one('SELECT * FROM previews WHERE code = ? AND expires_at > ?', code, now());
  return row ? path.join(config.PREVIEWS_DIR, code) : null;
}

/* ---------- managing sites ---------- */

// Where a site's files are: its live folder, or the trash once deleted.
const siteRoot = (site) => (site.deleted_at ? site.trash_dir : siteDir(site.name));

async function listFiles(site) {
  const root = siteRoot(site);
  if (!root) return [];
  const out = [];
  for (const entry of await fsp.readdir(root, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    out.push({ path: path.relative(root, full).split(path.sep).join('/'), size: (await fsp.stat(full)).size });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// Takes the site offline and keeps its files for RETENTION_DAYS.
async function softDelete(site, { by = 'owner', ip }) {
  const trash = path.join(config.TRASH_DIR, `${site.id}-${site.name}`);
  await fsp.rm(trash, { recursive: true, force: true });
  if (fs.existsSync(siteDir(site.name))) await moveInto(siteDir(site.name), trash);
  run(
    'UPDATE sites SET deleted_at = ?, deleted_by = ?, trash_dir = ?, purge_after = ? WHERE id = ?',
    now(), by, trash, inDays(config.RETENTION_DAYS), site.id,
  );
  accounts.audit(by === 'admin' ? 'site.deleted_by_admin' : 'site.deleted', { userId: site.user_id, siteId: site.id, siteName: site.name, ip });
}

// Erases a site for good: its files, its record and its audit entries.
async function purgeSite(site) {
  if (!site.deleted_at) await fsp.rm(siteDir(site.name), { recursive: true, force: true });
  if (site.trash_dir) await fsp.rm(site.trash_dir, { recursive: true, force: true });
  run('DELETE FROM audit_log WHERE site_id = ?', site.id);
  run('DELETE FROM site_data WHERE site_id = ?', site.id);
  run('DELETE FROM sites WHERE id = ?', site.id);
}

async function rename(site, to, { ip, by = 'owner' }) {
  to = slugify(to);
  const invalid = validateName(to);
  if (invalid) throw new UserError(invalid, 400, {}, { name: to });
  if (site.name === to) return publicSite(site);
  if (exists(to)) throw new UserError('siteExists', 409, {}, { name: to });
  await fsp.rename(siteDir(site.name), siteDir(to));
  run('UPDATE sites SET name = ?, updated_at = ? WHERE id = ?', to, now(), site.id);
  accounts.audit(by === 'admin' ? 'site.renamed_by_admin' : 'site.renamed', { userId: site.user_id, siteId: site.id, siteName: to, ip, detail: { from: site.name } });
  return publicSite(siteById(site.id));
}


const adminSite = (row) => ({
  ...publicSite(row),
  status: row.deleted_at ? 'deleted' : 'active',
  deletedAt: row.deleted_at,
  deletedBy: row.deleted_by,
  purgeAfter: row.purge_after,
  // How the site was created: web, email, apiKey, mcp, password (or unknown for old sites).
  via: VIA_KEYS[row.published_via] || 'unknown',
  owner: row.user_id ? { id: row.user_id, email: row.owner_email, firstName: row.owner_first, lastName: row.owner_last, nameFlag: spam.checkName(row.owner_first, row.owner_last), isAdmin: Boolean(row.owner_admin) } : null,
  // A password on the admin's own site, and the link with it.
  locked: Boolean(row.lock_hash),
  lockUrl: row.lock_hash && row.lock_password ? `${siteUrl(row.name)}?fp_password=${encodeURIComponent(row.lock_password)}` : null,
  takenDown: Boolean(row.deleted_at && takedownFor(row.name)?.site_id === row.id),
  spam: row.spam ? JSON.parse(row.spam) : null,
  spamOk: Boolean(row.spam_ok),
  hidden: Boolean(row.hidden_at),
  hiddenAuto: Boolean(row.hidden_auto),
  ai: row.ai_verdict
    ? { verdict: row.ai_verdict, category: row.ai_category, suggest: prediction(row), ownerReason: preparedReason(row), categoryLabel: review.CATEGORIES[row.ai_category]?.label || null, reason: row.ai_reason, promoted: row.ai_promoted, checkedAt: row.ai_checked_at }
    : null,
  toReview: inReview(row),
});

/**
 * One page of sites, newest change first, for lists that load more as you
 * scroll. `ownerId` limits it to one account; `q` searches the name (and,
 * for the admin, the owner's e-mail and name); `deleted` is 'active'
 * (default), 'deleted' or 'all'. Returns { items, next, total }.
 */
function listPage({ ownerId = null, q = '', deleted = 'active', cursor = null, limit = 50, admin = false, only = '' } = {}) {
  const where = ['s.purged_at IS NULL'];
  const args = [];
  if (ownerId) {
    where.push('s.user_id = ?');
    args.push(ownerId);
  }
  if (deleted === 'active') where.push('s.deleted_at IS NULL');
  else if (deleted === 'deleted') where.push('s.deleted_at IS NOT NULL');
  if (only === 'review') where.push(TO_REVIEW);
  else if (only === 'hidden') where.push('s.hidden_at IS NOT NULL');
  const term = String(q || '').trim().toLowerCase();
  if (term) {
    const like = likeContains(term);
    if (admin) {
      where.push("(s.name LIKE ? ESCAPE '\\' OR lower(u.email) LIKE ? ESCAPE '\\' OR lower(u.first_name || ' ' || u.last_name) LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    } else {
      where.push("s.name LIKE ? ESCAPE '\\'");
      args.push(like);
    }
  }
  const filter = where.join(' AND ');
  const total = one(`SELECT COUNT(*) AS n FROM sites s LEFT JOIN users u ON u.id = s.user_id WHERE ${filter}`, ...args).n;
  const after = decodeCursor(cursor);
  const size = pageSize(limit);
  const rows = all(
    `SELECT s.*, u.email AS owner_email, u.first_name AS owner_first, u.last_name AS owner_last, u.is_admin AS owner_admin
     FROM sites s LEFT JOIN users u ON u.id = s.user_id
     WHERE ${filter} ${after ? 'AND (s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))' : ''}
     ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
    ...args, ...(after ? [after[0], after[0], after[1]] : []), size + 1,
  );
  const more = rows.length > size;
  const page = rows.slice(0, size);
  const last = page.at(-1);
  return {
    items: page.map(admin ? adminSite : publicSite),
    next: more && last ? encodeCursor([last.updated_at, last.id]) : null,
    total,
  };
}

/** How many active sites there are (all, or of one account). */
const countSites = (ownerId = null) =>
  ownerId
    ? one('SELECT COUNT(*) AS n FROM sites WHERE user_id = ? AND deleted_at IS NULL', ownerId).n
    : one('SELECT COUNT(*) AS n FROM sites WHERE deleted_at IS NULL').n;

/* ---------- start-up ---------- */

// Sites from before accounts existed (folders + meta/*.json with passwords)
// become sites of the ADMIN_EMAIL account; their passwords are dropped.
async function migrateLegacy() {
  const dirs = (await fsp.readdir(config.SITES_DIR, { withFileTypes: true })).filter(
    (e) => e.isDirectory() && NAME_RE.test(e.name) && !e.name.startsWith(PREVIEW_PREFIX),
  );
  const missing = dirs.filter((e) => !exists(e.name));
  if (!missing.length) return;
  const admin = accounts.ensureAdmin();
  for (const entry of missing) {
    let meta = {};
    try {
      meta = JSON.parse(await fsp.readFile(path.join(config.META_DIR, `${entry.name}.json`), 'utf8'));
    } catch {
      /* no metadata */
    }
    const { files, bytes } = await stats(siteDir(entry.name));
    const t = now();
    const info = run(
      'INSERT INTO sites (name, user_id, files, bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      entry.name, admin.id, files, bytes, meta.createdAt || t, meta.updatedAt || t,
    );
    accounts.audit('site.migrated', { userId: admin.id, siteId: Number(info.lastInsertRowid), siteName: entry.name });
  }
  await fsp.rm(config.META_DIR, { recursive: true, force: true });
  console.log(`migrated ${missing.length} existing site(s) to ${config.ADMIN_EMAIL}`);
}

/* Sites created before the way of publishing was stored (published_via),
   and their history entries: worked out from what is known, only where it is
   certain. A site without an account came with a password; one whose
   publishing waited for an e-mail confirmation came that way; an account
   that had no API key and no connected app yet can only have used the
   website. The rest stays unknown. */
function backfillVia() {
  const toolsBefore = (userId, at) =>
    one(
      `SELECT (SELECT COUNT(*) FROM api_tokens WHERE user_id = ? AND created_at <= ?)
            + (SELECT COUNT(*) FROM audit_log WHERE user_id = ? AND action = 'oauth.approved' AND at <= ?) AS n`,
      userId, at, userId, at,
    ).n > 0;
  const sites = all('SELECT s.id, s.name, s.user_id, s.password_hash, s.created_at, u.email FROM sites s LEFT JOIN users u ON u.id = s.user_id WHERE s.published_via IS NULL');
  for (const site of sites) {
    let via = null;
    const since = new Date(Date.parse(site.created_at) - 2 * 24 * 3600_000).toISOString();
    if (!site.user_id) via = site.password_hash ? 'web (heslo k webu)' : null;
    else if (one("SELECT 1 AS x FROM audit_log WHERE action = 'site.pending' AND site_name = ? AND json_extract(detail, '$.email') = ? AND at BETWEEN ? AND ?", site.name, site.email, since, site.created_at)) via = 'web (potvrzení e-mailem)';
    else if (!toolsBefore(site.user_id, site.created_at)) via = 'web';
    if (via) run('UPDATE sites SET published_via = ? WHERE id = ?', via, site.id);
  }
  // History: the first entry of a site takes its way; later ones only when certain.
  const entries = all(
    `SELECT a.id, a.action, a.at, a.user_id, s.published_via, s.created_at, s.user_id AS owner, s.password_hash
     FROM audit_log a JOIN sites s ON s.id = a.site_id
     WHERE a.action IN ('site.published', 'site.updated') AND json_extract(a.detail, '$.via') IS NULL`,
  );
  for (const e of entries) {
    const via = e.action === 'site.published' ? VIA_KEYS[e.published_via]
      : !e.owner ? (e.password_hash ? 'password' : null)
        : !toolsBefore(e.owner, e.at) ? 'web' : null;
    if (via) run("UPDATE audit_log SET detail = json_set(COALESCE(detail, '{}'), '$.via', ?) WHERE id = ?", via, e.id);
  }
}

async function init() {
  for (const dir of [config.SITES_DIR, config.TRASH_DIR, config.PENDING_DIR, config.PREVIEWS_DIR]) await fsp.mkdir(dir, { recursive: true });
  await fsp.rm(config.TMP_DIR, { recursive: true, force: true });
  await fsp.mkdir(config.TMP_DIR, { recursive: true });
  accounts.ensureAdmin();
  await migrateLegacy();
  backfillVia();
  checkUnscanned().catch((err) => console.error('spam check failed:', err));
  if (review.enabled()) {
    reviewDue();
    setInterval(reviewDue, 60_000).unref();
  }
}

module.exports = {
  isHidden,
  setHidden,
  reviewSite,
  reviewDue,
  queueReview,
  TO_REVIEW,
  reviewAll,
  claudeStatus,
  reviewNote,
  spamStats,
  countReview,
  clearSpam,
  checkSpam,
  whoami,
  startUpload,
  addUploadPart,
  addRawFile,
  removeRawFile,
  listUpload,
  takeUpload,
  useUpload,
  cleanupUploads,
  partBytes,
  UserError,
  NAME_RE,
  PREVIEW_PREFIX,
  init,
  slugify,
  validateName,
  randomCode,
  siteDir,
  siteUrl,
  activeSite,
  siteById,
  exists,
  publicSite,
  checkSitePassword,
  generatePassword,
  resetPassword,
  parseUpload,
  uploadFromFiles,
  assemble,
  createSite,
  replaceSite,
  backfillVia,
  reviewNow,
  usage,
  storageUsed,
  adminStorage,
  assertQuota,
  savePending,
  pendingDir,
  savePreview,
  previewDeleted,
  previewRoot,
  previewUrl,
  listFiles,
  takedownFor,
  takeDown,
  liftTakedown,
  siteRoot,
  softDelete,
  purgeSite,
  rename,
  listPage,
  countSites,
};
