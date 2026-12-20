'use strict';

/**
 * E-mails from the admin to every account: a change of the terms of use
 * (sent at least 30 days ahead, see the terms, art. 11) or a general
 * notice. Sent in the background, 100 e-mails per request to Resend. Every
 * recipient is stored, so a restart resumes where sending stopped and a
 * notice that was already sent goes only to accounts that did not get it.
 */

const { one, all, run, now, transaction } = require('./db');
const accounts = require('./accounts');
const mail = require('./mail');
const terms = require('./terms');

const BATCH = 100; // Resend's batch limit
const PAUSE_MS = 600; // about two requests a second (Resend's default rate limit)

// Accounts that get announcements: every account that is not deleted.
const RECIPIENTS = 'SELECT id, email FROM users WHERE deleted_at IS NULL';
const recipientCount = () => one(`SELECT COUNT(*) AS n FROM (${RECIPIENTS})`).n;

const summary = (a) => ({
  id: a.id,
  kind: a.kind,
  subjectCs: a.subject_cs,
  subjectEn: a.subject_en,
  textCs: a.text_cs,
  textEn: a.text_en,
  effectiveOn: a.effective_on,
  link: a.link,
  createdAt: a.created_at,
  status: a.status,
  nextTryAt: a.next_try_at,
  lastError: a.last_error,
  finishedAt: a.finished_at,
  total: a.total,
  sent: a.sent,
  failed: a.failed,
});

const WITH_COUNTS = `SELECT a.*,
    (SELECT COUNT(*) FROM announcement_recipients r WHERE r.announcement_id = a.id) AS total,
    (SELECT COUNT(*) FROM announcement_recipients r WHERE r.announcement_id = a.id AND r.sent_at IS NOT NULL) AS sent,
    (SELECT COUNT(*) FROM announcement_recipients r WHERE r.announcement_id = a.id AND r.error IS NOT NULL) AS failed
  FROM announcements a`;

// Versions of the terms that do not apply yet, with their changes (for the form).
const termsVersions = () => terms.upcoming().map((v) => ({ effective: v.effective, changes: v.changes }));

const list = () => all(`${WITH_COUNTS} ORDER BY a.id DESC LIMIT 50`).map(summary);

// Earlier announcements of the same thing: the same terms version (its
// effective day) or a notice with the same subject.
const earlier = (a) =>
  all(
    a.kind === 'terms'
      ? `${WITH_COUNTS} WHERE a.kind = 'terms' AND a.effective_on = ? ORDER BY a.id`
      : `${WITH_COUNTS} WHERE a.kind = 'notice' AND lower(trim(a.subject_cs)) = lower(trim(?)) ORDER BY a.id`,
    a.kind === 'terms' ? a.effective_on : a.subject_cs,
  ).map(summary);

// Accounts that did not get any of `ids` yet (by e-mail address).
const notYetSent = (ids) =>
  all(
    `${RECIPIENTS} AND lower(email) NOT IN (
       SELECT lower(r.email) FROM announcement_recipients r
       WHERE r.announcement_id IN (${ids.map(() => '?').join(',') || 'NULL'}) AND r.sent_at IS NOT NULL)`,
    ...ids,
  );

class AnnounceError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

