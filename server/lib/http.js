'use strict';
/* HTTP plumbing shared by the Vercel functions (api/*.js) and server/dev.js.
 * Works with a plain Node (req, res) pair and with Vercel's helper-augmented one (where req.body may already
 * have been read and parsed). JSON only, bodies <= 16 KB, same-origin POSTs only (no CORS headers are ever sent,
 * so other sites can neither read responses nor pass a preflight). */
const crypto = require('crypto');
const { createService, ApiError, VERSION, errText } = require('./rooms');
const { storeFromEnv, configFromEnv } = require('./store');

// Poll-token key: WCT_POLL_KEY if set, else derived from the Redis token (same on every Vercel instance), else random
// (single-process dev/test servers).
function pollKeyFromEnv(env) {
  env = env || process.env;
  const k = String(env.WCT_POLL_KEY || '').trim();
  if (k.length >= 16) return k;
  const cfg = configFromEnv(env);
  if (cfg) return crypto.createHash('sha256').update('wct-poll-key|' + cfg.token).digest();
  return crypto.randomBytes(32);
}

const MAX_BODY = 16 * 1024;
const BODY_TIMEOUT_MS = 8000;

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function header(req, name) { const v = req.headers ? req.headers[name] : undefined; return Array.isArray(v) ? v[0] : v; }

function send(res, status, obj, cache) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cache || 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function parseQuery(url) {
  const out = {};
  try {
    const u = new URL(url || '/', 'http://local');
    u.searchParams.forEach(function (v, k) { if (k.length <= 16 && v.length <= 64 && !Object.prototype.hasOwnProperty.call(out, k)) out[k] = v; });
  } catch (e) { /* empty query */ }
  return out;
}

// Same-origin check for state-changing requests (defence in depth on top of the JSON content type).
function sameOrigin(req) {
  const site = header(req, 'sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = header(req, 'origin');
  if (!origin) return true;              // non-browser clients, or same-origin navigations
  if (origin === 'null') return false;
  let oh;
  try { oh = new URL(origin).host.toLowerCase(); } catch (e) { return false; }
  const host = String(header(req, 'x-forwarded-host') || header(req, 'host') || '').split(',')[0].trim().toLowerCase();
  return !host || oh === host;
}

function clientIp(req) {
  const xf = header(req, 'x-forwarded-for');
  if (xf) return String(xf).split(',')[0].trim().slice(0, 64);
  const xr = header(req, 'x-real-ip');
  if (xr) return String(xr).trim().slice(0, 64);
  return (req.socket && req.socket.remoteAddress) || '';
}

function parseBody(text) {
  if (Buffer.byteLength(text) > MAX_BODY) throw new ApiError(413, 'Request too large.');
  if (!text) return {};
  try { return JSON.parse(text); } catch (e) { throw new ApiError(400, 'The request was not valid JSON.'); }
}
async function readJson(req) {
  const len = parseInt(header(req, 'content-length') || '', 10);
  if (len > MAX_BODY) throw new ApiError(413, 'Request too large.');
  const ct = String(header(req, 'content-type') || '').toLowerCase();
  if (ct.indexOf('application/json') < 0) throw new ApiError(415, 'Send JSON (Content-Type: application/json).');
  // Vercel's Node helpers expose a lazily parsed req.body (and may already have drained the stream).
  if ('body' in req) {
    let b;
    try { b = req.body; } catch (e) { throw new ApiError(400, 'The request was not valid JSON.'); }
    if (b !== undefined && b !== null) {
      if (Buffer.isBuffer(b)) return parseBody(b.toString('utf8'));
      if (typeof b === 'string') return parseBody(b);
      if (Buffer.byteLength(JSON.stringify(b)) > MAX_BODY) throw new ApiError(413, 'Request too large.');
      return b;
    }
  }
  if (req.readableEnded || req.complete) return {};
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0, tooBig = false, finished = false;
    const timer = setTimeout(function () { finish(new ApiError(408, 'The request body took too long.')); }, BODY_TIMEOUT_MS);
    function finish(err, val) {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    }
    req.on('data', function (c) {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; if (size > 64 * MAX_BODY) { finish(new ApiError(413, 'Request too large.')); req.destroy(); } return; }
      chunks.push(c);
    });
    req.on('end', function () {
      if (tooBig) return finish(new ApiError(413, 'Request too large.'));
      try { finish(null, parseBody(Buffer.concat(chunks).toString('utf8'))); } catch (e) { finish(e); }
    });
    req.on('error', function () { finish(new ApiError(400, 'The request could not be read.')); });
  });
}

