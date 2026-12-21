'use strict';

// Sends e-mail through Resend's HTTP API (free tier: 3,000 e-mails a month).
// Without RESEND_API_KEY, messages are only logged (and kept in memory for
// tests when MAIL_DEV_OUTBOX is on).
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { one, all, run, now } = require('./db');

const outbox = [];

// Each e-mail: a title, paragraphs, an optional button for {link}, an
// optional quoted block (the admin's reasons) and paragraphs after it. The
// same parts make the HTML and the plain-text version.
const TEMPLATES = {
  cs: {
    greeting: 'Dobrý den,',
    footer: 'Tento e-mail vám poslala služba freepages.dev. Odpovědí na něj napíšete provozovateli.',
    login: {
      subject: 'Přihlášení do freepages.dev',
      title: 'Přihlášení do freepages.dev',
      body: ['Pro přihlášení klikněte na tlačítko.'],
      button: 'Přihlásit se',
      after: ['Odkaz platí {minutes} minut a lze ho použít jen jednou. Pokud jste o přihlášení nežádali, e-mail ignorujte.'],
    },
    loginNoAccount: {
      subject: 'Přihlášení do freepages.dev',
      title: 'K této adrese nemáme účet',
      body: ['Někdo (pravděpodobně vy) se chtěl přihlásit do freepages.dev s touto e-mailovou adresou, ale účet s ní neexistuje.'],
      button: 'Vytvořit účet',
      buttonHref: '{app}/ucet',
      after: ['Účet vznikne i zveřejněním prvního webu. Pokud jste o přihlášení nežádali, e-mail ignorujte.'],
    },
    register: {
      subject: 'Potvrďte registraci do freepages.dev',
      title: 'Potvrďte svůj e-mail',
      body: ['Kliknutím na tlačítko vytvoříte účet freepages.dev.'],
      button: 'Potvrdit a vytvořit účet',
      after: ['Odkaz platí {hours} hodin. Potvrzením přijímáte podmínky použití: {terms}', 'Pokud jste o registraci nežádali, e-mail ignorujte.'],
    },
    publish: {
      subject: 'Potvrďte zveřejnění webu {name}',
      title: 'Zveřejnit web {name}',
      body: ['Web {name} je nahraný. Po potvrzení e-mailu bude online.'],
      button: 'Potvrdit a zveřejnit',
      after: ['Odkaz platí {hours} hodin. Potvrzením vytvoříte účet (pokud ho ještě nemáte) a přijímáte podmínky použití: {terms}', 'Pokud jste nic nenahrávali, e-mail ignorujte. Nahrané soubory se samy smažou.'],
    },
    deleteAccount: {
      subject: 'Potvrďte smazání účtu freepages.dev',
      title: 'Smazat účet',
      body: ['Pro smazání účtu klikněte na tlačítko. Vaše weby pak přestanou být veřejné.'],
      button: 'Smazat účet',
      danger: true,
      after: ['Data smažeme natrvalo za {days} dní, dřív na požádání na {contact}.', 'Pokud jste o smazání nežádali, e-mail ignorujte.'],
    },
    oauth: {
      subject: 'Povolit přístup pro {client}',
      title: 'Povolit přístup pro {client}',
      body: ['Aplikace {client} chce přístup k vašemu účtu freepages.dev. Bude moci zveřejňovat, upravovat a mazat vaše weby.'],
      button: 'Povolit přístup',
      after: ['Odkaz platí {minutes} minut. Přístup kdykoli zrušíte v Účtu v části API klíče.', 'Pokud jste o to nežádali, e-mail ignorujte. Bez potvrzení aplikace přístup nedostane.'],
    },
    oauthRegister: {
      subject: 'Vytvořit účet a povolit přístup pro {client}',
      title: 'Vytvořit účet pro {client}',
      body: ['Aplikace {client} chce pro vás vytvořit účet freepages.dev a zveřejňovat, upravovat a mazat v něm weby.'],
      button: 'Vytvořit účet a povolit přístup',
      after: ['Odkaz platí {minutes} minut. Potvrzením přijímáte podmínky použití: {terms}', 'Pokud jste o to nežádali, e-mail ignorujte. Účet bez potvrzení nevznikne.'],
    },
    adminNewSite: {
      subject: 'Nový web: {name}',
      title: 'Nový web {name}',
      body: ['Na freepages.dev právě vznikl nový web {url}', 'Vlastník: {owner}\nSoubory: {files}, velikost: {size}\nZveřejněno přes: {via}{spamCs}'],
      button: 'Otevřít web',
      after: ['Weby spravujete v administraci: {admin}'],
    },
    adminReview: {
      subject: 'Ke kontrole: {name}',
      title: 'Web {name} čeká na kontrolu',
      body: ['Automatická kontrola upozornila na {event} web {url}', 'Vlastník: {owner}\nSoubory: {files}, velikost: {size}\nZveřejněno přes: {via}{spamCs}'],
      button: 'Otevřít administraci',
      after: ['Web: {url}'],
    },
    adminReport: {
      subject: 'Nahlášení: {site}',
      title: 'Nové nahlášení webu {site}',
      body: ['Na freepages.dev přišlo nové nahlášení obsahu.', 'Adresa: {url}\nDůvod: {category}\nOznamovatel: {reporter}'],
      quote: { label: 'Vysvětlení', param: 'explanation' },
      button: 'Otevřít v administraci',
      after: ['Na nahlášení je potřeba reagovat bez zbytečného odkladu.'],
    },
    reportReceived: {
      subject: 'Vaše nahlášení jsme přijali',
      title: 'Vaše nahlášení jsme přijali',
      body: ['Děkujeme za nahlášení obsahu na adrese {url} (důvod: {category}).', 'Nahlášení posoudí člověk bez zbytečného odkladu. O rozhodnutí vás budeme informovat e-mailem.'],
      after: ['Číslo nahlášení: {id}. Pokud chcete něco doplnit, odpovězte na tento e-mail.'],
    },
    reportDecision: {
      subject: 'Rozhodnutí o vašem nahlášení',
      title: 'Vaše nahlášení jsme vyřídili',
      body: ['Nahlášení obsahu na adrese {url} (číslo {id}) jsme posoudili.'],
      quote: { label: 'Rozhodnutí', param: 'resolution' },
      after: ['Rozhodl o něm člověk, bez použití automatizovaných nástrojů. Pokud s rozhodnutím nesouhlasíte, odpovězte na tento e-mail nebo napište na {contact}. Tím není dotčeno vaše právo obrátit se na soud.'],
    },
    measure: {
      subject: 'Opatření k vašemu účtu freepages.dev',
      title: 'Opatření k vašemu účtu',
      body: ['Provozovatel služby freepages.dev přijal toto opatření: {measure}'],
      quote: { label: 'Odůvodnění', param: 'reason' },
      after: ['{automation} Opatření vychází z podmínek použití: {terms}', 'Proti rozhodnutí se můžete ohradit odpovědí na tento e-mail nebo na adrese {contact}. Tím není dotčeno vaše právo obrátit se na soud.'],
    },
  },
  en: {
    greeting: 'Hello,',
    footer: 'This e-mail was sent by freepages.dev. Reply to it to reach the operator.',
    login: {
      subject: 'Sign in to freepages.dev',
      title: 'Sign in to freepages.dev',
      body: ['Click the button to sign in.'],
      button: 'Sign in',
      after: ['The link is valid for {minutes} minutes and can be used once. If you did not ask to sign in, ignore this e-mail.'],
    },
    loginNoAccount: {
      subject: 'Sign in to freepages.dev',
      title: 'No account uses this address',
      body: ['Someone (probably you) tried to sign in to freepages.dev with this e-mail address, but no account uses it.'],
      button: 'Create an account',
      buttonHref: '{app}/ucet',
      after: ['Publishing your first site creates an account too. If you did not ask to sign in, ignore this e-mail.'],
    },
    register: {
      subject: 'Confirm your freepages.dev registration',
      title: 'Confirm your e-mail',
      body: ['Click the button to create your freepages.dev account.'],
      button: 'Confirm and create account',
      after: ['The link is valid for {hours} hours. Confirming accepts the terms of use: {terms}', 'If you did not ask to register, ignore this e-mail.'],
    },
    publish: {
      subject: 'Confirm publishing {name}',
      title: 'Publish {name}',
      body: ['The site {name} is uploaded. It goes online once you confirm your e-mail.'],
      button: 'Confirm and publish',
      after: ['The link is valid for {hours} hours. Confirming also creates your account (if you do not have one yet) and accepts the terms of use: {terms}', 'If you did not upload anything, ignore this e-mail. The uploaded files will be deleted automatically.'],
    },
    deleteAccount: {
      subject: 'Confirm deleting your freepages.dev account',
      title: 'Delete your account',
      body: ['Click the button to delete your account. Your sites will no longer be public.'],
      button: 'Delete account',
      danger: true,
      after: ['Data is deleted permanently after {days} days, sooner on request to {contact}.', 'If you did not ask for this, ignore this e-mail.'],
    },
    oauth: {
      subject: 'Allow access for {client}',
      title: 'Allow access for {client}',
      body: ['The app {client} wants access to your freepages.dev account. It will be able to publish, edit and delete your sites.'],
      button: 'Allow access',
      after: ['The link is valid for {minutes} minutes. You can revoke access at any time under API keys in your account.', 'If you did not ask for this, ignore this e-mail. The app gets no access without your confirmation.'],
    },
    oauthRegister: {
      subject: 'Create an account and allow access for {client}',
      title: 'Create an account for {client}',
      body: ['The app {client} wants to create a freepages.dev account for you and publish, edit and delete sites in it.'],
      button: 'Create account and allow access',
      after: ['The link is valid for {minutes} minutes. Confirming accepts the terms of use: {terms}', 'If you did not ask for this, ignore this e-mail. No account is created without your confirmation.'],
    },
    adminNewSite: {
      subject: 'New site: {name}',
      title: 'New site {name}',
      body: ['A new site was just published on freepages.dev: {url}', 'Owner: {owner}\nFiles: {files}, size: {size}\nPublished via: {via}{spamEn}'],
      button: 'Open the site',
      after: ['Manage sites in the admin panel: {admin}'],
    },
    adminReview: {
      subject: 'To review: {name}',
      title: 'The site {name} is waiting for review',
      body: ['Automated checks pointed out a {eventEn} site {url}', 'Owner: {owner}\nFiles: {files}, size: {size}\nPublished via: {via}{spamEn}'],
      button: 'Open the admin panel',
      after: ['Site: {url}'],
    },
    adminReport: {
      subject: 'Report: {site}',
      title: 'New report about {site}',
      body: ['A new content report arrived on freepages.dev.', 'Address: {url}\nReason: {category}\nReporter: {reporter}'],
      quote: { label: 'Explanation', param: 'explanation' },
      button: 'Open in the admin panel',
      after: ['Reports need to be handled without undue delay.'],
    },
    reportReceived: {
      subject: 'We received your report',
      title: 'We received your report',
      body: ['Thank you for reporting the content at {url} (reason: {category}).', 'A person will review the report without undue delay. We will let you know the decision by e-mail.'],
      after: ['Report number: {id}. To add anything, reply to this e-mail.'],
    },
    reportDecision: {
      subject: 'Decision on your report',
      title: 'We have handled your report',
      body: ['We have reviewed your report about the content at {url} (number {id}).'],
      quote: { label: 'Decision', param: 'resolution' },
      after: ['The decision was made by a person, without automated tools. If you disagree, reply to this e-mail or write to {contact}. This does not affect your right to go to court.'],
    },
    measure: {
      subject: 'A measure concerning your freepages.dev account',
      title: 'A measure concerning your account',
      body: ['The operator of freepages.dev has taken this measure: {measure}'],
      quote: { label: 'Reasons', param: 'reason' },
      after: ['{automation} It is based on the terms of use: {terms}', 'You can object by replying to this e-mail or at {contact}. This does not affect your right to go to court.'],
    },
  },
};

