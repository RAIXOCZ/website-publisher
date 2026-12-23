'use strict';

// What search engines and link previews see: per-page titles and
// descriptions in Czech and English, canonical URLs, hreflang alternates,
// Open Graph / Twitter cards, structured data, favicons, robots.txt and the
// sitemap. Each page exists as /page?lang=cs and /page?lang=en; the bare
// /page picks the language from the browser (x-default).
const config = require('./config');
const sites = require('./sites');

const LANGS = ['cs', 'en'];
const exampleHost = (name) => sites.siteUrl(name).replace(/^https?:\/\//, '').replace(/\/$/, '');

const PAGES = {
  'index.html': {
    path: '/',
    cs: {
      title: 'freepages.dev: hosting statických webů zdarma',
      description: () =>
        `Hosting statických webů zdarma: přetáhněte složku a web běží na ${exampleHost('muj-web')} s HTTPS. Náhledy, úpravy v prohlížeči, API a MCP server pro AI asistenty.`,
    },
    en: {
      title: 'freepages.dev: free static website hosting in one drop',
      description: () =>
        `Free static website hosting: drop a folder and your site runs at ${exampleHost('my-site')} with HTTPS. Previews, in-browser editing, an API and an MCP server for AI assistants.`,
    },
    structuredData: true,
  },
  'docs.html': {
    path: '/docs',
    cs: {
      title: 'Návod k freepages.dev',
      description: () => 'Jak zveřejnit statický web na freepages.dev: co má složka obsahovat, nahrání .zip, úpravy a náhledy webu, nahrávání přes curl s API tokenem a pravidla pro názvy.',
    },
    en: {
      title: 'freepages.dev guide',
      description: () => 'How to publish a static website on freepages.dev: what the folder should contain, .zip uploads, editing and previews, uploading with curl and an API token, and name rules.',
    },
  },
  'terms.html': {
    path: '/podminky',
    cs: { title: 'Podmínky použití freepages.dev', description: () => 'Podmínky použití služby freepages.dev pro bezplatné zveřejňování statických webů.' },
    en: { title: 'freepages.dev terms of use', description: () => 'Terms of use of freepages.dev, the free static website publishing service.' },
  },
  'report.html': {
    path: '/nahlasit',
    cs: { title: 'Nahlásit nezákonný obsah | freepages.dev', description: () => 'Nahlaste phishing, podvod, malware nebo jiný nezákonný obsah na webech zveřejněných přes freepages.dev.' },
    en: { title: 'Report illegal content | freepages.dev', description: () => 'Report phishing, fraud, malware or other illegal content on sites published with freepages.dev.' },
  },
  'privacy.html': {
    path: '/soukromi',
    cs: {
      title: 'Zásady ochrany osobních údajů freepages.dev',
      description: () => 'Jak freepages.dev zpracovává osobní údaje: účty, historie aktivit, doba uchování, příjemci a vaše práva podle GDPR.',
    },
    en: {
      title: 'freepages.dev privacy policy',
      description: () => 'How freepages.dev processes personal data: accounts, activity history, retention, recipients and your rights under the GDPR.',
    },
  },
};

// Pages that must never show up in search results.
const PRIVATE = new Set(['account.html', 'admin.html', 'confirm.html', 'oauth.html']);

const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const url = (path, lang) => `${config.PUBLIC_URL}${path}${lang ? `?lang=${lang}` : ''}`;

const ICONS = [
  '<link rel="icon" href="/favicon.ico" sizes="32x32">',
  '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
  '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
  '<link rel="manifest" href="/site.webmanifest">',
  '<meta name="theme-color" content="#0d9488">',
];

const FEATURES = {
  cs: ['Zveřejnění statického webu přetažením složky', 'Vlastní subdoména s HTTPS', 'Náhled před zveřejněním', 'Úpravy souborů v prohlížeči', 'Nahrávání přes HTTP API a curl', 'MCP server pro AI asistenty'],
  en: ['Publish a static website by dropping a folder', 'Own subdomain with HTTPS', 'Preview before publishing', 'Edit files in the browser', 'Uploads via HTTP API and curl', 'MCP server for AI assistants'],
};

const stripTags = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

// The questions and answers of the page's FAQ in `lang`, as shown on the page.
function faq(html, lang) {
  const start = html.indexOf(`id="faq-${lang}"`);
  if (start < 0) return [];
  const section = html.slice(start, html.indexOf('</section>', start));
  return [...section.matchAll(/<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/g)].map(([, q, a]) => ({ q: stripTags(q), a: stripTags(a) }));
}

function structuredData(lang, description, html) {
  const data = [
    {
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: 'freepages.dev',
      url: `${config.PUBLIC_URL}/`,
      description,
      inLanguage: LANGS,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any (web browser)',
      image: `${config.PUBLIC_URL}/og-${lang}.png`,
      featureList: FEATURES[lang],
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'EUR' },
      creator: { '@type': 'Person', name: 'Martin Balcar', url: 'https://martin-balcar.cz' },
    },
  ];
  const questions = faq(html, lang);
  if (questions.length) {
    data.push({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      inLanguage: lang,
      mainEntity: questions.map(({ q, a }) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
    });
  }
  return data.map((d) => `<script type="application/ld+json">${JSON.stringify(d).replace(/</g, '\\u003c')}</script>`).join('\n  ');
}

/**
 * Fills in a page template for one request. `lang` is the language the
 * page is rendered in (asked for with ?lang=… or guessed from the browser).
 */
function render(name, html, { lang }) {
  const page = PAGES[name];
  const tags = [...ICONS];
  if (PRIVATE.has(name) || !page) {
    if (!/name="robots"/.test(html)) tags.unshift('<meta name="robots" content="noindex">');
  } else {
    const meta = page[lang];
    const description = meta.description();
    // The bare address shows one of the language versions, so it names that
    // version as the original: otherwise search engines see the same page
    // twice (/docs and /docs?lang=en) and report duplicates.
    const canonical = url(page.path, lang);
    html = html.replace(/(<title[^>]*>)[^<]*(<\/title>)/, (_, open, close) => `${open}${escape(meta.title)}${close}`);
    tags.unshift(
      `<meta name="description" content="${escape(description)}">`,
      `<link rel="canonical" href="${canonical}">`,
      ...LANGS.map((l) => `<link rel="alternate" hreflang="${l}" href="${url(page.path, l)}">`),
      `<link rel="alternate" hreflang="x-default" href="${url(page.path)}">`,
      '<meta property="og:type" content="website">',
      '<meta property="og:site_name" content="freepages.dev">',
      `<meta property="og:title" content="${escape(meta.title)}">`,
      `<meta property="og:description" content="${escape(description)}">`,
      `<meta property="og:url" content="${canonical}">`,
      `<meta property="og:image" content="${config.PUBLIC_URL}/og-${lang}.png">`,
      '<meta property="og:image:width" content="1200">',
      '<meta property="og:image:height" content="630">',
      `<meta property="og:image:alt" content="${escape(PAGES['index.html'][lang].title)}">`,
      `<meta property="og:locale" content="${lang === 'cs' ? 'cs_CZ' : 'en_US'}">`,
      `<meta property="og:locale:alternate" content="${lang === 'cs' ? 'en_US' : 'cs_CZ'}">`,
      '<meta name="twitter:card" content="summary_large_image">',
    );
    if (page.structuredData) tags.push(structuredData(lang, description, html));
  }
  return html
    .replace(/<html lang="[^"]*">/, `<html lang="${lang}">`)
    .replace('</head>', `  ${tags.join('\n  ')}\n</head>`);
}

function robots() {
  return [
    'User-agent: *',
    // The pages read their settings from here; renderers must be able to fetch it.
    'Allow: /api/config',
    'Disallow: /ucet',
    'Disallow: /account',
    'Disallow: /email/',
    'Disallow: /api/',
    'Disallow: /mcp',
    '',
    `Sitemap: ${config.PUBLIC_URL}/sitemap.xml`,
    '',
  ].join('\n');
}

function sitemap() {
  const entries = [];
  for (const page of Object.values(PAGES)) {
    const links = [
      ...LANGS.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${url(page.path, l)}"/>`),
      `<xhtml:link rel="alternate" hreflang="x-default" href="${url(page.path)}"/>`,
    ].join('');
    // Only the language versions: the bare address is not a page of its own.
    for (const lang of LANGS) entries.push(`<url><loc>${escape(url(page.path, lang))}</loc>${links}</url>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.join('\n')}
</urlset>
`;
}

function manifest() {
  return {
    name: 'freepages.dev',
    short_name: 'freepages.dev',
    description: PAGES['index.html'].en.description(),
    start_url: '/',
    scope: '/',
    display: 'browser',
    theme_color: '#0d9488',
    background_color: '#f5f5f7',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  };
}

// Files served at the root of the publisher's own host.
const ROOT_FILES = [
  'favicon.ico',
  'favicon.svg',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png',
  'icon-maskable-512.png',
  'og-cs.png',
  'og-en.png',
];

module.exports = { LANGS, PRIVATE, render, robots, sitemap, manifest, ROOT_FILES };