function validate(input) {
  const kind = input.kind === 'terms' ? 'terms' : 'notice';
  const clean = (v, n) => String(v ?? '').trim().slice(0, n);
  const a = {
    kind,
    subject_cs: clean(input.subjectCs, 200) || (kind === 'terms' ? 'Změna podmínek použití freepages.dev' : ''),
    subject_en: clean(input.subjectEn, 200) || (kind === 'terms' ? 'Changes to the freepages.dev terms of use' : ''),
    text_cs: clean(input.textCs, 10_000),
    text_en: clean(input.textEn, 10_000),
    effective_on: kind === 'terms' ? clean(input.effectiveOn, 10) : null,
    link: clean(input.link, 500) || null,
  };
  if (!a.subject_cs || !a.subject_en || !a.text_cs || !a.text_en) throw new AnnounceError('announceMissing');
  if (a.link && !/^https?:\/\//i.test(a.link)) throw new AnnounceError('announceLink');
  // Only a published version that does not apply yet (see terms.js).
  if (kind === 'terms') {
    const version = terms.find(a.effective_on);
    if (!version || terms.state(version) !== 'upcoming') throw new AnnounceError('announceVersion');
    a.link = null; // always the version's own page
  }
  return a;
}

/**
 * Checks an announcement and, unless it was sent before, starts sending it.
 * With `onlyNew`, a repeated announcement goes only to accounts that did
 * not get it yet (for example accounts created since). A repeat without
 * `onlyNew` or `again` fails with 'announceSentBefore' and says when.
 */
function create(input, { userId, ip, onlyNew = false, again = false } = {}) {
  const a = validate(input);
  const before = earlier(a);
  const fresh = before.length ? notYetSent(before.map((b) => b.id)) : all(RECIPIENTS);
  if (before.length && !onlyNew && !again) {
    throw new AnnounceError('announceSentBefore', { earlier: before, newRecipients: fresh.length });
  }
  const recipients = before.length && onlyNew ? fresh : all(RECIPIENTS);
  if (!recipients.length) throw new AnnounceError('announceNobody');
  const id = transaction(() => {
    const info = run(
      `INSERT INTO announcements (kind, subject_cs, subject_en, text_cs, text_en, effective_on, link, created_at, created_by, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending')`,
      a.kind, a.subject_cs, a.subject_en, a.text_cs, a.text_en, a.effective_on, a.link, now(), userId ?? null,
    );
    const announcementId = Number(info.lastInsertRowid);
    for (const r of recipients) run('INSERT INTO announcement_recipients (announcement_id, user_id, email) VALUES (?, ?, ?)', announcementId, r.id, r.email);
    return announcementId;
  });
  accounts.audit('announcement.created', { userId, ip, detail: { id, kind: a.kind, subject: a.subject_cs, recipients: recipients.length } });
  sendPending();
  return summary(one(`${WITH_COUNTS} WHERE a.id = ?`, id));
}

// The e-mail as recipients will see it (for the admin's preview).
const preview = (input) => mail.renderAnnouncement(validate(input));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const later = (ms) => new Date(Date.now() + ms).toISOString();
// Resend's daily quota renews at midnight UTC.
const tomorrow = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 10)).toISOString();
};

/** Sends what is waiting, one announcement and one batch at a time. */
let loop = null;
function sendPending() {
  if (loop) return loop;
  loop = (async () => {
    for (;;) {
      const a = one("SELECT * FROM announcements WHERE status IN ('sending', 'paused') AND (next_try_at IS NULL OR next_try_at <= ?) ORDER BY id LIMIT 1", now());
      if (!a) return;
      const batch = all(
        'SELECT user_id, email FROM announcement_recipients WHERE announcement_id = ? AND sent_at IS NULL AND error IS NULL ORDER BY user_id LIMIT ?',
        a.id, BATCH,
      );
      if (!batch.length) {
        run("UPDATE announcements SET status = 'done', finished_at = ?, next_try_at = NULL WHERE id = ?", now(), a.id);
        continue;
      }
      const message = mail.renderAnnouncement(a);
      try {
        const failed = await mail.sendBatch(
          batch.map((r) => ({ to: r.email, kind: 'announcement', ...message })),
          { key: `announcement-${a.id}-${batch[0].user_id}-${batch.length}` },
        );
        const bad = new Map(failed.map((f) => [f.index, f.message || 'failed']));
        mail.recordBatch(batch.map((r) => ({ to: r.email, userId: r.user_id, kind: 'announcement', subject: message.subject })), { announcementId: a.id, failed: bad });
        const t = now();
        transaction(() => {
          batch.forEach((r, i) => {
            if (bad.has(i)) run('UPDATE announcement_recipients SET error = ? WHERE announcement_id = ? AND user_id = ?', String(bad.get(i)).slice(0, 300), a.id, r.user_id);
            else run('UPDATE announcement_recipients SET sent_at = ? WHERE announcement_id = ? AND user_id = ?', t, a.id, r.user_id);
          });
          run("UPDATE announcements SET status = 'sending', next_try_at = NULL, last_error = NULL WHERE id = ?", a.id);
        });
        await sleep(PAUSE_MS);
      } catch (err) {
        // Out of e-mails for today or this month: wait. Anything else
        // (network, Resend down): try again in a minute, the same request.
        const wait =
          err.code === 'daily_quota_exceeded' ? tomorrow()
            : err.code === 'monthly_quota_exceeded' ? later(6 * 3600_000)
              : err.code === 'rate_limit_exceeded' ? later(2000)
                : later(60_000);
        console.error('announcement', a.id, 'paused:', err.message);
        run("UPDATE announcements SET status = 'paused', next_try_at = ?, last_error = ? WHERE id = ?", wait, String(err.code || err.message).slice(0, 300), a.id);
      }
    }
  })()
    .catch((err) => console.error('announcements failed:', err))
    .finally(() => (loop = null));
  return loop;
}

function init() {
  sendPending();
  setInterval(sendPending, 60_000).unref();
}

module.exports = { AnnounceError, create, preview, list, termsVersions, recipientCount, sendPending, init };