const MEASURES = {
  cs: {
    siteDeleted: 'web {name} byl smazán a už není veřejně dostupný.',
    siteHidden: 'web {name} jsme skryli před vyhledávači. Dál je dostupný na své adrese, ale vyhledávače ho nebudou zobrazovat.',
    accountBlocked: 'vašemu účtu bylo zakázáno přidávání a úpravy webů (mazat je můžete dál).',
    accountDeleted: 'váš účet byl zrušen a jeho weby už nejsou veřejně dostupné.',
  },
  en: {
    siteDeleted: 'the site {name} was deleted and is no longer publicly accessible.',
    siteHidden: 'we hid the site {name} from search engines. It is still available at its address, but search engines will not show it.',
    accountBlocked: 'your account can no longer add or edit sites (you can still delete them).',
    accountDeleted: 'your account was closed and its sites are no longer publicly accessible.',
  },
};
// Whether automated checks helped to find what the measure is about (the
// statement of reasons has to say so). `automated` is 'rules', 'ai' or true
// (both) when those checks pointed the site out and a person decided, 'auto'
// when the AI check decided on its own, and false without automated checks.
function automationText(lang, automated) {
  if (automated === 'auto') {
    return lang === 'en'
      ? 'The measure was taken by an automated check (an artificial intelligence model) without a person. If you object, a person will look at it.'
      : 'Opatření přijala automatická kontrola (model umělé inteligence) bez účasti člověka. Pokud se ohradíte, posoudí ho člověk.';
  }
  const by = {
    cs: { rules: 'automatická pravidla', ai: 'model umělé inteligence', both: 'automatická kontrola (pravidla a model umělé inteligence)' },
    en: { rules: 'automated rules', ai: 'an artificial intelligence model', both: 'automated checks (rules and an artificial intelligence model)' },
  };
  const which = automated === 'rules' || automated === 'ai' ? automated : 'both';
  if (lang === 'en') {
    return automated
      ? `The site was pointed out by ${by.en[which]}; the decision was made by a person.`
      : 'The decision was made by a person, without automated tools.';
  }
  return automated
    ? `Na web ${which === 'ai' ? 'upozornil' : 'upozornila'} ${by.cs[which]}, o opatření ale rozhodl člověk.`
    : 'Rozhodl o něm člověk, bez použití automatizovaných nástrojů.';
}

