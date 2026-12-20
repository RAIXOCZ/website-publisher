'use strict';

// Starts the app on a fresh, throwaway data directory (used by playwright.config.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-test-'));

// Terms versions that do not depend on today's date: an old one, the one
// in force and one that applies in 2099 (the real text under each date).
{
  const dir = path.join(process.env.DATA_DIR, 'terms');
  fs.mkdirSync(dir);
  const real = fs.readFileSync(path.join(__dirname, '..', 'terms', '2026-10-21.html'), 'utf8');
  const versions = [['2020-01-01', '1. 1. 2020', '1 January 2020'], ['2021-01-01', '1. 1. 2021', '1 January 2021'], ['2099-01-01', '1. 1. 2099', '1 January 2099']];
  for (const [day, cs, en] of versions) {
    fs.writeFileSync(path.join(dir, `${day}.html`), real.replace(/Platné od [^<]*/, `Platné od ${cs}`).replace(/Effective from [^<]*/, `Effective from ${en}`));
  }
  fs.writeFileSync(path.join(dir, 'versions.json'), JSON.stringify(versions.map(([effective]) => ({
    effective,
    changes: { cs: [`Změna ${effective}.`, 'Druhá změna.'], en: [`Change ${effective}.`, 'Second change.'] },
  }))));
  process.env.TERMS_DIR = dir;
}

// The whitelisted test server: same as adding the IPs in the admin panel.
for (const ip of (process.env.TEST_WHITELIST || '').split(',').filter(Boolean)) {
  require('../src/db').open();
  require('../src/accounts').addWhitelist(ip, 'tests');
}

// The Turnstile test server checks tokens against this stand-in for
// Cloudflare's siteverify: only "pass-token" with the right secret passes.
if (process.env.TEST_TURNSTILE_PORT) {
  const http = require('http');
  http
    .createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const { secret, response } = JSON.parse(body || '{}');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: secret === process.env.TURNSTILE_SECRET_KEY && response === 'pass-token' }));
      });
    })
    .listen(Number(process.env.TEST_TURNSTILE_PORT));
}

// A stand-in for the Anthropic API (Claude reviewing sites): a site that
// mentions a casino is spam, one that says "maybe" is unsure, the rest is
// fine. GET /requests returns what it was sent.
if (process.env.TEST_ANTHROPIC_PORT) {
  const http = require('http');
  const seen = [];
  http
    .createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET') return res.end(JSON.stringify(seen));
        const json = JSON.parse(body || '{}');
        seen.push({ path: req.url, headers: req.headers, body: json });
        const text = JSON.stringify(json.messages);
        // "nocategory": spam without one of the prepared reasons.
        const answer = /nocategory/i.test(text)
          ? { verdict: 'spam', category: 'none', reason: 'Divný web.', promoted: '' }
          : /casino/i.test(text)
            ? { verdict: 'spam', category: 'promotion', reason: 'Stránka propaguje online kasino.', promoted: 'win.example' }
            : /maybe/i.test(text)
              ? { verdict: 'unsure', category: 'none', reason: 'Není jasné, k čemu web slouží.', promoted: '' }
              : { verdict: 'legit', category: 'none', reason: 'Běžný osobní web.', promoted: '' };
        res.end(JSON.stringify({
          id: 'msg_test', type: 'message', role: 'assistant', model: json.model,
          content: [{ type: 'text', text: JSON.stringify(answer) }],
          stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 20 },
        }));
      });
    })
    .listen(Number(process.env.TEST_ANTHROPIC_PORT));
}

// A stand-in for Resend: it keeps what it receives (GET /sent) and can be
// told to refuse the next requests (POST /fail with { times, status, name }).
if (process.env.TEST_RESEND_PORT) {
  const http = require('http');
  const sent = [];
  let fail = { times: 0 };
  http
    .createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.method === 'GET' && req.url === '/sent') return res.end(JSON.stringify(sent));
        if (req.url === '/fail') {
          fail = JSON.parse(body);
          return res.end('{}');
        }
        if (fail.times > 0) {
          fail.times -= 1;
          res.statusCode = fail.status;
          return res.end(JSON.stringify({ name: fail.name, message: 'refused by the test' }));
        }
        const messages = req.url === '/emails/batch' ? JSON.parse(body) : [JSON.parse(body)];
        sent.push(...messages);
        res.end(JSON.stringify(req.url === '/emails/batch' ? { data: messages.map(() => ({ id: 'x' })) } : { id: 'x' }));
      });
    })
    .listen(Number(process.env.TEST_RESEND_PORT));
}

require('../src/server.js');
