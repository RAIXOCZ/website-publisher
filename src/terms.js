'use strict';

/**
 * Versions of the terms of use. Each version is a page in terms/<day>.html
 * (the day it applies from) and has a list of changes in
 * terms/versions.json. /podminky shows the version in force today (Prague
 * time) and announces an upcoming one; /podminky/<day> shows any version
 * and /podminky/zmeny the history of changes.
 */

const fs = require('fs');
const path = require('path');

// TERMS_DIR: other versions for tests.
const DIR = process.env.TERMS_DIR || path.join(__dirname, '..', 'terms');
const versions = JSON.parse(fs.readFileSync(path.join(DIR, 'versions.json'), 'utf8')).sort((a, b) => a.effective.localeCompare(b.effective));
const files = new Map(versions.map((v) => [v.effective, fs.readFileSync(path.join(DIR, `${v.effective}.html`), 'utf8')]));

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague' }).format(new Date());
const current = () => versions.filter((v) => v.effective <= today()).at(-1) || versions[0];
const upcoming = () => versions.filter((v) => v.effective > today());
const find = (day) => versions.find((v) => v.effective === day) || null;
const state = (v) => (v.effective > today() ? 'upcoming' : v === current() ? 'current' : 'past');

const day = (d, lang) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString(lang === 'en' ? 'en-GB' : 'cs-CZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TEXT = {
  cs: {
    upcoming: (d, href) => `Od ${day(d, 'cs')} platí nová verze podmínek. <a href="${href}">Přečíst novou verzi</a> <a href="/podminky/zmeny">Co se mění</a>`,
    willApply: (d) => `Tato verze bude platit od ${day(d, 'cs')}. Do té doby platí <a href="/podminky">aktuální verze</a>. <a href="/podminky/zmeny">Co se mění</a>`,
    past: (d, until) => `Toto je starší verze podmínek. Platila od ${day(d, 'cs')} do ${day(until, 'cs')}. <a href="/podminky">Aktuální verze</a>`,
    history: '<a href="/podminky/zmeny">Historie změn</a>',
    title: 'Změny podmínek použití',
    lead: 'Všechny verze podmínek a co se v nich změnilo.',
    version: (d) => `Verze platná od ${day(d, 'cs')}`,
    states: { current: 'platí teď', upcoming: 'připravovaná', past: 'starší' },
    full: 'Celé znění',
  },
  en: {
    upcoming: (d, href) => `A new version of the terms applies from ${day(d, 'en')}. <a href="${href}">Read the new version</a> <a href="/podminky/zmeny">What changes</a>`,
    willApply: (d) => `This version will apply from ${day(d, 'en')}. Until then, the <a href="/podminky">current version</a> applies. <a href="/podminky/zmeny">What changes</a>`,
    past: (d, until) => `This is an older version of the terms. It applied from ${day(d, 'en')} to ${day(until, 'en')}. <a href="/podminky">Current version</a>`,
    history: '<a href="/podminky/zmeny">History of changes</a>',
    title: 'Changes to the terms of use',
    lead: 'Every version of the terms and what changed in it.',
    version: (d) => `Version effective from ${day(d, 'en')}`,
    states: { current: 'in force', upcoming: 'upcoming', past: 'older' },
    full: 'Full text',
  },
};

// Puts a note under the date of each language's page (Czech first, then English).
function withNotes(html, note) {
  let i = 0;
  return html.replace(/(<p class="lead">[^<]*<\/p>)/g, (lead) => {
    const lang = i++ === 0 ? 'cs' : 'en';
    const text = note(TEXT[lang]);
    return `${lead}\n          <p class="terms-note">${text}</p>`;
  });
}

const dayBefore = (d) => new Date(Date.parse(`${d}T12:00:00Z`) - 86400_000).toISOString().slice(0, 10);

/** The page of a version (default: the one in force), with notes about the others. */
function page(effective = current().effective) {
  const v = find(effective);
  if (!v) return null;
  const html = files.get(v.effective);
  const s = state(v);
  const next = versions[versions.indexOf(v) + 1];
  if (s === 'upcoming') return withNotes(html, (t) => t.willApply(v.effective));
  if (s === 'past') return withNotes(html, (t) => t.past(v.effective, dayBefore(next.effective)));
  const soon = upcoming()[0];
  return withNotes(html, (t) => (soon ? t.upcoming(soon.effective, `/podminky/${soon.effective}`) : t.history));
}

/** The history of changes, in the same page frame as the terms. */
function changesPage() {
  const part = (lang) => {
    const t = TEXT[lang];
    const items = [...versions].reverse().map((v) => {
      const s = state(v);
      return `<h2 class="terms-version">${t.version(v.effective)} <span class="chip${s === 'upcoming' ? ' chip-accent' : ''}">${t.states[s]}</span></h2>
          <ul>${v.changes[lang].map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
          <p><a href="/podminky/${v.effective}">${t.full}</a></p>`;
    });
    return `<div class="page" data-lang="${lang}"${lang === 'en' ? ' hidden' : ''}>
        <div class="doc-head">
          <h1>${t.title}</h1>
          <p class="lead">${t.lead}</p>
        </div>
        <section class="prose glass">
          ${items.join('\n          ')}
        </section>
      </div>`;
  };
  const html = files.get(current().effective);
  const start = html.indexOf('<div class="page" data-lang="cs">');
  const end = html.indexOf('</main>');
  const close = html.lastIndexOf('</div>', end); // closes .wrap
  return `${html.slice(0, start)}${part('cs')}\n\n      ${part('en')}\n    ${html.slice(close)}`;
}

module.exports = { versions, current, upcoming, find, state, page, changesPage, today };