function measureText(lang, measure, params = {}) {
  const text = (MEASURES[lang] || MEASURES.cs)[measure];
  return text.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Escapes text and turns web and e-mail addresses in it into links.
const richText = (s) =>
  escapeHtml(s)
    .replace(/(https?:\/\/[^\s<]+[^\s<.,;:])/g, '<a href="$1" style="color:#0f766e;text-decoration:underline">$1</a>')
    .replace(/([\w.+-]+@[\w-]+\.[\w.-]*\w)/g, '<a href="mailto:$1" style="color:#0f766e;text-decoration:underline">$1</a>')
    .replace(/\n/g, '<br>');

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
// The wordmark's font (Bricolage Grotesque, only a-z, 0-9, "." and "-",
// 6 kB) travels inside the e-mail, so nothing is loaded from the web. Apple
// Mail and iOS Mail use it; Gmail and Outlook fall back to a bold system font.
const BRAND_FONT = fs.readFileSync(path.join(__dirname, '..', 'public', 'font', 'bricolage-grotesque-brand.woff2')).toString('base64');
const DISPLAY = `'Bricolage Grotesque',${FONT}`;

function htmlEmail(lang, parts, preheader) {
  const p = (text, color = '#3a4456', size = 16) => `<p style="margin:0 0 16px;font:${size}px/1.6 ${FONT};color:${color}">${richText(text)}</p>`;
  const button = parts.button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="border-radius:10px;background:${parts.danger ? '#c2410c' : '#0f766e'}">
        <a href="${escapeHtml(parts.href)}" style="display:inline-block;padding:13px 24px;font:600 16px/1.2 ${FONT};color:#ffffff;text-decoration:none;border-radius:10px">${escapeHtml(parts.button)}</a>
      </td></tr></table>
      <p style="margin:0 0 20px;font:13px/1.5 ${FONT};color:#687083">${lang === 'en' ? 'If the button does not work, open this address:' : 'Pokud tlačítko nefunguje, otevřete tuto adresu:'}<br><a href="${escapeHtml(parts.href)}" style="color:#0f766e;word-break:break-all">${escapeHtml(parts.href)}</a></p>`
    : '';
  // Lines starting with "- " become a list.
  const listed = (text, color = '#0b1324') => {
    const lines = String(text).split('\n');
    if (!lines.some((l) => /^- /.test(l))) return null;
    const items = lines.filter((l) => /^- /.test(l)).map((l) => `<li style="margin:0 0 8px">${richText(l.slice(2))}</li>`).join('');
    const intro = lines.filter((l) => l.trim() && !/^- /.test(l)).join('\n');
    return `${intro ? p(intro, color) : ''}<ul style="margin:0 0 16px;padding-left:22px;font:16px/1.6 ${FONT};color:${color}">${items}</ul>`;
  };
  const quoteBlock = (q) => {
    const list = listed(q.text);
    return list
      ? `<p style="margin:0 0 8px;font:600 16px/1.6 ${FONT};color:#0b1324">${escapeHtml(q.label)}:</p>${list}`
      : `<p style="margin:0 0 16px;font:16px/1.6 ${FONT};color:#0b1324"><b>${escapeHtml(q.label)}:</b> ${richText(q.text)}</p>`;
  };
  const quote = parts.quote ? quoteBlock(parts.quote) : '';
  // A second language under the first (announcements), in the same type.
  const second = parts.second
    ? `<div style="margin:12px 0 0;padding:24px 0 0;border-top:1px solid #e3e7ee">
        <h2 style="margin:0 0 16px;font:700 20px/1.3 ${FONT};color:#0b1324">${escapeHtml(parts.second.title)}</h2>
        ${parts.second.body.map((t) => p(t, '#0b1324')).join('')}
        ${parts.second.quote ? quoteBlock(parts.second.quote) : ''}
        ${parts.second.after.map((t) => p(t, '#586174', 14)).join('')}
      </div>`
    : '';
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(parts.subject)}</title>
<style>@font-face{font-family:'Bricolage Grotesque';font-weight:200 800;src:url(data:font/woff2;base64,${BRAND_FONT}) format('woff2')}</style></head>
<body style="margin:0;padding:0;background:#ffffff">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff"><tr><td align="center" style="padding:32px 20px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
    <tr><td style="padding:0 0 28px">
      <!-- The logo is drawn with HTML, so the e-mail loads nothing from the web.
           (Gmail and Outlook do not show SVG in e-mails.) -->
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td width="30" height="30" align="center" valign="middle" style="width:30px;height:30px;background:#0d9488;border-radius:8px;font:700 19px/30px ${FONT};color:#ffffff">&#8593;</td>
        <td style="padding-left:10px;font:700 19px/1 ${DISPLAY};color:#0b1324;letter-spacing:-.02em">freepages<span style="font-weight:500;color:#687083">.dev</span></td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:0 0 8px">
      <h1 style="margin:0 0 18px;font:700 24px/1.25 ${FONT};color:#0b1324;letter-spacing:-.02em">${escapeHtml(parts.title)}</h1>
      ${p(parts.greeting, '#0b1324')}
      ${parts.body.map((t) => p(t, '#0b1324')).join('')}
      ${quote}
      ${button}
      ${parts.after.map((t) => p(t, '#586174', 14)).join('')}
      ${second}
    </td></tr>
    <tr><td style="padding:20px 0 0;border-top:1px solid #e3e7ee;font:12px/1.6 ${FONT};color:#687083">${escapeHtml(parts.footer)}<br><a href="${escapeHtml(config.PUBLIC_URL)}" style="color:#586174">${escapeHtml(config.PUBLIC_URL.replace(/^https?:\/\//, ''))}</a></td></tr>
  </table>
</td></tr></table>
</body></html>`;
}

// One language of an e-mail.
function parts(lang, kind, params) {
  const all = TEMPLATES[lang] || TEMPLATES.cs;
  const tpl = all[kind];
  const fill = (s) => s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));
  return {
    subject: fill(tpl.subject),
    title: fill(tpl.title),
    greeting: all.greeting,
    body: tpl.body.map(fill),
    after: (tpl.after || []).map(fill),
    button: tpl.button && fill(tpl.button),
    href: tpl.buttonHref ? fill(tpl.buttonHref) : params.link,
    danger: tpl.danger,
    quote: tpl.quote && String(params[tpl.quote.param] ?? '').trim() ? { label: tpl.quote.label, text: String(params[tpl.quote.param]) } : null,
    footer: all.footer,
  };
}

