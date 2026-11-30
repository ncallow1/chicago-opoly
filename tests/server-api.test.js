'use strict';
/* API tests for the Vercel backend, over real HTTP against server/dev.js's handlers, with a fake clock.
 * Runs every suite twice: in-memory store, then the Upstash store against a private redis-server
 * (skipped if redis-server is missing).      node tests/server-api.test.js [--memory-only] */
const assert = require('assert');
const http = require('http');
require('../js/data.js'); require('../js/engine.js'); require('../js/ai.js');
const CHI = globalThis.CHI, E = CHI.Engine, AI = CHI.AI;
const { createDevServer } = require('../server/dev');
const { MemoryStore, UpstashStore, MAX_TTL_SEC } = require('../server/lib/store');
const G = require('../server/lib/game');
const { startUpstashFake } = require('./server-upstash-fake');

let passed = 0, failed = 0;
async function check(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ok   ' + name + '  (' + (Date.now() - t0) + ' ms)'); }
  catch (e) { failed++; console.error('  FAIL ' + name + '\n       ' + (e && e.stack || e)); process.exitCode = 1; }
}

/* ------------------------------------------------------------------ harness */
async function startApi(kind, extra) {
  const clock = { t: Date.UTC(2026, 10, 29, 20, 0, 0) };
  const now = () => clock.t;
  let store, fake = null;
  if (kind === 'upstash') {
    fake = await startUpstashFake();
    store = new UpstashStore({ url: fake.url, token: fake.token });
  } else store = new MemoryStore({ now: now });
  const server = createDevServer(Object.assign({ store: store, now: now, noRateLimit: true, alwaysPrune: true }, extra || {}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(method, path, body, headers) {
    const res = await fetch(base + path, {
      method: method,
      headers: Object.assign(body !== undefined ? { 'content-type': 'application/json' } : {}, headers || {}),
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { json = null; }
    return { status: res.status, json: json, headers: res.headers, text: text };
  }
  async function keysWithTtl() {
    if (fake) {
      const keys = await fake.redis('KEYS', '*');
      const out = [];
      for (const k of keys) out.push([k, (await fake.redis('PTTL', k))]);
      return out;
    }
    return store.keys().map((k) => [k, store.ttlMs(k)]);
  }
  return {
    kind: kind, base: base, clock: clock, store: store, fake: fake, server: server, call: call, keysWithTtl: keysWithTtl,
    post: (body, headers) => call('POST', '/api/room', body, headers),
    get: (path) => call('GET', path),
    advance: (ms) => { clock.t += ms; },
    // chat budget keys expire on Redis' own clock: against real Redis, also let real time pass
    chatWait: async (ms) => { clock.t += ms; if (kind === 'upstash') await new Promise((r) => setTimeout(r, ms)); },
    close: async () => { await new Promise((r) => server.close(r)); if (fake) await fake.stop(); }
  };
}

class Client {
  constructor(api, res) {
    this.api = api; this.code = res.code; this.cid = res.cid; this.secret = res.secret; this.pollToken = res.pollToken;
    this.since = -1; this.view = null; this.seenS = new Set(); this.applied = 0;
    this.absorb(res);
  }
  absorb(j) {
    if (!j || !j.view || typeof j.seq !== 'number' || j.seq < this.since) return;
    for (const h of j.view.history || []) if (h.seq > this.since && typeof h.s === 'number') this.seenS.add(h.s);
    this.view = j.view; this.since = j.seq;
  }
  get pid() { return this.view && this.view.you.pid; }
  async poll(extra) {
    const r = await this.api.call('GET', '/api/room?code=' + this.code + '&cid=' + this.cid + '&since=' + this.since + (extra || ''), undefined, this.hdr());
    if (r.status === 200) this.absorb(r.json);
    return r;
  }
  creds(extra) { return Object.assign({ code: this.code, cid: this.cid, secret: this.secret }, extra); }
  hdr() { return { 'x-wct-poll': this.pollToken }; }
  async act(action, nonce) {
    const r = await this.api.post(this.creds({ op: 'act', action: action, nonce: nonce || nonceOf(), since: this.since }));
    if (r.status === 200) this.absorb(r.json);
    return r;
  }
  lobby(cmd, nonce) { return this.api.post(this.creds({ op: 'lobby', cmd: cmd, nonce: nonce })).then((r) => { if (r.status === 200) this.absorb(r.json); return r; }); }
  say(text) { return this.api.post(this.creds({ op: 'say', text: text, since: this.since }), this.hdr()).then((r) => { if (r.status === 200) this.absorb(r.json); return r; }); }
  leave() { return this.api.post(this.creds({ op: 'leave' })); }
}
async function create(api, name, token) {
  const r = await api.post({ op: 'create', profile: { name: name, token: token || 'hotdog', color: '#e4002b' } });
  assert.strictEqual(r.status, 200, 'create: ' + r.text);
  return new Client(api, r.json);
}
async function join(api, code, name, token, creds) {
  const r = await api.post(Object.assign({ op: 'join', code: code, profile: { name: name, token: token || 'pizza', color: '#1d6fd1' } }, creds || {}));
  assert.strictEqual(r.status, 200, 'join: ' + r.text);
  return new Client(api, r.json);
}
// A human player's choice: the same AI as the bots, through the public view only (no rng/decks).
function humanChoice(st, pid) {
  let a = null;
  try { a = AI.decide(st, pid); } catch (e) { a = null; }
  const list = [];
  if (a && typeof a.type === 'string' && a.type !== 'endGame') list.push(a);
  return list.concat(G.fallbackActions(st, pid));
}
async function playTurnIfMine(c) {
  const st = c.view && c.view.state;
  if (!st || st.phase === 'gameOver' || !c.pid || E.whoMustAct(st) !== c.pid) return false;
  for (const a of humanChoice(st, c.pid)) {
    const r = await c.act(a);
    assert.strictEqual(r.status, 200, 'act http ' + r.status + ' ' + r.text);
    if (r.json.ok) { c.applied++; return true; }
  }
  throw new Error('no legal action found for ' + c.pid + ' in phase ' + st.phase);
}
// Let simulated time pass while the given clients keep polling (so they count as present), 4 s per step.
async function passTime(api, ms, clients) {
  while (ms > 0) {
    const d = Math.min(4000, ms); api.advance(d); ms -= d;
    for (const c of clients) await c.poll('&seen=1');
  }
}
let nonceN = 0;
function nonceOf() { return 'n' + (++nonceN).toString(36) + Math.random().toString(36).slice(2, 8); }
function deepEq(a, b, msg) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg); }

/* ------------------------------------------------------------------ suites */
async function suite(kind) {
  console.log('\n[' + kind + ' store]');
  const api = await startApi(kind, { timing: { idleMs: 60000, leftMs: 3000 } });
  try {
    await check('health reports the store and a version', async () => {
      const r = await api.get('/api/health');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.ok, true); assert.strictEqual(r.json.store, true); assert.ok(r.json.version);
      assert.ok(/s-maxage=10/.test(r.headers.get('cache-control')), 'health is briefly CDN-cacheable');
      assert.strictEqual(r.headers.get('access-control-allow-origin'), null, 'no CORS headers');
    });

    let host, g1, g2;
    await check('create + join: seats, unique names/tokens, open-games list', async () => {
      host = await create(api, 'Noah', 'hotdog');
      assert.match(host.code, /^[A-HJ-NP-Z2-9]{4}$/);
      assert.match(host.cid, /^c[a-z0-9]{12}$/);
      assert.ok(host.secret.length >= 32);
      assert.strictEqual(host.view.you.isHost, true);
      assert.strictEqual(host.view.you.seat, 0);
      assert.strictEqual(host.view.state, null);
      g1 = await join(api, host.code.toLowerCase(), 'Noah', 'hotdog');           // same name + token as the host
      g2 = await join(api, host.code, 'Bea', 'train');
      assert.strictEqual(g1.view.you.seat, 1); assert.strictEqual(g2.view.you.seat, 2);
      assert.strictEqual(g1.view.seats[1].name, 'Noah 2', 'names are made unique');
      assert.notStrictEqual(g1.view.seats[1].token, 'hotdog', 'tokens are made unique');
      assert.strictEqual(g1.view.you.isHost, false);
      assert.ok(!JSON.stringify(g1.view).includes(g2.cid) && !JSON.stringify(g1.view).includes(host.cid), "a view never contains another member's cid");
      assert.strictEqual(g1.view.hostCid, undefined); assert.strictEqual(g1.view.hostSeat, 0); assert.strictEqual(g1.view.seats[0].host, true);
      assert.ok(typeof host.pollToken === 'string' && host.pollToken.length === 43 && host.pollToken !== g1.pollToken);
      assert.ok(!JSON.stringify(g1.view).includes(host.secret) && !JSON.stringify(g1.view).includes('"th"'), 'no secrets or hashes in views');
      const o = await api.get('/api/open');
      assert.strictEqual(o.status, 200);
      const mine = o.json.games.find((g) => g.code === host.code);
      assert.deepStrictEqual(mine, { code: host.code, hostName: 'Noah', seats: 3, max: 6 });
      assert.ok(/s-maxage=2/.test(o.headers.get('cache-control')));
    });

    await check('lobby: host-only commands, bots, rules, remove seat, start needs 2+', async () => {
      let r = await g1.lobby({ type: 'addBot' });
      assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /Only the host/);
      r = await host.lobby({ type: 'addBot' }); assert.strictEqual(r.json.ok, true);
      r = await host.lobby({ type: 'addBot' }); assert.strictEqual(r.json.ok, true);
      assert.deepStrictEqual(host.view.seats.map((s) => s.bot), [false, false, false, true, true]);
      r = await host.lobby({ type: 'rules', rules: { freeParking: true, roundLimit: '30', timeLimitMin: 0, junk: 1 } });
      assert.deepStrictEqual(host.view.rules, { freeParking: true, roundLimit: 30, timeLimitMin: 0, endsAt: null });
      await g2.poll();
      assert.strictEqual(g2.view.rules.roundLimit, 30, 'guests see the host rules');
      r = await host.lobby({ type: 'removeSeat', seat: 0 });
      assert.strictEqual(r.json.ok, false, 'the host seat cannot be removed');
      r = await host.lobby({ type: 'removeSeat', seat: 4 });
      assert.strictEqual(r.json.ok, true); assert.strictEqual(host.view.seats.length, 4);
      r = await host.lobby({ type: 'warp' }); assert.strictEqual(r.json.ok, false);
      r = await host.lobby({ type: 'rules', rules: { roundLimit: 0, freeParking: false } });
      assert.strictEqual(host.view.canStart, true); assert.strictEqual(g1.view.canStart, false);
    });

    await check('start: engine state for all, without rng/decks; not listed any more', async () => {
      let r = await g2.lobby({ type: 'start' });
      assert.strictEqual(r.json.ok, false);
      r = await host.lobby({ type: 'start' });
      assert.strictEqual(r.json.ok, true, r.text);
      assert.strictEqual(host.view.started, true);
      const st = host.view.state;
      assert.ok(st && st.players.length === 4);
      assert.strictEqual(st.rng, undefined); assert.strictEqual(st.decks, undefined);
      assert.deepStrictEqual(st.players.map((p) => p.isBot), [false, false, false, true]);
      await g1.poll(); await g2.poll();
      assert.strictEqual(g1.pid, 'p2'); assert.strictEqual(g2.pid, 'p3');
      const o = await api.get('/api/open');
      assert.ok(!o.json.games.some((g) => g.code === host.code));
      r = await host.lobby({ type: 'addBot' });
      assert.strictEqual(r.json.ok, false, 'no lobby changes after start');
    });

    await check('auth: bad secret 403, malformed 401, not-your-turn refused, guest endGame refused', async () => {
      let r = await api.post({ op: 'act', code: host.code, cid: g1.cid, secret: host.secret, action: { type: 'roll' } });
      assert.strictEqual(r.status, 403);
      r = await api.post({ op: 'act', code: host.code, cid: g1.cid, secret: 'short', action: { type: 'roll' } });
      assert.strictEqual(r.status, 401);
      const seq0 = host.view.state.seq;
      r = await g1.act({ type: 'roll' });                   // it's p1's turn
      assert.strictEqual(r.status, 200); assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /not your turn/i);
      r = await g1.act({ type: 'endGame' });
      assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /Only the host/);
      r = await g1.act({ type: 'hack', idx: 3 });
      assert.strictEqual(r.json.ok, false);
      r = await g1.act({ type: 'bid', amount: -5 });
      assert.strictEqual(r.json.ok, false);
      await host.poll();
      assert.strictEqual(host.view.state.seq, seq0, 'nothing applied');
    });

    await check('act: applied for own seat; response carries the new view + events; a retried nonce is not re-applied', async () => {
      const nonce = nonceOf();
      const seq0 = host.view.state.seq;
      let r = await host.act({ type: 'roll' }, nonce);
      assert.strictEqual(r.json.ok, true, r.text);
      assert.strictEqual(host.view.state.seq, seq0 + 1);
      const h = host.view.history[host.view.history.length - 1];
      assert.ok(h.events.some((e) => e.type === 'dice'), 'history has the dice event');
      r = await host.act({ type: 'roll' }, nonce);
      assert.strictEqual(r.json.dup, true); assert.strictEqual(r.json.ok, true);
      assert.strictEqual(host.view.state.seq, seq0 + 1, 'not applied twice');
    });

    await check('poll cheap path: unchanged costs one store read', async () => {
      await g2.poll();
      const ops0 = api.store.ops;
      const r = await g2.poll();
      assert.strictEqual(r.json.unchanged, true);
      assert.strictEqual(r.json.view, undefined);
      assert.strictEqual(api.store.ops - ops0, 1, 'one GET of wct:seq:<code>');
      const r2 = await g2.poll('&full=1');
      assert.ok(r2.json.view, 'full=1 forces a view');
    });

    await check('chat: cleaned, <= 80 chars, rate limited, visible to all', async () => {
      let r = await g1.say('  hi\u0000 there\u202e  ');
      assert.strictEqual(r.json.ok, true, r.text);
      r = await g1.say('again');
      assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /Slow down/);
      await api.chatWait(1000);
      r = await g1.say('still too soon');
      assert.strictEqual(r.json.ok, false, 'one line per 1.5 s per member');
      await api.chatWait(600);
      r = await g1.say('x'.repeat(200));
      assert.strictEqual(r.json.ok, true);
      r = await g1.say('   ');
      assert.strictEqual(r.status, 400);
      await g2.poll();
      const chat = g2.view.chat;
      assert.strictEqual(chat[chat.length - 2].text, 'hi there');
      assert.strictEqual(chat[chat.length - 1].text.length, 80);
      assert.strictEqual(chat[chat.length - 1].pid, 'p2');
      assert.strictEqual(chat[chat.length - 1].name, 'Noah 2');
      assert.ok(!('cid' in chat[0]));
    });

    let spec;
    await check('spectator joins after start; cannot act; rejoin restores seats', async () => {
      spec = await join(api, host.code, 'Viewer', 'bike');
      assert.strictEqual(spec.view.you.seat, null); assert.strictEqual(spec.view.you.spectator, true);
      assert.ok(spec.view.state, 'spectators see the game');
      const r = await spec.act({ type: 'roll' });
      assert.strictEqual(r.json.ok, false); assert.match(r.json.error, /watching/);
      const back = await join(api, host.code, 'Whoever', 'pizza', { cid: g2.cid, secret: g2.secret });
      assert.strictEqual(back.cid, g2.cid); assert.strictEqual(back.view.you.seat, 2); assert.strictEqual(back.view.you.pid, 'p3');
      const wrong = await join(api, host.code, 'Faker', 'pizza', { cid: g2.cid, secret: host.secret });
      assert.notStrictEqual(wrong.cid, g2.cid, 'a wrong secret never reclaims a seat');
      assert.strictEqual(wrong.view.you.seat, null);
    });

    await check('lock contention: 12 parallel writes all land exactly once', async () => {
      await api.chatWait(1600);
      const st0 = (await host.poll('&full=1'), host.view);
      const chat0 = st0.chat.length ? st0.chat[st0.chat.length - 1].n : 0;
      const members = [host, g1, g2, spec];
      const reqs = [];
      for (let k = 0; k < 3; k++) for (const m of members) reqs.push(api.post(m.creds({ op: 'say', text: m.cid.slice(-4) + '#' + k }), m.hdr()));
      // say has a 1.5 s per-member gap: only the first per member succeeds; the rest must be refused, not lost or doubled
      const res = await Promise.all(reqs);
      res.forEach((r) => assert.strictEqual(r.status, 200, r.text));
      await host.poll('&full=1');
      const newer = host.view.chat.filter((c) => c.n > chat0);
      assert.strictEqual(newer.length, res.filter((r) => r.json.ok).length);
      assert.strictEqual(newer.length, members.length, 'one per member');
      assert.strictEqual(new Set(newer.map((c) => c.n)).size, newer.length, 'unique message numbers');
      // parallel identical acts (same n) are applied once
      const p = E.whoMustAct(host.view.state);
      const who = [host, g1, g2].find((c) => c.pid === p);
      if (who) {
        await who.poll('&full=1');
        const a = humanChoice(who.view.state, who.pid)[0];
        const seq0 = who.view.state.seq, nonce = nonceOf();
        const both = await Promise.all([1, 2, 3].map(() => api.post(who.creds({ op: 'act', action: a, nonce: nonce }))));
        await who.poll('&full=1');
        assert.ok(who.view.state.seq <= seq0 + 1 + 1, 'at most this action (+ maybe one bot step)');
        assert.strictEqual(both.filter((r) => r.json.ok && !r.json.dup).length, 1, 'exactly one apply: ' + both.map((r) => r.text.slice(0, 60)).join(' | '));
      }
    });

    await check('busy: a held lock makes writers wait, then 503 busy', async () => {
      const api2 = await startApi(kind, { lockWaitMs: 300 });
      try {
        const h = await create(api2, 'Lock', 'hotdog');
        const lk = await api2.store.lock('wct:lock:' + h.code, 4000);
        const t0 = Date.now();
        const r = await h.say('blocked');
        assert.strictEqual(r.status, 503); assert.strictEqual(r.json.busy, true);
        assert.ok(Date.now() - t0 >= 250, 'waited for the lock');
        await api2.store.unlock('wct:lock:' + h.code, lk.token);
        await api2.chatWait(1600);                      // the refused line still used this member's chat budget
        const r2 = await h.say('free');
        assert.strictEqual(r2.json.ok, true);
      } finally { await api2.close(); }
    });

    await check('host endGame ends the game (richest wins); nothing after gameOver', async () => {
      await host.poll('&full=1');
      const r = await host.act({ type: 'endGame' });
      assert.strictEqual(r.json.ok, true, r.text);
      assert.strictEqual(host.view.state.phase, 'gameOver');
      assert.ok(host.view.state.winner);
      assert.strictEqual(host.view.autoPlayAt, null);
      const r2 = await host.act({ type: 'roll' });
      assert.strictEqual(r2.json.ok, false);
    });

    await check('HTTP hygiene: 413 body limit (sized + chunked), 415, 400s, 405, cross-site 403, 404 unknown', async () => {
      let r = await api.post({ op: 'say', code: host.code, cid: host.cid, secret: host.secret, text: 'x'.repeat(17000) });
      assert.strictEqual(r.status, 413);
      const chunked = await new Promise((resolve, reject) => {
        const u = new URL(api.base + '/api/room');
        const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        for (let i = 0; i < 20; i++) req.write('{"pad":"' + 'y'.repeat(1000) + '"}');
        req.end();
      });
      assert.strictEqual(chunked, 413);
      r = await api.call('POST', '/api/room', 'op=create', { 'content-type': 'text/plain' });
      assert.strictEqual(r.status, 415);
      r = await api.call('POST', '/api/room', '{"op":', {});
      assert.strictEqual(r.status, 400);
      r = await api.post({ op: 'teleport' });
      assert.strictEqual(r.status, 400);
      r = await api.post({ op: 'join', code: '0O1I', profile: {} });
      assert.strictEqual(r.status, 400);
      r = await api.call('PUT', '/api/room', {});
      assert.strictEqual(r.status, 405);
      r = await api.call('POST', '/api/open', {});
      assert.strictEqual(r.status, 405);
      r = await api.post({ op: 'create', profile: {} }, { origin: 'https://evil.example' });
      assert.strictEqual(r.status, 403);
      r = await api.post({ op: 'create', profile: {} }, { 'sec-fetch-site': 'cross-site' });
      assert.strictEqual(r.status, 403);
      const sameHost = new URL(api.base).host;
      r = await api.post({ op: 'create', profile: { name: 'Ok' } }, { origin: 'http://' + sameHost, 'sec-fetch-site': 'same-origin' });
      assert.strictEqual(r.status, 200);
      const svc = api.server.api.service();
      r = await api.call('GET', '/api/room?code=ZZZZ&cid=cabcdefghijkl&since=0', undefined, { 'x-wct-poll': svc.pollToken('ZZZZ', 'cabcdefghijkl') });
      assert.strictEqual(r.status, 404); assert.strictEqual(r.json.gone, true);
      r = await api.call('GET', '/api/room?code=' + host.code + '&cid=cnotamember00&since=0', undefined, { 'x-wct-poll': svc.pollToken(host.code, 'cnotamember00') });
      assert.strictEqual(r.status, 403);
      r = await api.post({ op: 'act', code: 'ZZZZ', cid: host.cid, secret: host.secret, action: { type: 'roll' } });
      assert.strictEqual(r.status, 404);
    });

    await check('leave: guest frees a lobby seat; host leaving closes the lobby (410)', async () => {
      const h = await create(api, 'Lea', 'hotdog');
      const a = await join(api, h.code, 'Ann', 'pizza');
      const b = await join(api, h.code, 'Bob', 'train');
      let r = await a.leave();
      assert.strictEqual(r.json.ok, true);
      await h.poll();
      assert.deepStrictEqual(h.view.seats.map((s) => s.name), ['Lea', 'Bob']);
      await b.poll();
      assert.strictEqual(b.view.you.seat, 1, 'seat index follows the removal');
      r = await a.poll();
      assert.strictEqual(r.status, 403, 'a departed member is no longer a member');
      r = await h.leave();
      assert.strictEqual(r.json.closed, true);
      r = await b.poll();
      assert.strictEqual(r.status, 410); assert.strictEqual(r.json.closed, true);
      const o = await api.get('/api/open');
      assert.ok(!o.json.games.some((g) => g.code === h.code));
      r = await api.post({ op: 'join', code: h.code, profile: { name: 'Late' } });
      assert.strictEqual(r.status, 410);
    });

    await check('kick: the removed guest leaves the room (member slot freed) and cannot come back on its credentials', async () => {
      const h = await create(api, 'Kim', 'hotdog');
      const a = await join(api, h.code, 'Ann', 'pizza');
      await h.lobby({ type: 'removeSeat', seat: 1 });
      const raw = JSON.parse(await api.store.get('wct:room:' + h.code));
      assert.strictEqual(raw.members[a.cid], undefined, 'member deleted');
      let r = await a.poll();
      assert.strictEqual(r.status, 403); assert.strictEqual(r.json.kicked, true);
      r = await api.post({ op: 'join', code: h.code, profile: { name: 'Ann' }, cid: a.cid, secret: a.secret });
      assert.strictEqual(r.status, 403); assert.strictEqual(r.json.kicked, true);
      r = await a.say('let me in');
      assert.strictEqual(r.status, 403);
      await h.poll();
      assert.strictEqual(h.view.seats.length, 1);
      await h.leave();
    });

    await check('open list: only lobbies whose host polled recently; full tables hidden', async () => {
      const h = await create(api, 'Opal', 'hotdog');
      let o = await api.get('/api/open');
      assert.ok(o.json.games.some((g) => g.code === h.code));
      api.advance(25000);
      o = await api.get('/api/open');
      assert.ok(!o.json.games.some((g) => g.code === h.code), 'stale host hidden');
      await h.poll('&seen=1');
      o = await api.get('/api/open');
      assert.ok(o.json.games.some((g) => g.code === h.code), 'host back -> listed again');
      for (let i = 0; i < 5; i++) await h.lobby({ type: 'addBot' });
      o = await api.get('/api/open');
      assert.ok(!o.json.games.some((g) => g.code === h.code), 'full table hidden');
      const late = await join(api, h.code, 'Late', 'pizza');
      assert.strictEqual(late.view.you.seat, null, 'no seat at a full table');
      await h.leave();
    });

    await check('idle auto-play: one action after 60 s for a waiting human (fake clock), autoPlayAt in views', async () => {
      const h = await create(api, 'Ida', 'hotdog');
      const a = await join(api, h.code, 'Abe', 'pizza');
      await h.lobby({ type: 'start' });
      const start = api.clock.t;
      await a.poll();
      assert.strictEqual(a.view.autoPlayAt, start + 60000);
      assert.strictEqual(h.view.autoPlayAt, start + 60000);
      await passTime(api, 59000, [h, a]);           // both browsers keep polling: present but idle
      assert.strictEqual(a.view.state.seq, 0, 'nothing before 60 s');
      api.advance(1000);
      await h.poll('&seen=1');
      let r = await a.poll();
      assert.ok(r.json.view, 'auto-play happened');
      const st = a.view.state;
      assert.strictEqual(st.seq, 1, 'exactly one action');
      const hist = a.view.history[a.view.history.length - 1];
      assert.strictEqual(hist.auto, 'idle'); assert.strictEqual(hist.by, 'p1');
      assert.strictEqual(a.view.autoPlayAt, start + 120000, 'clock restarts after the applied action');
      r = await a.poll('&seen=1');
      assert.strictEqual(r.json.unchanged, true, 'one action per 60 s');
      // a real action restarts the clock too
      api.advance(10000);
      await h.poll();
      await playTurnIfMine(h);
      assert.strictEqual(h.view.autoPlayAt, api.clock.t + 60000);
      await h.leave(); await a.leave();
    });

    await check('leave mid-game: seat auto-played after 3 s; host role handed over; rejoin takes it back', async () => {
      const h = await create(api, 'Hal', 'hotdog');
      const a = await join(api, h.code, 'Amy', 'pizza');
      await h.lobby({ type: 'start' });
      await a.poll();
      await h.leave();
      const late = await h.poll();                     // a poll that was in flight when Leave was pressed
      assert.strictEqual(late.status, 200);
      await a.poll();
      assert.strictEqual(a.view.seats[0].left, true, 'a late poll does not undo Leave');
      assert.strictEqual(a.view.you.isHost, true, 'host role moved to a seated human');
      assert.strictEqual(a.view.seats[0].left, true); assert.strictEqual(a.view.seats[0].connected, false);
      api.advance(3000);
      await a.poll();
      assert.strictEqual(a.view.state.seq, 1);
      assert.strictEqual(a.view.history[a.view.history.length - 1].auto, 'left');
      const back = await join(api, h.code, 'Hal', 'hotdog', { cid: h.cid, secret: h.secret });
      assert.strictEqual(back.view.you.seat, 0);
      assert.strictEqual(back.view.seats[0].left, false);
      assert.strictEqual(back.view.you.isHost, false, 'the new host keeps the role');
    });

    await check('away: a player whose browser stopped polling 30 s ago is played after 3 s; polling again restores the 60 s rule', async () => {
      const h = await create(api, 'Abe', 'hotdog');
      const a = await join(api, h.code, 'Zed', 'pizza');
      await h.lobby({ type: 'start' });
      await a.poll();
      let guard = 0;
      while (E.whoMustAct(h.view.state) === 'p1' && guard++ < 30) { await playTurnIfMine(h); await h.poll(); }
      assert.strictEqual(E.whoMustAct(h.view.state), 'p2', "now it is Zed's decision");
      await passTime(api, 28000, [h]);                // Zed's tab is closed: only the host keeps polling
      await h.poll('&full=1');
      assert.strictEqual(E.whoMustAct(h.view.state), 'p2', 'not yet: Zed counts as away only after 30 s');
      assert.strictEqual(h.view.seats[1].connected, false); assert.strictEqual(h.view.seats[1].away, false);
      await passTime(api, 4000, [h]);
      assert.notStrictEqual(h.view.history.length && h.view.history[h.view.history.length - 1].auto, undefined);
      assert.strictEqual(h.view.history[h.view.history.length - 1].auto, 'away');
      assert.strictEqual(h.view.seats[1].away, true);
      // every further decision of the away player goes after 3 s
      guard = 0;
      while (E.whoMustAct(h.view.state) !== 'p2' && h.view.state.phase !== 'gameOver' && guard++ < 40) { await playTurnIfMine(h); await h.poll(); }
      if (E.whoMustAct(h.view.state) === 'p2') {
        const seq0 = h.view.state.seq;
        assert.ok(h.view.autoPlayAt - api.clock.t <= 3000, 'quick deadline shown for an away seat');
        api.advance(3000); await h.poll('&seen=1');
        assert.ok(h.view.state.seq > seq0, 'auto-played after 3 s');
      }
      // Zed comes back: present again, so his decisions wait the normal 60 s
      await a.poll('&seen=1');
      assert.strictEqual(a.view.seats[1].away, false); assert.strictEqual(a.view.seats[1].connected, true);
      guard = 0;
      while (E.whoMustAct(a.view.state) !== 'p2' && a.view.state.phase !== 'gameOver' && guard++ < 40) { await playTurnIfMine(h); await a.poll('&seen=1'); await h.poll(); }
      if (E.whoMustAct(a.view.state) === 'p2') assert.ok(a.view.autoPlayAt - api.clock.t > 50000, 'present again: 60 s idle rule');
    });

    await check('away host: the host role passes to a present player (in a game and in a lobby)', async () => {
      const h = await create(api, 'Hugo', 'hotdog');
      const a = await join(api, h.code, 'Ida', 'pizza');
      await h.lobby({ type: 'addBot' });
      await h.lobby({ type: 'start' });
      await passTime(api, 32000, [a]);                // the host closed the tab
      assert.strictEqual(a.view.you.isHost, true, 'Ida is the host now');
      assert.strictEqual(a.view.hostSeat, 1);
      const r = await a.act({ type: 'endGame' });
      assert.strictEqual(r.json.ok, true, 'the new host can end the game');
      // lobby: the host vanishes before starting; a guest can carry on
      const h2 = await create(api, 'Lou', 'hotdog');
      const b = await join(api, h2.code, 'Max', 'pizza');
      await passTime(api, 32000, [b]);
      assert.strictEqual(b.view.you.isHost, true); assert.strictEqual(b.view.canStart, true);
      const o = await api.get('/api/open');
      assert.ok(o.json.games.some((g) => g.code === h2.code && g.hostName === 'Max'), 'listed under the new host');
      const s2 = await b.lobby({ type: 'start' });
      assert.strictEqual(s2.json.ok, true);
    });

    await check('time limit: after the deadline the next endTurn ends the game (reason time)', async () => {
      const h = await create(api, 'Tim', 'hotdog');
      await h.lobby({ type: 'addBot' });
      await h.lobby({ type: 'rules', rules: { timeLimitMin: 1 } });
      await h.lobby({ type: 'start' });
      assert.strictEqual(h.view.state.options.endsAt, api.clock.t + 60000);
      assert.strictEqual(h.view.rules.endsAt, api.clock.t + 60000);
      api.advance(61000);
      let guard = 0;
      while (h.view.state.phase !== 'gameOver' && guard++ < 400) {
        api.advance(700);
        await h.poll();
        await playTurnIfMine(h);
      }
      assert.strictEqual(h.view.state.phase, 'gameOver');
      const evs = [].concat(...h.view.history.map((x) => x.events));
      assert.ok(evs.some((e) => e.type === 'gameOver' && e.reason === 'time'), 'gameOver(time) event');
    });

    await check('full game: 3 humans + 2 bots, simulated polling clients, to completion; all agree', async () => {
      const res = await fullGame(api, { roundLimit: kind === 'upstash' ? 12 : 25 });
      console.log('       ' + res.actions + ' actions (' + res.humanActs + ' human, ' + res.autoActs + ' bot), ' + res.rounds + ' rounds, ' + res.requests + ' requests, winner ' + res.winner);
    });

    await check('full game without limits, then the host ends it (endGame)', async () => {
      await fullGame(api, { roundLimit: 0, endAfter: 250 });
    });

    await check('poll token: checked before Redis; missing, forged or another member\'s token -> 401 with zero store ops', async () => {
      const h = await create(api, 'Tok', 'hotdog');
      const a = await join(api, h.code, 'Spy', 'pizza');
      const ops0 = api.store.ops;
      const url = '/api/room?code=' + h.code + '&cid=' + h.cid + '&since=-1&seen=1';
      let r = await api.get(url);
      assert.strictEqual(r.status, 401); assert.strictEqual(r.json.badToken, true);
      r = await api.call('GET', url, undefined, { 'x-wct-poll': a.pollToken });
      assert.strictEqual(r.status, 401, "another member's token");
      r = await api.call('GET', url, undefined, { 'x-wct-poll': 'A'.repeat(43) });
      assert.strictEqual(r.status, 401, 'forged token');
      r = await api.get(url + '&pt=' + encodeURIComponent(h.pollToken));
      assert.strictEqual(r.status, 401, 'header only, never the query string');
      for (let i = 0; i < 50; i++) await api.get('/api/room?code=' + h.code + '&cid=czzzzzzzzzzzz&since=0');
      r = await api.post(h.creds({ op: 'say', text: 'no token' }));
      assert.strictEqual(r.status, 401);
      assert.strictEqual(api.store.ops - ops0, 0, 'not one Redis command for any of these');
      r = await h.poll('&seen=1');
      assert.strictEqual(r.status, 200);
      await h.leave();
    });

    await check('/api/open and /api/health refuse query strings (CDN cache cannot be bypassed) without store ops', async () => {
      const ops0 = api.store.ops;
      for (let i = 0; i < 20; i++) { const r = await api.get('/api/open?bust=' + i); assert.strictEqual(r.status, 400); }
      assert.strictEqual((await api.get('/api/health?x=1')).status, 400);
      assert.strictEqual(api.store.ops - ops0, 0);
      assert.strictEqual((await api.get('/api/open')).status, 200);
    });

    await check('chat budget: per room <= 4 lines/s, per member 1 per 1.5 s; refusals cost one command and no room write', async () => {
      const h = await create(api, 'Cat', 'hotdog');
      const ms = [h];
      for (let i = 0; i < 4; i++) ms.push(await join(api, h.code, 'Chat' + i, 'pizza'));
      await api.chatWait(1100);
      const raw0 = JSON.parse(await api.store.get('wct:room:' + h.code));
      const res = await Promise.all(ms.map((m, i) => api.post(m.creds({ op: 'say', text: 'line ' + i }), m.hdr())));
      const ok = res.filter((r) => r.json.ok).length, tooFast = res.filter((r) => /too fast/.test(r.json.error || '')).length;
      assert.strictEqual(ok, 4, 'four lines in one second'); assert.strictEqual(tooFast, 1);
      const raw1 = JSON.parse(await api.store.get('wct:room:' + h.code));
      assert.strictEqual(raw1.seq - raw0.seq, 4, 'only accepted lines rewrite the room');
      const ops0 = api.store.ops;
      const again = await api.post(ms[1].creds({ op: 'say', text: 'again' }), ms[1].hdr());
      assert.match(again.json.error, /Slow down/);
      assert.strictEqual(api.store.ops - ops0, 1, 'a refused line is one gate command, no lock');
      await api.chatWait(1600);
      const later = await api.post(ms[1].creds({ op: 'say', text: 'later' }), ms[1].hdr());
      assert.strictEqual(later.json.ok, true);
      await h.leave();
    });

    await check('member cap: 29 griefer joins cannot lock a lobby: kicks free slots, only seated + recently seen count, quiet spectators are pruned', async () => {
      const h = await create(api, 'Cap', 'hotdog');
      const junk = [];
      for (let i = 0; i < 29; i++) { const r = await api.post({ op: 'join', code: h.code, profile: { name: 'x' + i } }); assert.strictEqual(r.status, 200, r.text); junk.push(r.json); }
      let r = await api.post({ op: 'join', code: h.code, profile: { name: 'One too many' } });
      assert.strictEqual(r.status, 403, '30 active members: no more spectators right now');
      for (let s = 5; s >= 1; s--) await h.lobby({ type: 'removeSeat', seat: s });
      let raw = JSON.parse(await api.store.get('wct:room:' + h.code));
      assert.strictEqual(Object.keys(raw.members).length, 25, 'kicked members are deleted');
      const friend = await join(api, h.code, 'Friend', 'pizza');
      assert.strictEqual(friend.view.you.seat, 1, 'a friend still gets a seat');
      await passTime(api, 31000, [h, friend]);        // the griefer spectators never poll
      await h.lobby({ type: 'rules', rules: { freeParking: true } });
      raw = JSON.parse(await api.store.get('wct:room:' + h.code));
      assert.deepStrictEqual(Object.keys(raw.members).sort(), [h.cid, friend.cid].sort(), 'quiet spectators pruned on write');
      const meta = JSON.parse(await api.store.get('wct:seq:' + h.code));
      assert.strictEqual(meta.m.length, 2);
      r = await api.call('GET', '/api/room?code=' + h.code + '&cid=' + junk[10].cid + '&since=-1', undefined, { 'x-wct-poll': junk[10].pollToken });
      assert.strictEqual(r.status, 403); assert.strictEqual(r.json.rejoin, true);
      await h.leave();
    });

    await check('dice cannot be predicted from the stored PRNG: every server action is freshly seeded; views never carry rng/decks', async () => {
      const h = await create(api, 'Ran', 'hotdog');
      const a = await join(api, h.code, 'Dom', 'pizza');
      await h.lobby({ type: 'start' });
      const byPid = { p1: h, p2: a };
      let predicted = 0, hits = 0, guard = 0;
      while (predicted < 14 && guard++ < 300) {
        await h.poll(); await a.poll();
        const st = h.view.state;
        if (st.phase === 'gameOver') break;
        assert.strictEqual(st.rng, undefined); assert.strictEqual(st.decks, undefined);
        const pid = E.whoMustAct(st), c = byPid[pid];
        if (E.legal(st, pid).indexOf('roll') >= 0) {
          const raw = JSON.parse(await api.store.get('wct:room:' + h.code)).state;
          const guess = E.applyAction(raw, pid, { type: 'roll' }).state.dice;
          const r = await c.act({ type: 'roll' });
          assert.strictEqual(r.json.ok, true, r.text);
          predicted++;
          if (JSON.stringify(c.view.state.dice) === JSON.stringify(guess)) hits++;
        } else await playTurnIfMine(c);
      }
      assert.ok(predicted >= 10, 'enough rolls observed (' + predicted + ')');
      assert.ok(hits <= 3, 'replaying the stored PRNG predicts the dice no better than chance (' + hits + '/' + predicted + ')');
    });

    await check('lobby commands carry a nonce: a retried "Add computer player" adds one bot', async () => {
      const h = await create(api, 'Non', 'hotdog');
      const n = nonceOf();
      const r1 = await h.lobby({ type: 'addBot' }, n);
      const r2 = await h.lobby({ type: 'addBot' }, n);
      assert.strictEqual(r1.json.ok, true); assert.strictEqual(r2.json.dup, true);
      assert.strictEqual(h.view.seats.length, 2);
      await h.leave();
    });

    await check('every key: wct: prefix, TTL in (0, 24 h], refreshed to 24 h by the latest write', async () => {
      await create(api, 'Last', 'hotdog');               // an open lobby, so wct:open / wct:ad exist too
      const list = await api.keysWithTtl();
      assert.ok(list.length > 10);
      for (const [k, ttl] of list) {
        assert.ok(k.indexOf('wct:') === 0, 'prefix: ' + k);
        assert.ok(ttl > 0 && ttl <= MAX_TTL_SEC * 1000, k + ' ttl ' + ttl);
      }
      const fresh = list.filter(([k]) => k === 'wct:room:' + lastGame.code || k === 'wct:seq:' + lastGame.code || k === 'wct:seen:' + lastGame.code);
      assert.strictEqual(fresh.length, 3);
      fresh.forEach(([k, ttl]) => assert.ok(ttl > (MAX_TTL_SEC - 120) * 1000, k + ' should be ~24 h after its last write, is ' + ttl));
      const kinds = new Set(list.map(([k]) => k.split(':')[1]));
      ['room', 'seq', 'seen', 'open', 'ad'].forEach((x) => assert.ok(kinds.has(x), 'saw ' + x + ' keys'));
      const open = list.find(([k]) => k === 'wct:open');
      assert.ok(open[1] > (MAX_TTL_SEC - 120) * 1000, 'wct:open refreshed to 24 h on its last write');
    });
  } finally { await api.close(); }

  // Rate limits use their own server (the main one disables them)
  const rl = await startApi(kind, { noRateLimit: false });
  try {
    await check('rate limits: 12 creates / 10 min per IP, then 429', async () => {
      const hdr = { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' };
      for (let i = 0; i < 12; i++) { const r = await rl.post({ op: 'create', profile: { name: 'R' + i } }, hdr); assert.strictEqual(r.status, 200, r.text); }
      const r = await rl.post({ op: 'create', profile: { name: 'R13' } }, hdr);
      assert.strictEqual(r.status, 429); assert.ok(r.headers.get('retry-after'));
      const other = await rl.post({ op: 'create', profile: { name: 'Other' } }, { 'x-forwarded-for': '198.51.100.9' });
      assert.strictEqual(other.status, 200, 'other IPs unaffected');
      const keys = (await rl.keysWithTtl()).filter(([k]) => k.indexOf('wct:rl:') === 0);
      assert.ok(keys.length >= 2 && keys.every(([k, t]) => t > 0 && t <= 600000 && !k.includes('203.0.113.7')), 'hashed, short TTL');
    });
  } finally { await rl.close(); }
}

