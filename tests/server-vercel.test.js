'use strict';
/* The deployed entry points (api/health.js, api/open.js, api/room.js) exactly as Vercel loads them, configured from
 * KV_REST_API_URL / KV_REST_API_TOKEN (pointing at a private redis-server behind an Upstash-REST fake), inside an
 * emulation of @vercel/node's request helpers: the body stream is drained BEFORE the handler runs and req.body is a
 * lazy JSON getter that throws on bad JSON. Also: without any store env vars, health says store:false and the room
 * API answers 503.      node tests/server-vercel.test.js */
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { startUpstashFake } = require('./server-upstash-fake');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + (e && e.stack || e)); process.exitCode = 1; }
}

// What @vercel/node's addHelpers does before calling a Node function: drain the body, then lazy req.body / req.query.
function vercelHelpers(req, res) {
  return new Promise((resolve) => {
    const attach = (buf) => {
      let cached, done = false;
      Object.defineProperty(req, 'body', {
        configurable: true, enumerable: true,
        get() {
          if (done) return cached;
          const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (ct === 'application/json') {
            const s = buf.toString();
            try { cached = s ? JSON.parse(s) : {}; } catch (e) { const err = new Error('Invalid JSON'); err.statusCode = 400; throw err; }
          } else if (ct === 'text/plain') cached = buf.toString();
          else if (ct === 'application/octet-stream') cached = buf;
          else cached = undefined;
          done = true;
          return cached;
        }
      });
      req.query = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
      res.status = (c) => { res.statusCode = c; return res; };
      res.json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); return res; };
      resolve();
    };
    if (req.headers['content-type'] === undefined) { attach(Buffer.from('')); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => attach(Buffer.concat(chunks)));
  });
}