/**
 * The e-mail `kind` in `lang`. With `paramsEn`, the English version follows
 * the Czech one in the same e-mail (measures, which must be understood
 * whatever language the owner uses).
 */
function render(lang, kind, params, paramsEn = null) {
  const first = parts(paramsEn ? 'cs' : lang, kind, params);
  const en = paramsEn && parts('en', kind, paramsEn);
  if (en) {
    first.subject = `${first.subject} / ${en.subject}`;
    first.second = { title: en.title, body: en.body, quote: en.quote, after: [...(en.button ? [`${en.button}: ${en.href}`] : []), ...en.after] };
  }
  const block = (x) => [...x.body, ...(x.quote ? [`${x.quote.label}:\n${x.quote.text}`] : [])];
  const text = [
    first.greeting,
    ...block(first),
    ...(first.button ? [`${first.button}: ${first.href}`] : []),
    ...first.after,
    ...(en ? [`--- ${en.title} ---`, ...block(en), ...first.second.after] : []),
    `freepages.dev, ${config.PUBLIC_URL}`,
  ].join('\n\n');
  return { subject: first.subject, text, html: htmlEmail(lang === 'en' && !en ? 'en' : 'cs', first, first.body[0]) };
}

/**
 * The parameters of a measure e-mail (kind 'measure'), Czech and English:
 * `measure` is a key of MEASURES, `automated` as in automationText and
 * `reason` the statement of reasons, { cs, en } (either may be empty: the
 * other one stands in for it).
 */
