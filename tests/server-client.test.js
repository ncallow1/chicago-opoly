'use strict';
/* js/net-http.js (CHI.NetHttp) in isolated fake-browser contexts (node:vm) against a real server/dev.js instance
 * with fast pacing.   node tests/server-client.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('crypto');
require('../js/data.js'); require('../js/engine.js'); require('../js/ai.js');
const E = globalThis.CHI.Engine, AI = globalThis.CHI.AI;
const G = require('../server/lib/game');
const { createDevServer } = require('../server/dev');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'net-http.js'), 'utf8');
let passed = 0;
async function check(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ok   ' + name + '  (' + (Date.now() - t0) + ' ms)'); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + (e && e.stack || e)); process.exitCode = 1; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const plain = (x) => JSON.parse(JSON.stringify(x));      // values made inside a vm context have foreign prototypes
async function until(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + (what || 'condition'));
    await sleep(20);
  }
}

// A fake browser tab: own globals, own localStorage, fetch bound to the dev server, optional fault injection.
function browser(base, opts) {
  opts = opts || {};
  const store = new Map();
  const listeners = {};
  const doc = {
    hidden: false,
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); },
    removeEventListener: (t, f) => { listeners[t] = (listeners[t] || []).filter((x) => x !== f); }
  };
  const tab = {
    faults: 0,            // fail the next N fetches before they reach the server
    lostReplies: 0,       // let the next N requests reach the server, then drop the reply
    requests: [],
    console: console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, JSON, Math, Date,
    AbortController, URL, crypto: webcrypto, Uint32Array,
    location: { protocol: opts.protocol || 'http:', hostname: opts.hostname || '127.0.0.1', href: base + '/' },
    document: doc,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); },
      removeItem: (k) => { store.delete(k); }, key: (i) => Array.from(store.keys())[i] || null, get length() { return store.size; }
    },
    fetch: async (url, init) => {
      tab.requests.push((init && init.method || 'GET') + ' ' + url);
      if (tab.faults > 0) { tab.faults--; throw new TypeError('Failed to fetch'); }
      const res = await fetch(base + url, init);
      if (tab.lostReplies > 0) { tab.lostReplies--; await res.text(); throw new TypeError('Failed to fetch'); }
      return res;
    },
    setHidden: (h) => { doc.hidden = h; (listeners.visibilitychange || []).forEach((f) => f()); }
  };
  tab.window = tab;
  vm.createContext(tab);
  vm.runInContext(SRC, tab, { filename: 'net-http.js' });
  tab.N = tab.CHI.NetHttp;
  tab.store = store;
  return tab;
}

// Plays a session like a person: when the view says it's our decision, act (AI choice, then fallbacks).
function autoPlayer(sess, label) {
  const p = { sess, label, events: [], views: 0, acting: false, acts: 0, stop: false };
  function step() {
    if (p.stop || p.acting) return;
    const v = sess.view();
    const st = v && v.state;
    if (!st || st.phase === 'gameOver' || !v.you.pid || E.whoMustAct(st) !== v.you.pid) return;
    p.acting = true;
    const tries = [];
    let a = null;
    try { a = AI.decide(st, v.you.pid); } catch (e) { a = null; }
    if (a && a.type !== 'endGame') tries.push(a);
    tries.push(...G.fallbackActions(st, v.you.pid));
    (async () => {
      for (const t of tries) { const r = await sess.send(t); if (r.ok) { p.acts++; break; } }
      p.acting = false;
      step();
    })();
  }
  sess.onChange((ev) => {
    if (ev && Array.isArray(ev.events)) { p.events.push(...ev.events); p.views++; }
    step();
  });
  p.kick = step;
  return p;
}

(async function main() {
  const server = createDevServer({ timing: { botMs: 40, fastMs: 20, idleMs: 1500, leftMs: 300 }, noRateLimit: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    await check('available(): true here; false on file://, on claude.ai hosts, and when /api is missing', async () => {
      assert.strictEqual(await browser(base).N.available(), true);
      assert.strictEqual(await browser(base, { protocol: 'file:' }).N.available(), false);
      assert.strictEqual(await browser(base, { hostname: 'claude.ai' }).N.available(), false);
      assert.strictEqual(await browser(base, { hostname: 'abc.claudeusercontent.com' }).N.available(), false);
      const b = browser(base); b.fetch = async () => new Response('<html>404</html>', { status: 404 });
      assert.strictEqual(await b.N.available(), false);
    });

    await check('watchOpenGames lists a lobby, pauses while a session is open, unsubscribes', async () => {
      const hostTab = browser(base), menuTab = browser(base);
      const lists = [];
      const unwatch = menuTab.N.watchOpenGames((l) => lists.push(l));
      const h = await hostTab.N.host({ name: 'Watcher', token: 'hotdog', color: '#e4002b' });
      await until(() => lists.some((l) => l.some((g) => g.code === h.code && g.hostName === 'Watcher')), 8000, 'lobby listed');
      const before = menuTab.requests.filter((r) => r.includes('/api/open')).length;
      const g = await menuTab.N.join(h.code, { name: 'Joiner' });          // a live session pauses the watcher
      await sleep(3500);
      assert.strictEqual(menuTab.requests.filter((r) => r.includes('/api/open')).length, before, 'no /api/open while in a game');
      g.close(); unwatch();
      await h.leave();
    });

    await check('full online game: host + 2 guests (3 tabs) + 2 bots to the end; every tab gets every event, in order', async () => {
      const tabs = [browser(base), browser(base), browser(base)];
      const host = await tabs[0].N.host({ name: 'Host', token: 'hotdog', color: '#e4002b' });
      const g1 = await tabs[1].N.join(host.code.toLowerCase(), { name: 'Ann', token: 'pizza' });
      const g2 = await tabs[2].N.join(host.code, { name: 'Bea', token: 'train' });
      assert.strictEqual(host.isHost(), true); assert.strictEqual(g1.isHost(), false);
      assert.strictEqual(g1.mySeat(), 1); assert.strictEqual(g2.mySeat(), 2);
      let r = await g1.lobbyCmd({ type: 'start' });
      assert.strictEqual(r.ok, false);
      for (const c of [{ type: 'addBot' }, { type: 'addBot' }, { type: 'rules', rules: { roundLimit: 8, freeParking: true } }]) {
        r = await host.lobbyCmd(c); assert.strictEqual(r.ok, true, r.error);
      }
      await until(() => g2.view().seats.length === 5 && g2.view().rules.roundLimit === 8, 5000, 'guests see the lobby');
      const players = [autoPlayer(host, 'host'), autoPlayer(g1, 'ann'), autoPlayer(g2, 'bea')];
      r = await host.lobbyCmd({ type: 'start' });
      assert.strictEqual(r.ok, true, r.error);
      players.forEach((p) => p.kick());
      await until(() => [host, g1, g2].every((s) => s.view().state && s.view().state.phase === 'gameOver'), 120000, 'game over everywhere');
      const finals = [host, g1, g2].map((s) => { const st = Object.assign({}, s.view().state); delete st.events; return JSON.stringify(st); });
      assert.strictEqual(finals[1], finals[0]); assert.strictEqual(finals[2], finals[0]);
      const streams = players.map((p) => JSON.stringify(p.events));
      assert.strictEqual(streams[1], streams[0], 'Ann saw the same event stream as the host');
      assert.strictEqual(streams[2], streams[0], 'Bea saw the same event stream as the host');
      const dice = players[0].events.filter((e) => e.type === 'dice').length;
      const final = host.view().state;
      assert.ok(dice > 20 && players[0].events.some((e) => e.type === 'gameOver'), 'a whole game of events (' + dice + ' dice rolls)');
      console.log('       ' + final.seq + ' actions, ' + final.round + ' rounds; humans ' + players.map((p) => p.acts).join('/') + ' acts; ' +
        players[0].views + ' views for the host; winner ' + final.winner);
      players.forEach((p) => { p.stop = true; });
      [host, g1, g2].forEach((s) => s.close());
    });

    await check('reconnect: failures -> reconnecting -> ok, then new views again', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Rita' });
      const g = await t2.N.join(h.code, { name: 'Gus' });
      const conns = [];
      g.onChange((ev) => { if (ev && ev.connection) conns.push(ev.connection); });
      t2.faults = 4;
      await until(() => conns.includes('reconnecting'), 10000, 'reconnecting');
      await until(() => conns[conns.length - 1] === 'ok', 20000, 'back to ok');
      assert.strictEqual(g.connection(), 'ok');
      await h.lobbyCmd({ type: 'addBot' });
      await until(() => g.view().seats.length === 3, 8000, 'new view after reconnect');
      g.close(); await h.leave();
    });

    await check('a lost reply is retried with the same nonce: applied exactly once', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Ned' });
      const g = await t2.N.join(h.code, { name: 'Ola' });
      await h.lobbyCmd({ type: 'start' });
      await until(() => h.view().state, 5000, 'started');
      const seq0 = h.view().state.seq;
      t1.lostReplies = 1;                       // the server applies the roll, the reply is lost, the client retries
      const r = await h.send({ type: 'roll' });
      assert.strictEqual(r.ok, true, r.error);
      await until(() => g.view().state && g.view().state.seq >= seq0 + 1, 5000, 'guest sees it');
      assert.strictEqual(h.view().state.seq, seq0 + 1, 'one roll, not two');
      h.close(); g.close();
    });

    await check('lost reply on a lobby command: retried with its nonce -> ONE bot; chat is never auto-retried', async () => {
      const t1 = browser(base);
      const h = await t1.N.host({ name: 'Lou' });
      t1.lostReplies = 1;                       // the server adds the bot, the reply is lost, the client retries
      const r = await h.lobbyCmd({ type: 'addBot' });
      assert.strictEqual(r.ok, true, r.error);
      assert.strictEqual(h.view().seats.length, 2, 'one click, one bot');
      const before = t1.requests.filter((x) => x.startsWith('POST')).length;
      t1.lostReplies = 1;
      const c = await h.say('hello once');
      assert.strictEqual(c.ok, false, 'a lost chat reply is reported, not re-sent');
      assert.strictEqual(t1.requests.filter((x) => x.startsWith('POST')).length - before, 1);
      await sleep(1700);
      await h.lobbyCmd({ type: 'rules', rules: {} });
      assert.strictEqual(h.view().chat.filter((l) => l.text === 'hello once').length, 1, 'the line exists exactly once');
      await h.leave();
    });

    await check('removed by the host: the guest session ends with view.kicked', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Kai' });
      const g = await t2.N.join(h.code, { name: 'Out' });
      let closed = null;
      g.onChange((ev) => { if (ev && ev.closed) closed = ev; });
      await h.lobbyCmd({ type: 'removeSeat', seat: 1 });
      await until(() => closed, 8000, 'closed event');
      assert.strictEqual(g.view().kicked, true); assert.strictEqual(closed.reason, 'kicked');
      assert.deepStrictEqual(plain(t2.N.resumeInfo()), []);
      await h.leave();
    });

    await check('resume: explicit resumeInfo and saved credentials reclaim the seat; 3-arg join without resume does not', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Hana' });
      const g = await t2.N.join(h.code, { name: 'Ivo' });
      await h.lobbyCmd({ type: 'addBot' });
      await h.lobbyCmd({ type: 'start' });
      await until(() => g.view().state, 5000, 'started');
      const info = g.resumeInfo();
      assert.deepStrictEqual(Object.keys(info).sort(), ['cid', 'code', 'secret']);
      assert.deepStrictEqual(plain(t2.N.resumeInfo().map((x) => x.code)), [h.code]);
      g.close();                                                    // "reload"
      const t2b = browser(base);                                    // fresh tab without storage
      const back = await t2b.N.join(h.code, { name: 'Ivo' }, info);
      assert.strictEqual(back.cid, g.cid); assert.strictEqual(back.mySeat(), 1); assert.strictEqual(back.view().you.pid, 'p2');
      back.close();
      const again = await t2.N.join(h.code, { name: 'Ivo' });      // same tab storage, 2-arg form
      assert.strictEqual(again.cid, g.cid);
      again.close();
      const fresh = await t2.N.join(h.code, { name: 'Ivo' }, undefined);
      assert.notStrictEqual(fresh.cid, g.cid); assert.strictEqual(fresh.mySeat(), null, 'a new identity watches');
      fresh.close(); h.close();
    });

    await check('idle auto-play (server idle 1.5 s): autoPlayAt in the view, then the server moves for the idle seat', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Idle' });
      const g = await t2.N.join(h.code, { name: 'Watch' });
      await h.lobbyCmd({ type: 'start' });
      const v = h.view();                          // from the start response (the guest polls the lobby only every 1.5 s)
      assert.strictEqual(v.state.seq, 0);
      assert.ok(typeof v.autoPlayAt === 'number' && v.autoPlayAt - v.now === 1500, 'autoPlayAt = last action + idle time');
      await until(() => g.view().state && g.view().state.seq >= 1, 6000, 'auto-played');
      const seen = Date.now() + g.clockOffset();
      assert.ok(seen >= v.autoPlayAt - 50, 'not before autoPlayAt: seen ' + seen + ' autoPlayAt ' + v.autoPlayAt + ' now ' + v.now + ' state.seq ' + g.view().state.seq);
      assert.ok(g.view().state.events.some((e) => e.type === 'dice'), 'the idle seat rolled (events delivered)');
      h.close(); g.close();
    });

    await check('host leaves the lobby: guest session ends with closed, credentials forgotten', async () => {
      const t1 = browser(base), t2 = browser(base);
      const h = await t1.N.host({ name: 'Bye' });
      const g = await t2.N.join(h.code, { name: 'Left' });
      let closed = null;
      g.onChange((ev) => { if (ev && ev.closed) closed = ev; });
      await h.leave();
      await until(() => closed, 8000, 'closed event');
      assert.strictEqual(g.view().closed, true);
      assert.deepStrictEqual(plain(t2.N.resumeInfo()), []);
      assert.deepStrictEqual(plain(t1.N.resumeInfo()), [], 'host forgot its lobby');
      const r = await g.send({ type: 'roll' });
      assert.strictEqual(r.ok, false);
      await assert.rejects(() => t2.N.join(h.code, { name: 'Late' }), (e) => e.closed === true && e.status === 410);
    });

    await check('errors: bad code rejected locally; unknown game -> not_found (closed)', async () => {
      const t = browser(base);
      await assert.rejects(() => t.N.join('O0', {}), (e) => e.code === 'bad_request');
      await assert.rejects(() => t.N.join('ZZZZ', {}), (e) => e.status === 404 && e.code === 'not_found' && e.closed === true);
    });

    await check('hidden tab polls slowly; becoming visible polls at once', async () => {
      const t1 = browser(base);
      const h = await t1.N.host({ name: 'Vis' });
      await sleep(200);
      t1.setHidden(true);
      await sleep(1600);                           // let the current lobby-rate poll finish
      const n0 = t1.requests.length;
      await sleep(3000);
      assert.ok(t1.requests.length - n0 <= 1, 'at most one poll in 3 s while hidden (' + (t1.requests.length - n0) + ')');
      const n1 = t1.requests.length;
      t1.setHidden(false);
      await sleep(300);
      assert.ok(t1.requests.length > n1, 'polled right after becoming visible');
      await h.leave();
    });
    await check('a quiet spectator dropped by the server rejoins transparently (new identity, no "closed")', async () => {
      const s2 = createDevServer({ timing: { botMs: 40, fastMs: 20, awayMs: 2500 }, noRateLimit: true });
      await new Promise((r) => s2.listen(0, '127.0.0.1', r));
      const b2 = 'http://127.0.0.1:' + s2.address().port;
      try {
        const t1 = browser(b2), t2 = browser(b2);
        const h = await t1.N.host({ name: 'Bot host' });
        await h.lobbyCmd({ type: 'addBot' }); await h.lobbyCmd({ type: 'addBot' });
        await h.lobbyCmd({ type: 'start' });         // the host's page keeps polling (its writes prune quiet members)
        const sp = await t2.N.join(h.code, { name: 'Watcher' });
        const cid0 = sp.cid;
        let closed = false;
        sp.onChange((ev) => { if (ev && ev.closed) closed = true; });
        t2.setHidden(true);                         // 5 s between polls: longer than the 2.5 s away time
        await until(() => sp.cid !== cid0, 20000, 'rejoined with a new identity');
        t2.setHidden(false);
        await h.say('still there?');
        await until(() => (sp.view().chat || []).some((l) => l.text === 'still there?'), 8000, 'still receiving the game');
        assert.strictEqual(sp.view().you.cid, sp.cid);
        assert.strictEqual(closed, false); assert.strictEqual(sp.mySeat(), null);
        sp.close(); h.close();
      } finally { await new Promise((r) => s2.close(r)); }
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
  console.log(process.exitCode ? 'server-client: FAILED' : 'server-client: all ' + passed + ' checks passed');
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error(e); process.exit(1); });