// Wraps a route: method check, OPTIONS, JSON errors. Never leaks stack traces or secrets.
function route(methods, fn) {
  return async function (req, res) {
    try {
      if (req.method === 'OPTIONS') { res.statusCode = 204; res.setHeader('Allow', methods.concat('OPTIONS').join(', ')); res.end(); return; }
      if (methods.indexOf(req.method) < 0) {
        res.setHeader('Allow', methods.join(', '));
        throw new ApiError(405, 'Method not allowed.');
      }
      await fn(req, res);
    } catch (e) {
      if (e instanceof ApiError) {
        const out = Object.assign({ ok: false, error: e.message }, e.extra || {});
        if (e.status === 429 && e.extra && e.extra.retryAfter) res.setHeader('Retry-After', String(e.extra.retryAfter));
        if (e.status === 503) res.setHeader('Retry-After', '1');
        send(res, e.status, out);
      } else if (e && e.isStore) {            // Redis timed out / unreachable / refused: fail fast and cleanly
        console.error('[wct] ' + req.method + ' ' + String(req.url || '').split('?')[0] + ' store failure: ' + errText(e));
        res.setHeader('Retry-After', '2');
        send(res, 503, { ok: false, error: 'The game server is not responding right now. Please try again in a moment.', unavailable: true });
      } else {
        const id = crypto.randomBytes(4).toString('hex');
        console.error('[wct] ' + id + ' ' + req.method + ' ' + String(req.url || '').split('?')[0] + ' failed: ' + errText(e));
        send(res, 500, { ok: false, error: 'Something went wrong on the server (' + id + ').' });
      }
    }
  };
}

function noQuery(req) {                    // keeps the CDN cache key fixed: /api/open?bust=1 must not reach Redis
  if (String(req.url || '').indexOf('?') >= 0) throw new ApiError(400, 'This endpoint takes no query parameters.');
}

// opts: { store?: Store|null (default: Upstash from env), now?: () => ms, timing?: {...}, noRateLimit?: bool,
//         pollKey?: string|Buffer (default: from env, see pollKeyFromEnv) }
function createHandlers(opts) {
  opts = Object.assign({}, opts || {});
  if (!opts.pollKey) opts.pollKey = pollKeyFromEnv(process.env);
  let svc = null;
  function service() {
    if (svc) return svc;
    const store = opts.store !== undefined ? opts.store : storeFromEnv();
    if (!store) return null;
    svc = createService(Object.assign({}, opts, { store: store }));
    return svc;
  }
  function need() {
    const s = service();
    if (!s) throw new ApiError(503, 'Online play is not configured on this server.', { store: false });
    return s;
  }
  const health = route(['GET', 'HEAD'], async function (req, res) {
    noQuery(req);
    const s = service();
    const out = s ? await s.health() : { ok: true, store: false, version: VERSION };
    if (req.method === 'HEAD') { res.statusCode = 200; res.setHeader('Cache-Control', 'no-store'); res.end(); return; }
    send(res, 200, out, out.store ? 'public, max-age=0, s-maxage=10' : 'no-store');
  });
  const open = route(['GET'], async function (req, res) {
    noQuery(req);
    send(res, 200, await need().open(), 'public, max-age=0, s-maxage=2, stale-while-revalidate=4');
  });
  const room = route(['GET', 'POST'], async function (req, res) {
    const s = need();
    if (req.method === 'GET') { send(res, 200, await s.poll(parseQuery(req.url), header(req, 'x-wct-poll'))); return; }
    if (!sameOrigin(req)) throw new ApiError(403, 'Cross-site requests are not allowed.');
    const body = await readJson(req);
    if (!isObj(body) || typeof body.op !== 'string') throw new ApiError(400, 'Missing "op".');
    const ip = clientIp(req);
    let out;
    switch (body.op) {
      case 'create': out = await s.create(body, ip); break;
      case 'join': out = await s.join(body, ip); break;
      case 'lobby': out = await s.lobby(body); break;
      case 'act': out = await s.act(body); break;
      case 'say': out = await s.say(body, header(req, 'x-wct-poll')); break;
      case 'leave': out = await s.leave(body); break;
      default: throw new ApiError(400, 'Unknown op.');
    }
    send(res, 200, out);
  });
  return { health: health, open: open, room: room, service: service };
}

let defaults = null;
function handlers() { if (!defaults) defaults = createHandlers(); return defaults; }

module.exports = { createHandlers: createHandlers, handlers: handlers, MAX_BODY: MAX_BODY, sameOrigin: sameOrigin, readJson: readJson, pollKeyFromEnv: pollKeyFromEnv };