function measureParams({ measure, params = {}, automated = false, reason }) {
  const cs = String(reason?.cs || '').trim() || String(reason?.en || '').trim();
  const en = String(reason?.en || '').trim() || cs;
  const one = (lang, text) => ({
    measure: measureText(lang, measure, params),
    automation: automationText(lang, automated),
    reason: text,
    contact: config.ABUSE_EMAIL,
    terms: `${config.PUBLIC_URL}/${lang === 'en' ? 'terms' : 'podminky'}`,
  });
  return { lang: 'cs', params: one('cs', cs), paramsEn: one('en', en) };
}

/* ---------- sending, with a queue ----------
   Every e-mail is stored in the emails table first. It goes out right away
   when Resend takes it; when Resend is over its limits or unreachable, it
   waits in the queue and is tried again (queueTick). */

// E-mails with a sign-in or confirmation link: their text is not kept once
// sent, and they are not worth sending after the link ran out.
const LINK_KINDS = new Set(['login', 'register', 'publish', 'deleteAccount', 'oauth', 'oauthRegister']);
const lifetime = (kind, params) =>
  !LINK_KINDS.has(kind) ? 3 * 24 * 3600_000
    : params.minutes ? params.minutes * 60_000
      : params.hours ? params.hours * 3600_000
        : config.LINK_MINUTES * 60_000;
const at = (ms) => new Date(Date.now() + ms).toISOString();
// Resend's daily quota renews at midnight UTC.
const tomorrow = () => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 10)).toISOString();
};
// Out of e-mails for the day or month: nothing is tried before this.
let pausedUntil = '';

