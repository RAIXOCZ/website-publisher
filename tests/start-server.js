'use strict';

// Starts the app on a fresh, throwaway data directory (used by playwright.config.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-test-'));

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
        const answer = /casino/i.test(text)
          ? { verdict: 'spam', reason: 'Stránka propaguje online kasino.', promoted: 'win.example' }
          : /maybe/i.test(text)
            ? { verdict: 'unsure', reason: 'Není jasné, k čemu web slouží.', promoted: '' }
            : { verdict: 'legit', reason: 'Běžný osobní web.', promoted: '' };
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

require('../src/server.js');