const lastGame = { code: null };
async function fullGame(api, opts) {
  const host = await create(api, 'Host', 'hotdog');
  lastGame.code = host.code;
  const a = await join(api, host.code, 'Ann', 'pizza');
  const b = await join(api, host.code, 'Bea', 'train');
  await host.lobby({ type: 'addBot' });
  await host.lobby({ type: 'addBot' });
  if (opts.roundLimit) await host.lobby({ type: 'rules', rules: { roundLimit: opts.roundLimit, freeParking: true } });
  const r = await host.lobby({ type: 'start' });
  assert.strictEqual(r.json.ok, true, r.text);
  const humans = [host, a, b];
  let requests = 6, ticks = 0;
  for (;;) {
    if (++ticks > 30000) throw new Error('game did not finish');
    api.advance(700);
    for (const c of humans) {
      await c.poll(ticks % 6 === 0 ? '&seen=1' : ''); requests++;
      if (await playTurnIfMine(c)) requests++;
    }
    const st = host.view.state;
    if (opts.endAfter && st.phase !== 'gameOver' && st.seq >= opts.endAfter) {
      const e = await host.act({ type: 'endGame' }); requests++;
      assert.strictEqual(e.json.ok, true, e.text);
    }
    if (humans.every((c) => c.view.state.phase === 'gameOver')) break;
  }
  for (const c of humans) await c.poll('&full=1');
  const final = host.view.state;
  // every client agrees on the final state, which is the server's record minus rng/decks
  deepEq(a.view.state, final, 'Ann agrees');
  deepEq(b.view.state, final, 'Bea agrees');
  const raw = JSON.parse(await api.store.get('wct:room:' + host.code));
  deepEq(G.publicState(raw.state), final, 'server record matches');
  assert.ok(typeof raw.state.rng === 'number' && raw.state.decks, 'the server keeps rng/decks');
  // history delivered every action, in order, to every client (no gaps)
  for (const c of humans) {
    for (let s = 1; s <= final.seq; s++) assert.ok(c.seenS.has(s), (c.view.you.pid) + ' missed engine seq ' + s);
  }
  const humanActs = humans.reduce((n, c) => n + c.applied, 0);
  return { actions: final.seq, humanActs: humanActs, autoActs: final.seq - humanActs, rounds: final.round, winner: final.winner, requests: requests };
}

(async function main() {
  const memOnly = process.argv.indexOf('--memory-only') >= 0;
  await suite('memory');
  if (!memOnly) {
    const probe = await startUpstashFake();
    if (probe) { await probe.stop(); await suite('upstash'); }
    else console.log('\n[upstash store] skipped: redis-server not installed');
  }
  console.log('\nserver-api: ' + passed + ' passed, ' + failed + ' failed');
})().catch((e) => { console.error(e); process.exit(1); });