async function resend(path, payload, headers = {}) {
  const res = await fetch(`${config.RESEND_API_URL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.RESEND_API_KEY}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Resend responded ${res.status}: ${body.message || ''}`);
    err.status = res.status;
    err.code = body.name || '';
    throw err;
  }
  return body;
}

// When to try a failed e-mail again, or null when trying again cannot help
// (a bad address, a refused sender).
function retryAt(err, attempts) {
  if (err.code === 'daily_quota_exceeded') return { at: tomorrow(), pause: true };
  if (err.code === 'monthly_quota_exceeded') return { at: at(6 * 3600_000), pause: true };
  if (err.status === 429) return { at: at(2000 * 2 ** Math.min(attempts, 5)) };
  if (!err.status || err.status >= 500) return { at: at(Math.min(3600_000, 60_000 * 2 ** Math.min(attempts, 6))) };
  return null;
}

const keepText = (row) => !LINK_KINDS.has(row.kind);
function finish(row, status, error = null) {
  run(
    `UPDATE emails SET status = ?, error = ?, next_at = NULL, sent_at = ?,
       body_text = CASE WHEN ? THEN body_text END, body_html = CASE WHEN ? THEN body_html END WHERE id = ?`,
    status, error, status === 'sent' ? now() : null, keepText(row) ? 1 : 0, keepText(row) ? 1 : 0, row.id,
  );
}

// Tries to send one stored e-mail: 'sent', 'queued' (tried again later) or
// throws for good (status failed).
async function deliver(row) {
  run('UPDATE emails SET attempts = attempts + 1 WHERE id = ?', row.id);
  try {
    await resend('/emails', { from: config.MAIL_FROM, to: [row.to_addr], reply_to: config.ABUSE_EMAIL, subject: row.subject, text: row.body_text, html: row.body_html });
  } catch (err) {
    const retry = retryAt(err, row.attempts);
    const error = String(err.code || err.message).slice(0, 300);
    if (retry && retry.at < row.expires_at) {
      if (retry.pause) pausedUntil = retry.at;
      run('UPDATE emails SET next_at = ?, error = ? WHERE id = ?', retry.at, error, row.id);
      console.error(`[mail] ${row.kind} e-mail ${row.id} waits until ${retry.at}: ${err.message}`);
      return 'queued';
    }
    finish(row, retry ? 'expired' : 'failed', error);
    throw err;
  }
  finish(row, 'sent');
  return 'sent';
}

/**
 * Sends an e-mail (see render). Resolves with 'sent' or 'queued' (Resend is
 * over its limits or unreachable: it goes out later); rejects when it cannot
 * be sent at all.
 */
