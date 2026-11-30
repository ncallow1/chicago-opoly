'use strict';
/* Shared helpers for the UI browser tests (Playwright + Google Chrome).
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/ui-shots.js
 * - serves the project folder with python3 -m http.server on a random port
 * - Google Fonts can't be reached from the sandbox: when local Oswald files are available (UI_FONT_DIR, default
 *   /tmp/uifonts/oswald/package/files from `npm pack @fontsource/oswald`) requests to fonts.googleapis.com /
 *   fonts.gstatic.com are answered with them so screenshots match production; otherwise they are aborted
 *   (fallback fonts) — never a hard failure.
 * - collects console errors / page errors per page. */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const FONT_DIR = process.env.UI_FONT_DIR || '/tmp/uifonts/oswald/package/files';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startServer() {
  const port = 8000 + Math.floor(Math.random() * 1000);
  const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
  const base = 'http://127.0.0.1:' + port + '/';
  for (let i = 0; i < 60; i++) {
    const ok = await new Promise((res) => {
      const req = http.get(base + 'index.html', (r) => { r.resume(); res(r.statusCode === 200); });
      req.on('error', () => res(false));
      req.setTimeout(500, () => { req.destroy(); res(false); });
    });
    if (ok) return { base, port, stop: () => { try { proc.kill(); } catch (e) { /* ignore */ } } };
    await sleep(100);
  }
  proc.kill();
  throw new Error('static server did not start on port ' + port);
}

function fontCss() {
  const faces = [];
  for (const w of [500, 600, 700]) {
    const f = path.join(FONT_DIR, 'oswald-latin-' + w + '-normal.woff2');
    if (fs.existsSync(f)) faces.push("@font-face{font-family:'Oswald';font-style:normal;font-weight:" + w + ";font-display:swap;src:url(https://fonts.gstatic.com/local/oswald-" + w + ".woff2) format('woff2');}");
  }
  return faces.join('\n');
}

async function launch() {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--disable-gpu', '--font-render-hinting=none'] });
  return browser;
}

// New page with font routing + error collection. opts: { width, height, theme: 'light'|'dark', reduced }
async function newPage(browser, opts) {
  opts = opts || {};
  const context = await browser.newContext({
    viewport: { width: opts.width || 1366, height: opts.height || 768 },
    deviceScaleFactor: opts.dpr || 1,
    colorScheme: opts.colorScheme || 'light',
    reducedMotion: opts.reduced ? 'reduce' : 'no-preference'
  });
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.stack || e)));
  page.on('requestfailed', (r) => { if (!/fonts\.(googleapis|gstatic)\.com/.test(r.url())) errors.push('requestfailed: ' + r.url()); });
  page.on('response', (r) => { if (r.status() >= 400) errors.push('http ' + r.status() + ': ' + r.url()); });
  const css = fontCss();
  await page.route(/fonts\.googleapis\.com/, (route) => css ? route.fulfill({ status: 200, contentType: 'text/css', body: css }) : route.abort());
  await page.route(/fonts\.gstatic\.com/, (route) => {
    const m = /oswald-(\d+)\.woff2/.exec(route.request().url());
    const f = m && path.join(FONT_DIR, 'oswald-latin-' + m[1] + '-normal.woff2');
    if (f && fs.existsSync(f)) return route.fulfill({ status: 200, contentType: 'font/woff2', body: fs.readFileSync(f) });
    return route.abort();
  });
  if (opts.theme) {
    await page.addInitScript((t) => {
      const set = () => { if (!document.documentElement) return false; document.documentElement.setAttribute('data-theme', t); return true; };
      if (!set()) new MutationObserver((m, o) => { if (set()) o.disconnect(); }).observe(document, { childList: true });
    }, opts.theme);
  }
  page.errors = errors;
  page.ctxRef = context;
  return page;
}

module.exports = { startServer, launch, newPage, sleep, ROOT };
