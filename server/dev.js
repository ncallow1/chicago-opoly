#!/usr/bin/env node
'use strict';
/* Local dev server: serves the static site from the project root and mounts the same API handlers as the
 * Vercel functions, backed by an in-memory store (no Redis needed). No dependencies.
 *
 *   node server/dev.js [--port 8790] [--host 127.0.0.1] [--idle-ms 60000] [--left-ms 3000] [--away-ms 30000]
 *                      [--bot-ms 650] [--fast-ms 250] [--no-rate-limit] [--upstash]
 *
 * --idle-ms etc. shorten the server pacing for tests (also read from WCT_IDLE_MS / WCT_LEFT_MS / WCT_BOT_MS /
 * WCT_FAST_MS / WCT_AWAY_MS). Poll tokens use a random per-process key unless WCT_POLL_KEY is set. --upstash uses the real Redis from KV_REST_API_URL/KV_REST_API_TOKEN instead of memory.
 * Production (Vercel) never reads these overrides. */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createHandlers } = require('./lib/http');
const { MemoryStore, UpstashStore, configFromEnv } = require('./lib/store');

const ROOT = path.resolve(__dirname, '..');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }); res.end(); return; }
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { res.writeHead(400); res.end(); return; }
  if (p.endsWith('/')) p += 'index.html';
  const file = path.normalize(path.join(ROOT, p));
  const rel = path.relative(ROOT, file);
  const blocked = rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep).some(function (seg) { return seg.startsWith('.') || seg === 'node_modules'; });
  if (blocked) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}

// opts: { store?, now?, timing?, noRateLimit?, lockWaitMs? }  -> http.Server (not listening yet); server.store / .api
function createDevServer(opts) {
  opts = opts || {};
  const store = opts.store || new MemoryStore({ now: opts.now });
  const key = opts.pollKey || (String(process.env.WCT_POLL_KEY || '').length >= 16 ? process.env.WCT_POLL_KEY : crypto.randomBytes(32));
  const api = createHandlers(Object.assign({}, opts, { store: store, pollKey: key }));
  const routes = { '/api/health': api.health, '/api/open': api.open, '/api/room': api.room };
  const server = http.createServer(function (req, res) {
    const pathname = String(req.url || '/').split('?')[0];
    const fn = routes[pathname] || routes[pathname.replace(/\.js$/, '')];
    if (fn) { fn(req, res); return; }
    serveStatic(req, res, pathname);
  });
  server.store = store;
  server.api = api;
  return server;
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}
function timingFrom(argv, env) {
  const t = {};
  [['--idle-ms', 'WCT_IDLE_MS', 'idleMs'], ['--left-ms', 'WCT_LEFT_MS', 'leftMs'], ['--bot-ms', 'WCT_BOT_MS', 'botMs'], ['--fast-ms', 'WCT_FAST_MS', 'fastMs'],
    ['--away-ms', 'WCT_AWAY_MS', 'awayMs']]
    .forEach(function (x) {
      const v = argValue(argv, x[0]) || env[x[1]];
      if (v !== undefined && /^\d{1,7}$/.test(String(v))) t[x[2]] = parseInt(v, 10);
    });
  return t;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const port = parseInt(argValue(argv, '--port') || process.env.PORT || '8790', 10);
  const host = argValue(argv, '--host') || '127.0.0.1';
  let store;
  if (argv.indexOf('--upstash') >= 0) {
    const cfg = configFromEnv(process.env);
    if (!cfg) { console.error('--upstash needs KV_REST_API_URL + KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN)'); process.exit(1); }
    store = new UpstashStore(cfg);
  }
  const timing = timingFrom(argv, process.env);
  const server = createDevServer({ store: store, timing: timing, noRateLimit: argv.indexOf('--no-rate-limit') >= 0 });
  server.listen(port, host, function () {
    console.log('Dev server on http://' + host + ':' + port + '/  (store: ' + (store ? 'upstash' : 'memory') + ')' +
      (Object.keys(timing).length ? '  timing: ' + JSON.stringify(timing) : ''));
  });
}

module.exports = { createDevServer: createDevServer, timingFrom: timingFrom };
