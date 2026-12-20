'use strict';

// Admin export of all live sites: their addresses as CSV, or the sites
// themselves as one .zip (each site in a folder of its name, plus
// sites.csv). Both are streamed, so any number of sites fits.
const fsp = require('fs/promises');
const path = require('path');
const { Readable } = require('stream');
const yazl = require('yazl');
const { open } = require('./db');
const sites = require('./sites');
const spam = require('./spam');

const COLUMNS = ['name', 'url', 'owner_email', 'owner_name', 'files', 'bytes', 'created_at', 'updated_at', 'published_via', 'possible_spam', 'claude_verdict', 'claude_category', 'claude_reason', 'hidden_from_search'];

const cell = (value) => {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) || /^[=+\-@]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

// Live sites, oldest first, read one row at a time.
function* liveSites({ onlySpam = false } = {}) {
  yield* open()
    .prepare(
      `SELECT s.*, u.email AS owner_email, u.first_name, u.last_name FROM sites s LEFT JOIN users u ON u.id = s.user_id
       WHERE s.deleted_at IS NULL ${onlySpam ? `AND ${sites.TO_REVIEW}` : ''} ORDER BY s.id`,
    )
    .iterate();
}

function* csvLines(options) {
  yield `\uFEFF${COLUMNS.join(',')}\r\n`; // the BOM tells Excel it is UTF-8
  for (const s of liveSites(options)) {
    yield `${[
      s.name, sites.siteUrl(s.name), s.owner_email, s.owner_email ? `${s.first_name} ${s.last_name}`.trim() : '',
      s.files, s.bytes, s.created_at, s.updated_at, s.published_via, s.spam ? spam.describe(JSON.parse(s.spam), 'en') : '',
      s.ai_verdict, s.ai_category, s.ai_reason, s.hidden_at ? 'yes' : '',
    ].map(cell).join(',')}\r\n`;
  }
}

const stamp = () => new Date().toISOString().slice(0, 10);
const attachment = (res, type, name) =>
  res.set({ 'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });

function csv(res, options) {
  attachment(res, 'text/csv; charset=utf-8', `freepages-${options.onlySpam ? 'spam' : 'sites'}-${stamp()}.csv`);
  Readable.from(csvLines(options)).pipe(res);
}

// The files of one folder, recursively, as paths relative to it.
async function* walk(root, rel = '') {
  const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const sub = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(root, sub);
    else if (e.isFile()) yield sub;
  }
}

async function zip(res, options) {
  attachment(res, 'application/zip', `freepages-${options.onlySpam ? 'spam' : 'sites'}-${stamp()}.zip`);
  const archive = new yazl.ZipFile();
  let closed = false;
  res.on('close', () => (closed = true));
  archive.on('error', (err) => {
    console.error('export failed:', err.message);
    res.destroy(err);
  });
  archive.outputStream.pipe(res);
  // Entries are written in order; count those not written yet (3 = yazl's FILE_DATA_DONE).
  let written = 0;
  const pending = () => {
    while (written < archive.entries.length && archive.entries[written].state === 3) written++;
    return archive.entries.length - written;
  };
  archive.addBuffer(Buffer.from([...csvLines(options)].join('')), 'sites.csv');
  for (const site of liveSites(options)) {
    const root = sites.siteDir(site.name);
    for await (const rel of walk(root)) {
      if (closed) return archive.end();
      const file = path.join(root, rel);
      // Opened only when its turn comes; a file removed meanwhile (the site
      // was replaced) ends up empty instead of breaking the download.
      archive.addReadStreamLazy(`${site.name}/${rel}`, (done) =>
        fsp.open(file).then(
          (handle) => done(null, handle.createReadStream()),
          () => done(null, Readable.from([])),
        ),
      );
    }
    // Do not queue the whole service at once: wait while the archive is behind.
    while (!closed && pending() > 200) await new Promise((r) => setTimeout(r, 20));
  }
  archive.end();
}

module.exports = { csv, zip };
