'use strict';

// Protection against sites that exist only to pass links to other sites
// (backlink spam) and doorway pages that send visitors elsewhere.
//
// 1. Links from hosted pages to other hosts are served with
//    rel="nofollow ugc", so search engines give them no weight. A backlink
//    from freepages.dev is worth nothing, which takes away the reason to
//    publish spam here. The files on disk stay as they were uploaded.
// 2. Each published site is read once and gets a reason when it looks like
//    link spam. Such a site is served with X-Robots-Tag: noindex, nofollow
//    and marked in the admin panel until the admin says it is fine.
const fsp = require('fs/promises');
const path = require('path');

// Words that rarely appear on an ordinary personal or project site and very
// often on link spam: gambling, pills, adult, loans, bought SEO. Each one
// starts at the beginning of a word; a few must also end there.
const SPAM_WORDS = [
  'casino', 'kasino', 'gacor', 'togel', 'judi\\b', 'sbobet', 'slot online', 'slot88', 'situs slot', 'bandar togel',
  'sportsbook', 'betting', 'sázkov', 'viagra', 'cialis', 'levitra', 'kamagra', 'tramadol', 'xanax',
  'porn', 'xxx\\b', 'escort', 'onlyfans', 'payday loan', 'půjčka ihned', 'nebankovní půjčk',
  'backlinks?\\b', 'buy followers', 'seo services?\\b', 'replica watch', 'essay writing service',
];
const WORD_RE = new RegExp(`\\b(?:${SPAM_WORDS.join('|')})`, 'gi');

// Hosts people link to from ordinary sites (profiles, code, video). They do
// not count towards "a page that is mostly links to other sites".
const COMMON_HOSTS = [
  'github.com', 'gitlab.com', 'linkedin.com', 'x.com', 'twitter.com', 'instagram.com', 'facebook.com',
  'youtube.com', 'youtu.be', 'tiktok.com', 'wikipedia.org', 'google.com', 'apple.com', 'spotify.com',
  'medium.com', 'behance.net', 'dribbble.com', 'mastodon.social', 'bsky.app', 'discord.gg', 'discord.com', 'reddit.com',
  'npmjs.com', 'pypi.org', 'stackoverflow.com', 'mozilla.org', 'w3.org', 'freepages.dev',
];
const isCommon = (host) => COMMON_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

// E-mail services for throwaway or automated (AI agent) accounts. Seen on
// the spam published so far.
const THROWAWAY_MAIL = [
  'grokbot.com', 'sharklasers.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'grr.la',
  'mailinator.com', 'yopmail.com', '10minutemail.com', 'temp-mail.org', 'tempmail.com', 'dispostable.com',
  'trashmail.com', 'getnada.com', 'maildrop.cc', 'mailpoof.com', 'fldubai.com',
];

// Raised when the rules change: every site is then checked again once.
const RULES_VERSION = 2;