async function send({ to, lang = 'cs', kind, params = {}, paramsEn = null, userId = null }) {
  const message = { to, kind, lang, ...render(lang, kind, params, paramsEn) };
  const store = (status, error = null) =>
    Number(run(
      `INSERT INTO emails (to_addr, user_id, kind, subject, body_text, body_html, status, error, created_at, next_at, expires_at, sent_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      to, userId, kind, message.subject,
      status === 'queued' || !LINK_KINDS.has(kind) ? message.text : null,
      status === 'queued' || !LINK_KINDS.has(kind) ? message.html : null,
      status, error, now(), status === 'queued' ? at(60_000) : null, at(lifetime(kind, params)), status === 'sent' ? now() : null,
    ).lastInsertRowid);
  if (!config.RESEND_API_KEY) {
    if (config.MAIL_DEV_OUTBOX) {
      outbox.push({ ...message, params, paramsEn, at: new Date().toISOString() });
    } else if (config.SECURE_COOKIE) {
      // Production without e-mail: never put addresses or working links in the log.
      console.error(`[mail] RESEND_API_KEY is not set, a "${kind}" e-mail was not sent`);
      store('failed', 'RESEND_API_KEY is not set');
      return 'failed';
    } else {
      console.log(`[mail] ${kind} → ${to}: ${params.link || ''}`);
    }
    store('sent');
    return 'sent';
  }
  const id = store('queued');
  // While the quota is used up, it only joins the queue.
  if (pausedUntil > now()) {
    run('UPDATE emails SET next_at = ? WHERE id = ?', pausedUntil, id);
    return 'queued';
  }
  return deliver(one('SELECT * FROM emails WHERE id = ?', id));
}

/** Tries the queued e-mails whose time has come, oldest first. */
let tick = null;
function queueTick() {
  if (tick) return tick;
  tick = (async () => {
    const t = now();
    // A link that ran out while waiting is not sent any more.
    for (const row of all("SELECT id, kind FROM emails WHERE status = 'queued' AND expires_at < ?", t)) finish(row, 'expired', 'expired');
    if (!config.RESEND_API_KEY || pausedUntil > t) return;
    for (const row of all("SELECT * FROM emails WHERE status = 'queued' AND next_at <= ? ORDER BY id LIMIT 50", t)) {
      if (pausedUntil > now()) break;
      await deliver(row).catch(() => {});
      // Resend takes a few requests a second.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  })()
    .catch((err) => console.error('mail queue failed:', err))
    .finally(() => (tick = null));
  return tick;
}

/** Tries a queued or failed e-mail again now (from the admin panel). */
async function retry(id) {
  const row = one('SELECT * FROM emails WHERE id = ?', id);
  if (!row || !['queued', 'failed'].includes(row.status) || !row.body_html) return null;
  const paused = pausedUntil;
  pausedUntil = '';
  run("UPDATE emails SET status = 'queued', next_at = ?, expires_at = MAX(expires_at, ?) WHERE id = ?", at(60_000), at(3600_000), id);
  if (!config.RESEND_API_KEY) {
    finish(row, 'sent');
    return 'sent';
  }
  const result = await deliver(one('SELECT * FROM emails WHERE id = ?', id)).catch(() => 'failed');
  // It went out: the quota is not used up after all, so what waited for it goes too.
  if (result === 'sent' && paused) {
    run("UPDATE emails SET next_at = ? WHERE status = 'queued' AND next_at = ?", now(), paused);
    queueTick();
  }
  return result;
}

function initQueue() {
  queueTick();
  setInterval(queueTick, config.MAIL_QUEUE_SECONDS * 1000).unref();
}

/* ---------- the admin's list of e-mails ---------- */

function publicEmail(row) {
  return {
    id: row.id, to: row.to_addr, userId: row.user_id, kind: row.kind, subject: row.subject, status: row.status,
    attempts: row.attempts, error: row.error, createdAt: row.created_at, nextAt: row.next_at, sentAt: row.sent_at,
    // Whether the text can be shown (not for sign-in links once sent).
    viewable: Boolean(row.body_html || row.announcement_id),
  };
}

function listPage({ q = '', status = 'all', cursor = null, limit = 50 } = {}) {
  const { decodeCursor, encodeCursor, likeContains, pageSize } = require('./db');
  const where = ['1 = 1'];
  const args = [];
  if (status === 'queued') where.push("status = 'queued'");
  else if (status === 'failed') where.push("status IN ('failed', 'expired')");
  const term = String(q || '').trim().toLowerCase();
  if (term) {
    const like = likeContains(term);
    where.push("(lower(to_addr) LIKE ? ESCAPE '\\' OR lower(subject) LIKE ? ESCAPE '\\')");
    args.push(like, like);
  }
  const filter = where.join(' AND ');
  const before = decodeCursor(cursor);
  const size = pageSize(limit);
  const rows = all(
    `SELECT id, to_addr, user_id, kind, subject, status, attempts, error, created_at, next_at, sent_at, announcement_id, body_html IS NOT NULL AS body_html
     FROM emails WHERE ${filter} ${before ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
    ...args, ...(before ? [before] : []), size + 1,
  );
  const page = rows.slice(0, size);
  return {
    items: page.map(publicEmail),
    next: rows.length > size ? encodeCursor(page.at(-1).id) : null,
    total: one(`SELECT COUNT(*) AS n FROM emails WHERE ${filter}`, ...args).n,
    queued: one("SELECT COUNT(*) AS n FROM emails WHERE status = 'queued'").n,
    failed: one("SELECT COUNT(*) AS n FROM emails WHERE status IN ('failed', 'expired') AND created_at > ?", at(-7 * 24 * 3600_000)).n,
    pausedUntil: pausedUntil > now() ? pausedUntil : null,
  };
}

/** The HTML of a stored e-mail, for the admin to look at, or null. */
function emailHtml(id) {
  const row = one('SELECT body_html, announcement_id FROM emails WHERE id = ?', id);
  if (row?.body_html) return row.body_html;
  const a = row?.announcement_id && one('SELECT * FROM announcements WHERE id = ?', row.announcement_id);
  return a ? renderAnnouncement(a).html : null;
}

/** Records e-mails sent in a batch (announcements), without their text. */
function recordBatch(messages, { announcementId, failed = new Map() }) {
  const t = now();
  for (const [i, m] of messages.entries()) {
    run(
      'INSERT INTO emails (to_addr, user_id, kind, subject, announcement_id, status, attempts, error, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
      m.to, m.userId ?? null, m.kind, m.subject, announcementId, failed.has(i) ? 'failed' : 'sent', failed.has(i) ? String(failed.get(i)).slice(0, 300) : null, t, failed.has(i) ? null : t,
    );
  }
}

/** Old entries go after RETENTION_DAYS; a purged account's ones with it. */
function cleanup() {
  run("DELETE FROM emails WHERE created_at < ? AND status != 'queued'", at(-config.RETENTION_DAYS * 24 * 3600_000));
}

/**
 * An announcement to every account (see announce.js), Czech first and the
 * English version below it. `a` has kind ('terms' or 'notice'), subjects,
 * texts, effective_on and link.
 */
function renderAnnouncement(a) {
  const date = (lang) =>
    a.effective_on ? new Date(`${a.effective_on}T12:00:00Z`).toLocaleDateString(lang === 'en' ? 'en-GB' : 'cs-CZ', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
  const paragraphs = (text) => String(text || '').split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
  const terms = a.kind === 'terms';
  // A terms change links to its version; the history of changes is under it.
  const link = a.link || (terms ? `${config.PUBLIC_URL}/podminky/${a.effective_on}` : '');
  const changes = `${config.PUBLIC_URL}/podminky/zmeny`;
  const cs = terms
    ? {
        intro: [`Od ${date('cs')} platí nové podmínky použití služby freepages.dev.`],
        label: 'Co se mění',
        button: 'Přečíst nové podmínky',
        after: [`Všechny verze podmínek a jejich změny: ${changes}`, `Se změnou nemusíte souhlasit: do ${date('cs')} můžete smlouvu vypovědět smazáním účtu nebo e-mailem na ${config.ABUSE_EMAIL}. Pokud tak neučiníte, platí pro vás od tohoto dne nová verze.`],
      }
    : { intro: [], button: 'Více informací', after: [] };
  const en = terms
    ? {
        intro: `The new freepages.dev terms of use apply from ${date('en')}.`,
        label: 'What changes',
        button: `Read the new terms: ${link}\nEvery version and its changes: ${changes}`,
        after: `You do not have to accept the change: until ${date('en')} you can end the contract by deleting your account or by e-mail to ${config.ABUSE_EMAIL}. Otherwise the new version applies to you from that day.`,
      }
    : { intro: '', button: link ? `More information: ${link}` : '', after: '' };
  const second = {
    title: a.subject_en,
    body: terms ? [en.intro] : paragraphs(a.text_en),
    quote: terms ? { label: en.label, text: a.text_en } : null,
    after: [en.button, en.after].filter(Boolean),
  };
  const parts = {
    subject: a.subject_cs === a.subject_en ? a.subject_cs : `${a.subject_cs} / ${a.subject_en}`,
    title: a.subject_cs,
    greeting: TEMPLATES.cs.greeting,
    body: terms ? cs.intro : paragraphs(a.text_cs),
    quote: terms ? { label: cs.label, text: a.text_cs } : null,
    button: link ? cs.button : null,
    href: link,
    after: cs.after,
    second,
    footer: TEMPLATES.cs.footer,
  };
  const text = [
    parts.greeting,
    ...parts.body,
    ...(parts.quote ? [`${parts.quote.label}:\n${parts.quote.text}`] : []),
    ...(parts.button ? [`${parts.button}: ${parts.href}`] : []),
    ...parts.after,
    `--- ${second.title} ---`,
    ...second.body,
    ...(second.quote ? [`${second.quote.label}:\n${second.quote.text}`] : []),
    ...second.after,
    `freepages.dev, ${config.PUBLIC_URL}`,
  ].join('\n\n');
  return { subject: parts.subject, text, html: htmlEmail('cs', parts, parts.body[0] || parts.quote?.text || '') };
}

/**
 * Sends up to 100 e-mails in one request (Resend's batch API). Each message
 * is { to, kind, subject, text, html }. Returns the indexes that failed,
 * with why; throws on errors that stop the whole batch (err.code is
 * Resend's error name, e.g. daily_quota_exceeded or rate_limit_exceeded).
 * `key` makes a retried request safe: Resend sends it only once.
 */
async function sendBatch(messages, { key } = {}) {
  if (!config.RESEND_API_KEY) {
    if (config.MAIL_DEV_OUTBOX) for (const m of messages) outbox.push({ ...m, lang: 'cs', params: {}, at: new Date().toISOString() });
    else console.log(`[mail] ${messages.length} × ${messages[0]?.kind} not sent (RESEND_API_KEY is not set)`);
    return [];
  }
  const body = await resend(
    '/emails/batch',
    messages.map((m) => ({ from: config.MAIL_FROM, to: [m.to], reply_to: config.ABUSE_EMAIL, subject: m.subject, text: m.text, html: m.html })),
    // One bad address does not stop the others.
    { 'x-batch-validation': 'permissive', ...(key ? { 'Idempotency-Key': key } : {}) },
  );
  return Array.isArray(body.errors) ? body.errors : [];
}

module.exports = { automationText, measureParams, send, sendBatch, renderAnnouncement, outbox, measureText, render, initQueue, queueTick, retry, listPage, emailHtml, recordBatch, cleanup, LINK_KINDS };
