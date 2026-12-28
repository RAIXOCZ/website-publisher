'use strict';
// A copy of a site as it was when the admin (or the automatic check) took a
// measure against it: hid it, deleted it, took it down, blocked or deleted
// its account. Kept EVIDENCE_DAYS (half a year: the owner may complain about
// the decision that long), even when the site or the account is erased
// sooner, so the decision can be checked against what was really there.
// Each copy is a .zip with the files and measure.json; its SHA-256 is
// recorded, so it can be shown that it was not changed later.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const yazl = require('yazl');
const config = require('./config');
const { one, all, run, now, inDays } = require('./db');

async function* walk(root, rel = '') {
  const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const sub = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(root, sub);
    else if (e.isFile()) yield sub;
  }
}

/**
 * Saves a copy of `site` before `measure` ('siteHidden', 'siteDeleted',
 * 'siteTakenDown', 'accountBlocked', 'accountDeleted') changes it. Never
 * throws: a failed copy is logged and does not stop the measure.
 */
async function save(site, measure, { ip = null, by = 'admin', reason = null } = {}) {
  const sites = require('./sites');
  const accounts = require('./accounts');
  const work = path.join(config.TMP_DIR, `evidence-${crypto.randomUUID()}`);
  try {
    const root = sites.siteRoot(site);
    if (!root || !fs.existsSync(root)) return null;
    // A copy first: the zip is made from it, so a site changed meanwhile can't mix versions.
    await fsp.cp(root, path.join(work, 'site'), { recursive: true });
    const owner = site.user_id ? accounts.userById(site.user_id) : null;
    const at = now();
    const archive = new yazl.ZipFile();
    let files = 0;
    let bytes = 0;
    for await (const rel of walk(path.join(work, 'site'))) {
      const file = path.join(work, 'site', rel);
      files++;
      bytes += (await fsp.stat(file)).size;
      archive.addFile(file, `site/${rel}`);
    }
    const meta = {
      measure, by, at, ip,
      site: { id: site.id, name: site.name, url: sites.siteUrl(site.name), createdAt: site.created_at, updatedAt: site.updated_at, via: site.published_via || null },
      owner: owner ? { id: owner.id, email: owner.email, firstName: owner.first_name, lastName: owner.last_name } : null,
      reason,
      checks: { rules: site.spam ? JSON.parse(site.spam) : null, ai: site.ai_verdict ? { verdict: site.ai_verdict, category: site.ai_category || null } : null },
      files, bytes,
    };
    archive.addBuffer(Buffer.from(JSON.stringify(meta, null, 2)), 'measure.json');
    archive.end();
    await fsp.mkdir(config.EVIDENCE_DIR, { recursive: true });
    const name = `${site.id}-${site.name}-${at.replace(/[:.]/g, '-')}-${measure}.zip`;
    const target = path.join(config.EVIDENCE_DIR, name);
    const hash = crypto.createHash('sha256');
    archive.outputStream.on('data', (chunk) => hash.update(chunk));
    await pipeline(archive.outputStream, fs.createWriteStream(target));
    const sha256 = hash.digest('hex');
    const size = (await fsp.stat(target)).size;
    const info = run(
      `INSERT INTO evidence (site_id, site_name, user_id, measure, created_at, keep_until, file, files, bytes, size, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      site.id, site.name, site.user_id ?? null, measure, at, inDays(config.EVIDENCE_DAYS), name, files, bytes, size, sha256,
    );
    const id = Number(info.lastInsertRowid);
    accounts.audit('site.evidence_saved', { userId: site.user_id, siteId: site.id, siteName: site.name, ip, detail: { evidence: id, measure, files, bytes, sha256 } });
    return byId(id);
  } catch (err) {
    console.error(`evidence for site ${site?.id} failed:`, err.message);
    return null;
  } finally {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

const byId = (id) => one('SELECT * FROM evidence WHERE id = ?', Number(id));
const forSite = (siteId) => all('SELECT * FROM evidence WHERE site_id = ? ORDER BY id DESC', siteId);
const fileOf = (row) => path.join(config.EVIDENCE_DIR, path.basename(row.file));

// Copies past EVIDENCE_DAYS are deleted.
async function cleanup() {
  for (const row of all('SELECT * FROM evidence WHERE keep_until < ?', now())) {
    await fsp.rm(fileOf(row), { force: true }).catch(() => {});
    run('DELETE FROM evidence WHERE id = ?', row.id);
  }
}

const publicEvidence = (row) => ({
  id: row.id, siteId: row.site_id, site: row.site_name, measure: row.measure, at: row.created_at, keepUntil: row.keep_until,
  files: row.files, bytes: row.bytes, size: row.size, sha256: row.sha256,
});

module.exports = { save, byId, forSite, fileOf, cleanup, publicEvidence };