// Whether an address is at a throwaway or automated mail service (no new accounts from these).
function isThrowaway(email) {
  const domain = emailDomain(email);
  return Boolean(domain) && THROWAWAY_MAIL.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/* ---------- names ----------
   A real name cannot be verified, but some are plainly made up. checkName
   tells them apart: 'fake' is refused at sign-up, 'suspicious' only shows in
   the admin panel (and to Claude). Unusual real names (Li, Ng, O'Neil,
   Smrž, Jean-Luc) must pass, so the rules stay narrow. */

const plain = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// Words people type instead of a name.
const NOT_NAMES = new Set([
  'test', 'testik', 'tester', 'testovaci', 'testing', 'asdf', 'asd', 'qwe', 'qwer', 'qwert', 'qwerty', 'qwertz', 'yxcv', 'zxcv',
  'xxx', 'xx', 'abc', 'abcd', 'aaa', 'jmeno', 'prijmeni', 'name', 'surname', 'firstname', 'lastname', 'nobody', 'nikdo', 'anonym',
  'anonymous', 'neco', 'nevim', 'foo', 'bar', 'lol', 'admin', 'user', 'uzivatel', 'nic', 'none', 'null', 'undefined', 'fake',
]);
const KEY_ROWS = ['qwertyuiop', 'qwertzuiop', 'asdfghjkl', 'yxcvbnm', 'zxcvbnm'];
const VOWELS = /[aeiouy]/;

/** 'fake', 'suspicious' or null, with why ({ level, why }). */
function checkName(firstName, lastName) {
  const parts = [firstName, lastName].map((p) => String(p || '').trim());
  const whole = parts.join(' ');
  // Letters, spaces and the marks names use; nothing else.
  if (/[^\p{L}\p{M}\s.'’-]/u.test(whole)) return { level: 'fake', why: 'chars' };
  const words = parts.map((p) => plain(p).replace(/[^a-z]/g, ''));
  if (words.some((w) => !w)) return { level: 'fake', why: 'chars' };
  if (words.some((w) => NOT_NAMES.has(w))) return { level: 'fake', why: 'word' };
  if (words.some((w) => w.length >= 2 && /^(.)\1+$/.test(w))) return { level: 'fake', why: 'repeat' };
  // Two letters for the whole name (Aza Zaz, Ab Ba).
  if (new Set(words.join('')).size <= 2) return { level: 'fake', why: 'letters' };
  // Suspicious: what made-up names tend to look like.
  if (words[0] === words[1]) return { level: 'suspicious', why: 'same' };
  const letters = (w) => [...new Set(w)].sort().join('');
  if (letters(words[0]) === letters(words[1])) return { level: 'suspicious', why: 'sameLetters' };
  if (words.some((w) => /(.)\1\1/.test(w))) return { level: 'suspicious', why: 'repeat' };
  if (words.some((w) => w.length >= 4 && KEY_ROWS.some((row) => row.includes(w)))) return { level: 'suspicious', why: 'keyboard' };
  if (words.some((w) => w.length >= 4 && /^(.{1,3})\1+$/.test(w) && new Set(w).size <= 2)) return { level: 'suspicious', why: 'repeat' };
  // No vowel at all (Czech names without one have r or l: Smrž, Vlk).
  if (words.some((w) => w.length >= 3 && !VOWELS.test(w) && !/[rl]/.test(w))) return { level: 'suspicious', why: 'vowels' };
  if (words[0].length + words[1].length <= 3) return { level: 'suspicious', why: 'short' };
  return null;
}

const LIMITS = { files: 300, fileBytes: 2 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 };
// A page counts as "mostly links" with this many links to other (not common)
// hosts and fewer words of its own per link.
const LINKS_MIN = 8;
const WORDS_PER_LINK = 25;

const HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

// The host of an absolute or protocol-relative http(s) URL, else null.
function hostOf(href) {
  const m = /^\s*(?:https?:)?\/\/([^/?#\s:]+)/i.exec(href || '');
  return m ? m[1].toLowerCase().replace(/\.$/, '') : null;
}

const decode = (text) =>
  text.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const visibleText = (html) =>
  decode(html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

async function htmlFiles(dir) {
  const found = [];
  const walk = async (d) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (found.length >= LIMITS.files) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile() && /\.html?$/i.test(e.name)) found.push(full);
    }
  };
  await walk(dir);
  return found;
}

// "omf.com.au" -> ["omf", "com", "au"] without "www": compared with the
// site name and the owner's e-mail.
const labels = (host) => host.replace(/^www\./, '').split('.');
const stemOf = (host) => {
  const parts = labels(host);
  // the label before a public suffix like .com, .co.uk, .com.au
  const i = parts.length > 2 && /^(co|com|org|net|gov|ac)$/.test(parts.at(-2)) ? parts.length - 3 : parts.length - 2;
  return parts.slice(0, Math.max(1, i + 1)).join('');
};
const emailDomain = (email) => String(email || '').toLowerCase().split('@')[1] || '';

/**
 * Whether the site promotes the owner's own business: the promoted host
 * shares a word with the site name, or is the owner's e-mail domain.
 */
function promotesOwn(host, { siteName = '', ownerEmail = '' } = {}) {
  const stem = stemOf(host);
  const domain = emailDomain(ownerEmail);
  if (domain && (host === domain || host.endsWith(`.${domain}`) || stem === stemOf(domain))) return true;
  const local = String(ownerEmail).toLowerCase().split('@')[0].split('+')[0].replace(/[^a-z0-9]/g, '');
  const words = String(siteName).toLowerCase().split('-').filter(Boolean);
  if (words.some((w) => (w.length >= 4 ? stem.includes(w) || w.includes(stem) : w === stem))) return true;
  return stem.length >= 5 && local.includes(stem);
}

/**
 * Reads the pages of a site and returns null, or why it looks like spam.
 * Link spam: { words: [...], links, domains, redirect }. Paid-link and
 * parasite pages that promote one outside site: { promotes, own, thin,
 * mirror, apk, account }. Only the fields that apply are set, plus
 * `targets`, the hosts it links to most.
 * `owner` is { siteName, ownerEmail, ownerName } when known.
 */
async function scan(dir, owner = {}) {
  let ownWordsTotal = 0;
  let mirror = null; // canonical address on another host
  let apk = null; // an app download from another host
  const words = new Map();
  let total = 0;
  let worstPage = null; // the page with the most links to other hosts
  let redirect = null;
  let wordsInLinks = false;
  const targets = new Map(); // other hosts the pages link to, and how often
  for (const file of await htmlFiles(dir)) {
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat || stat.size > LIMITS.fileBytes || total + stat.size > LIMITS.totalBytes) continue;
    total += stat.size;
    const html = await fsp.readFile(file, 'utf8');
    const text = visibleText(html);
    for (const m of `${text} ${html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ''}`.matchAll(WORD_RE)) {
      const w = m[0].toLowerCase();
      words.set(w, (words.get(w) || 0) + 1);
    }
    const hosts = new Set();
    let links = 0;
    for (const [, attrs, inner] of html.matchAll(ANCHOR_RE)) {
      const href = HREF_RE.exec(attrs);
      const host = hostOf(href && (href[1] ?? href[2] ?? href[3]));
      if (!host) continue;
      for (const m of `${href[0]} ${inner}`.matchAll(WORD_RE)) {
        wordsInLinks = true;
        if (!words.has(m[0].toLowerCase())) words.set(m[0].toLowerCase(), 1);
      }
      if (isCommon(host)) continue;
      links++;
      hosts.add(host);
      targets.set(host, (targets.get(host) || 0) + 1);
    }
    const ownWords = text ? text.split(' ').length : 0;
    ownWordsTotal += ownWords;
    const canonical = /<link\b[^>]*rel\s*=\s*["']?canonical[^>]*>/i.exec(html);
    const canonicalHost = canonical && hostOf(HREF_RE.exec(canonical[0])?.slice(1).find((v) => v != null));
    if (canonicalHost && !canonicalHost.endsWith('freepages.dev') && !mirror) mirror = canonicalHost;
    const app = /href\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+\.apk)\b/i.exec(html);
    if (app && !apk) apk = hostOf(app[1]);
    if (links >= LINKS_MIN && ownWords / links < WORDS_PER_LINK && (!worstPage || links > worstPage.links)) {
      worstPage = { links, domains: hosts.size };
    }
    // A page that only sends the visitor to another site (doorway page).
    const refresh = /<meta[^>]+http-equiv\s*=\s*["']?refresh[^>]*content\s*=\s*["'][^"']*url\s*=\s*([^"'\s>]+)/i.exec(html);
    const script = /(?:location(?:\.href)?\s*=|location\.(?:replace|assign)\s*\()\s*["'`]((?:https?:)?\/\/[^"'`]+)/i.exec(html);
    const target = hostOf(refresh?.[1]) || hostOf(script?.[1]);
    if (target && !isCommon(target) && !redirect) redirect = target;
  }
  const reason = {};
  const count = [...words.values()].reduce((a, b) => a + b, 0);
  if (wordsInLinks || count >= 3) reason.words = [...words.keys()].slice(0, 5);
  if (worstPage) Object.assign(reason, worstPage);
  if (redirect) reason.redirect = redirect;

  // One outside site gets most of the links: score what points to a page
  // written to promote it. Two signals or more flag the site.
  const ranked = [...targets].sort((a, b) => b[1] - a[1]);
  const linkTotal = ranked.reduce((sum, [, n]) => sum + n, 0);
  // The only outside host, or one with at least 2 links and half of them.
  const top = ranked[0];
  const promoted = top && (ranked.length === 1 || (top[1] >= 2 && top[1] / linkTotal >= 0.5)) ? top[0] : null;
  if (promoted || mirror || apk) {
    const signals = {};
    if (promoted && promotesOwn(promoted, owner)) signals.own = true;
    if (promoted && ownWordsTotal < 80) signals.thin = true;
    if (mirror) signals.mirror = mirror;
    if (apk) signals.apk = apk;
    const domain = emailDomain(owner.ownerEmail);
    if (isThrowaway(owner.ownerEmail)) signals.account = 'throwaway';
    else if (/\bseo\b/i.test(`${owner.ownerName || ''} ${String(owner.ownerEmail || '').split('@')[0].replace(/[._+-]/g, ' ')}`)) signals.account = 'seo';
    const score = (promoted ? 1 : 0) + Object.keys(signals).length + (mirror ? 1 : 0) + (apk ? 1 : 0);
    if (score >= 2) Object.assign(reason, promoted ? { promotes: promoted } : {}, signals);
  }
  if (!Object.keys(reason).length) return null;
  // The sites it promotes, most linked first (for the admin statistics).
  if (redirect) targets.set(redirect, Infinity);
  reason.targets = [...targets].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([host]) => host);
  return reason;
}

// The reason in a sentence, for the admin panel and the admin e-mail.
function describe(reason, lang = 'cs') {
  if (!reason) return '';
  const cs = lang !== 'en';
  const parts = [];
  if (reason.words) parts.push(`${cs ? 'slova' : 'words'}: ${reason.words.join(', ')}`);
  if (reason.links) {
    parts.push(cs ? `${reason.links} odkazů na ${reason.domains} cizích webů a málo textu` : `${reason.links} links to ${reason.domains} other sites and little text`);
  }
  if (reason.redirect) parts.push(cs ? `přesměrování na ${reason.redirect}` : `redirects to ${reason.redirect}`);
  if (reason.promotes) {
    parts.push(
      cs
        ? `propaguje ${reason.promotes}${reason.own ? ' (web vlastníka)' : ''}`
        : `promotes ${reason.promotes}${reason.own ? " (the owner's site)" : ''}`,
    );
  }
  if (reason.thin) parts.push(cs ? 'skoro žádný text' : 'almost no text');
  if (reason.mirror) parts.push(cs ? `kanonická adresa na ${reason.mirror}` : `canonical address on ${reason.mirror}`);
  if (reason.apk) parts.push(cs ? `stahování aplikace z ${reason.apk}` : `app download from ${reason.apk}`);
  if (reason.account === 'throwaway') parts.push(cs ? 'e-mail z jednorázové služby' : 'throwaway e-mail address');
  if (reason.account === 'seo') parts.push(cs ? 'účet SEO' : 'SEO account');
  return parts.join('; ');
}

/**
 * Adds rel="nofollow ugc" to every link in `html` that leads to a host other
 * than `ownHost`. Existing rel values are kept.
 */
function nofollow(html, ownHost) {
  const own = String(ownHost || '').toLowerCase();
  return html.replace(/<(a|area)\b([^>]*)>/gi, (tag, el, attrs) => {
    const href = HREF_RE.exec(attrs);
    const host = hostOf(href && (href[1] ?? href[2] ?? href[3]));
    if (!host || host === own) return tag;
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (!rel) return `<${el}${attrs.replace(/\s*\/?$/, (end) => ` rel="nofollow ugc"${end}`)}>`;
    const values = new Set((rel[1] ?? rel[2] ?? rel[3]).split(/\s+/).filter(Boolean));
    values.add('nofollow');
    values.add('ugc');
    return `<${el}${attrs.replace(rel[0], `rel="${[...values].join(' ')}"`)}>`;
  });
}

module.exports = { RULES_VERSION, checkName, isThrowaway, scan, describe, nofollow, hostOf, promotesOwn, htmlFiles, visibleText, ANCHOR_RE, HREF_RE, LIMITS };
