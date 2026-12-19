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
  'casino', 'kasino', 'gacor', 'togel', 'judi\\b', 'sbobet', 'slot online', 'slot88', 'situs slot', 'bandar\\b',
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
  'medium.com', 'behance.net', 'dribbble.com', 'mastodon.social', 'bsky.app', 'discord.gg', 'reddit.com',
  'npmjs.com', 'pypi.org', 'stackoverflow.com', 'mozilla.org', 'w3.org', 'freepages.dev',
];
const isCommon = (host) => COMMON_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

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

/**
 * Reads the pages of a site and returns null, or why it looks like link
 * spam: { words: [...], links, domains, redirect }. Only the fields that
 * apply are set.
 */
async function scan(dir) {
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

module.exports = { scan, describe, nofollow, hostOf };