(async function main() {
  // 1) no store configured (fresh process, clean env)
  await check('no KV env: /api/health -> store:false, /api/room -> 503, /api/open -> 503', async () => {
    const env = Object.assign({}, process.env);
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'].forEach((k) => delete env[k]);
    const script = `
      const mk = (url, method) => { const h = {}; return { req: { method, url, headers: {} }, res: { statusCode: 0, headers: h, setHeader(k, v) { h[k.toLowerCase()] = v; }, end(b) { this.body = b; this.done(); } } }; };
      const call = (fn, url, method) => new Promise((r) => { const x = mk(url, method); x.res.done = () => r({ status: x.res.statusCode, body: JSON.parse(x.res.body) }); fn(x.req, x.res); });
      (async () => {
        const out = [];
        out.push(await call(require('./api/health.js'), '/api/health', 'GET'));
        out.push(await call(require('./api/room.js'), '/api/room?code=ABCD&cid=cabcdefghijkl&since=0', 'GET'));
        out.push(await call(require('./api/open.js'), '/api/open', 'GET'));
        console.log(JSON.stringify(out));
      })();`;
    const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.deepStrictEqual(out[0], { status: 200, body: { ok: true, store: false, version: out[0].body.version } });
    assert.strictEqual(out[1].status, 503); assert.strictEqual(out[1].body.store, false);
    assert.strictEqual(out[2].status, 503);
  });

  const fake = await startUpstashFake();
  if (!fake) { console.log('  skip (redis-server not installed)'); return; }
  process.env.KV_REST_API_URL = fake.url;
  process.env.KV_REST_API_TOKEN = fake.token;
  const routes = { '/api/health': require('../api/health.js'), '/api/open': require('../api/open.js'), '/api/room': require('../api/room.js') };
  const server = http.createServer(async (req, res) => {
    await vercelHelpers(req, res);
    const fn = routes[req.url.split('?')[0]];
    if (!fn) { res.statusCode = 404; res.end(); return; }
    await fn(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, p, body, headers) => {
    const res = await fetch(base + p, { method, headers: Object.assign(body !== undefined ? { 'content-type': 'application/json' } : {}, headers || {}),
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: res.status, json, text };
  };
  try {
    await check('health via KV_REST_API_* env -> store:true', async () => {
      const r = await call('GET', '/api/health');
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.store, true);
    });
    await check('drained stream + lazy req.body: create / join / lobby / act / poll / open work', async () => {
      const h = (await call('POST', '/api/room', { op: 'create', profile: { name: 'Vera', token: 'hotdog' } })).json;
      assert.ok(h.ok && h.code && h.secret);
      const g = (await call('POST', '/api/room', { op: 'join', code: h.code, profile: { name: 'Cal' } })).json;
      assert.strictEqual(g.seat, 1);
      const o = await call('GET', '/api/open');
      assert.ok(o.json.games.some((x) => x.code === h.code));
      const s = (await call('POST', '/api/room', { op: 'lobby', code: h.code, cid: h.cid, secret: h.secret, cmd: { type: 'start' } })).json;
      assert.strictEqual(s.ok, true); assert.ok(s.view.state);
      const a = (await call('POST', '/api/room', { op: 'act', code: h.code, cid: h.cid, secret: h.secret, action: { type: 'roll' }, nonce: 'abcdef123' })).json;
      assert.strictEqual(a.ok, true, JSON.stringify(a)); assert.strictEqual(a.view.state.seq, 1);
      const p = (await call('GET', '/api/room?code=' + h.code + '&cid=' + g.cid + '&since=' + s.seq, undefined, { 'x-wct-poll': g.pollToken })).json;
      assert.strictEqual(p.view.state.seq, 1); assert.ok(p.view.history.length === 1);
      // another function instance (fresh handlers, same env) accepts the token: the key comes from env, not chance
      const other = require('../server/lib/http').createHandlers({});
      const tok2 = other.service().pollToken(h.code, g.cid);
      assert.strictEqual(tok2, g.pollToken, 'poll tokens verify on every instance');
      const noTok = await call('GET', '/api/room?code=' + h.code + '&cid=' + g.cid + '&since=0');
      assert.strictEqual(noTok.status, 401);
      const keys = await fake.redis('KEYS', '*');
      for (const k of keys) { assert.ok(k.startsWith('wct:')); const t = await fake.redis('TTL', k); assert.ok(t > 0 && t <= 86400, k + ' ' + t); }
    });
    await check('bad JSON (getter throws) -> 400; oversized -> 413; wrong type -> 415', async () => {
      let r = await call('POST', '/api/room', '{"op":"create",');
      assert.strictEqual(r.status, 400, r.text);
      r = await call('POST', '/api/room', { op: 'create', pad: 'x'.repeat(20000) });
      assert.strictEqual(r.status, 413, r.text);
      r = await call('POST', '/api/room', 'hello', { 'content-type': 'text/plain' });
      assert.strictEqual(r.status, 415, r.text);
    });
    await check('stalled Upstash: every endpoint answers 503 + Retry-After in ~2.5 s (no hang until the platform timeout)', async () => {
      const { UpstashStore } = require('../server/lib/store');
      const { createHandlers } = require('../server/lib/http');
      const sink = http.createServer(() => { /* accept, never answer */ });
      await new Promise((r) => sink.listen(0, '127.0.0.1', r));
      const api = createHandlers({ store: new UpstashStore({ url: 'http://127.0.0.1:' + sink.address().port, token: 'x' }), noRateLimit: true });
      const srv = http.createServer(async (req, res) => { await vercelHelpers(req, res); const fn = { '/api/health': api.health, '/api/room': api.room }[req.url.split('?')[0]]; await fn(req, res); });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const b = 'http://127.0.0.1:' + srv.address().port;
      const tok = api.service().pollToken('ABCD', 'cabcdefghijkl');
      const timed = async (p) => { const t0 = Date.now(); const r = await p; return { r, ms: Date.now() - t0, text: await r.text() }; };
      const [poll, create, health] = await Promise.all([
        timed(fetch(b + '/api/room?code=ABCD&cid=cabcdefghijkl&since=0', { headers: { 'x-wct-poll': tok } })),
        timed(fetch(b + '/api/room', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'create', profile: { name: 'A' } }) })),
        timed(fetch(b + '/api/health'))]);
      for (const x of [poll, create]) {
        assert.strictEqual(x.r.status, 503, x.text); assert.strictEqual(x.r.headers.get('retry-after'), '2');
        assert.ok(x.ms < 4000, 'fails fast: ' + x.ms + ' ms'); assert.strictEqual(JSON.parse(x.text).unavailable, true);
      }
      assert.strictEqual(health.r.status, 200); assert.strictEqual(JSON.parse(health.text).store, false); assert.ok(health.ms < 4000);
      srv.close(); sink.close();
    });
  } finally {
    await new Promise((r) => server.close(r));
    await fake.stop();
  }
  console.log(process.exitCode ? 'server-vercel: FAILED' : 'server-vercel: all ' + passed + ' checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
