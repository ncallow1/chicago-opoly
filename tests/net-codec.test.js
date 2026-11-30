'use strict';
/* Node unit tests for CHI.Net codec + sanitizers.  Run: node tests/net-codec.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
require('../js/data.js');
const HAVE_ENGINE = fs.existsSync(path.join(__dirname, '../js/engine.js'));
const HAVE_AI = fs.existsSync(path.join(__dirname, '../js/ai.js'));
if (HAVE_ENGINE) require('../js/engine.js');
if (HAVE_AI) require('../js/ai.js');
const Net = require('../js/net.js');
const CHI = globalThis.CHI;
const D = CHI.DATA;
const T = Net._t;

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
function strip(s, logN) {
  const o = JSON.parse(JSON.stringify(s));
  delete o.rng; delete o.decks;
  // the codec keeps the newest logN lines and clips each to 240 code points (documented in js/net.js)
  o.log = (o.log || []).slice(-logN).map((l) => {
    const cps = Array.from(String(l.text));
    return cps.length > 240 ? Object.assign({}, l, { text: cps.slice(0, 239).join('') + '\u2026' }) : l;
  });
  return o;
}
function bytes(v) { return Buffer.byteLength(JSON.stringify(v), 'utf8'); }
function maxStringBytes(v) {
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8');
  if (v && typeof v === 'object') return Math.max(0, ...Object.values(v).map(maxStringBytes));
  return 0;
}
function depth(v) { return (v && typeof v === 'object') ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0; }
function keysOk(v) {
  if (!v || typeof v !== 'object') return true;
  if (!Array.isArray(v)) for (const k of Object.keys(v)) if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(k)) return false;
  return Object.values(v).every(keysOk);
}

/* ---------------------------------------------------------------- worst-case synthetic state */
const NAMES = ['Alexandria Qui', 'Bartholomew Xu', 'Cassiopeia Lee', 'Desmond Zhaoyi', 'Evangeline Kim', 'Fitzgerald Ozo'];
NAMES.forEach((n) => assert.strictEqual(n.length, 14));
function worstCase() {
  const players = NAMES.map((name, i) => ({
    id: 'p' + (i + 1), name, color: D.COLORS[i], token: D.TOKENS[i].id, isBot: i >= 4,
    cash: 123456 + i, pos: 39 - i, inJail: i % 2 === 0, jailTurns: 2,
    jailCards: i < 2 ? ['chance', 'chest'] : [], bankrupt: false
  }));
  const props = {};
  D.OWNABLE.forEach((idx, k) => {
    const sp = D.SPACES[idx];
    props[String(idx)] = { owner: 'p' + ((k % 6) + 1), houses: sp.type === 'street' ? (k % 2 ? 5 : 4) : 0, mortgaged: sp.type !== 'street' };
  });
  const longLine = (i) => (NAMES[i % 6] + ' paid $2,000 rent to ' + NAMES[(i + 1) % 6] + ' for Magnificent Mile with a hotel. The jackpot is now $1,234,567 (#' + i + ').');
  const log = []; for (let i = 0; i < 80; i++) log.push({ seq: 99900 + i, text: longLine(i) });
  return {
    v: 1, seq: 99999, rng: 4294967295,
    players, props, bank: { houses: 0, hotels: 0 },
    turn: 5, phase: 'debt', dice: [6, 6], doublesCount: 2, canRollAgain: true,
    pending: { idx: 39 },
    auction: { idx: 39, high: 123456, highBidder: 'p3', bidders: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'], cur: 4 },
    debt: {
      pid: 'p6', amount: 123456, creditor: 'many',
      creditors: [{ pid: 'p1', amount: 50 }, { pid: 'p2', amount: 50 }, { pid: 'p3', amount: 50 }, { pid: 'p4', amount: 50 }, { pid: 'p5', amount: 50 }],
      reason: 'Windy City card: you were elected block club president. Pay each player $50.',
      resume: { kind: 'card', after: 'postRoll', dice: [6, 6], step: 3, jailExit: false }
    },
    trade: {
      id: 987654, from: 'p1', to: 'p2',
      give: { cash: 1234567, props: [1, 3, 5, 6, 8, 9, 11, 12, 13, 14, 15, 16, 18, 19], jailCards: 2 },
      get: { cash: 7654321, props: [21, 23, 24, 25, 26, 27, 28, 29, 31, 32, 34, 35, 37, 39], jailCards: 2 }
    },
    decks: { chance: { order: D.CARDS.chance.map((c) => c.id), i: 3 }, chest: { order: D.CARDS.chest.map((c) => c.id), i: 9 } },
    lastCard: { deck: 'chance', id: 'w15', pid: 'p6', seq: 99998 },
    events: [
      { type: 'dice', pid: 'p6', d: [6, 6] },
      { type: 'move', pid: 'p6', from: 28, to: 7, path: 'forward' },
      { type: 'passGo', pid: 'p6' },
      { type: 'pay', from: null, to: 'p6', amount: 200 },
      { type: 'card', pid: 'p6', deck: 'chance', id: 'w15' },
      { type: 'pay', from: 'p6', to: 'p1', amount: 50 },
      { type: 'pay', from: null, to: 'p6', amount: 123456, pot: true },
      { type: 'buy', pid: 'p6', idx: 39, price: 400 },
      { type: 'build', pid: 'p1', idx: 39, houses: 5 },
      { type: 'sell', pid: 'p1', idx: 37, houses: 4 },
      { type: 'mortgage', pid: 'p2', idx: 35, on: true },
      { type: 'jail', pid: 'p3', in: false },
      { type: 'auctionEnd', idx: 39, winner: null, price: 0 },
      { type: 'trade', from: 'p1', to: 'p2', result: 'proposed' },
      { type: 'bankrupt', pid: 'p5', creditor: 'many' }
    ],
    log,
    winner: null,
    options: { startCash: 1500, freeParking: true, roundLimit: 50, timeLimitMin: 90, endsAt: 1764459999999 },
    pot: 1234567, round: 49
  };
}

// Mirrors CHI.Net host flush(): the full merged host presence with worst-case extras.
function hostPresence(state) {
  const cids = ['cq1w2e3r4t5', 'ca9s8d7f6g5', 'cz1x2c3v4b5', 'cm9n8b7v6c5', 'cp0o9i8u7y6', null];
  const ak = {};
  cids.slice(0, 5).forEach((c, i) => { ak[c] = [999999 + i, 'That move is not allowed right now: wait until it is your turn.'.slice(0, 80)]; });
  const probe = {
    cid: 'cq1w2e3r4t5', nm: NAMES[0], tk: 'hotdog', co: '#e4002b', role: 'host', ack: 999999,
    say: { n: 1764459999999, t: 'x'.repeat(40) + ' good game everyone, rematch after this round?!!'.slice(0, 40), at: 1764459999999 },
    hv: 999999, tn: 1764459999999, lb: { started: true, max: 6, cids }, ak, gs: 0
  };
  const room = T.BUDGET - bytes(probe) + 1;
  probe.gs = Net.encodeState(state, { maxBytes: Math.max(600, room) });
  return probe;
}

console.log('net codec');

test('worst case: full host presence <= 3600 bytes, strings <= 1 KiB, keys/depth valid', () => {
  const s = worstCase();
  const pres = hostPresence(s);
  const total = bytes(pres);
  console.log('       worst-case host presence = ' + total + ' bytes (gs ' + bytes(pres.gs) + ', log lines kept ' + (pres.gs.lg || []).length + ', events ' + (pres.gs.ev || []).length + ')');
  assert.ok(total <= 3600, 'total ' + total);
  assert.ok(maxStringBytes(pres) <= 1000, 'string ' + maxStringBytes(pres));
  assert.ok(depth(pres) <= 8, 'depth ' + depth(pres));
  assert.ok(keysOk(pres), 'keys');
  assert.strictEqual(pres.gs.lg.length, 10, 'all 10 log lines must fit in the worst case');
  assert.strictEqual(pres.gs.ev.length, s.events.length, 'all events must fit in the worst case');
});

test('worst case: decode(encode(s)) equals s minus rng/decks with last 10 log lines', () => {
  const s = worstCase();
  const pres = hostPresence(s);
  const back = Net.decodeState(JSON.parse(JSON.stringify(pres.gs)));
  assert.ok(back, 'decoded');
  assert.strictEqual(canon(back), canon(strip(s, 10)));
});

test('worst case with multibyte names and chat still fits (log trimmed, never over budget)', () => {
  const s = worstCase();
  s.players.forEach((p, i) => { p.name = '\u{1F32D}\u{1F355}éè中文名字üöäßç' + i; });
  s.log.forEach((l) => { l.text = l.text.replace(/a/g, 'ä'); });
  const pres = hostPresence(s);
  pres.say.t = '\u{1F600}'.repeat(80);
  const total = bytes(pres);
  console.log('       multibyte host presence = ' + total + ' bytes (log lines kept ' + (pres.gs.lg || []).length + ')');
  assert.ok(total <= 4096, 'hard limit ' + total);
  assert.ok(maxStringBytes(pres) <= 1000);
  const back = Net.decodeState(pres.gs);
  const n = back.log.length;
  assert.ok(n >= 3, 'kept ' + n + ' log lines');
  assert.strictEqual(canon(back), canon(strip(s, n)));
});

test('options/pot/round: classic defaults, legacy options, odd options all round-trip', () => {
  const s = worstCase();
  s.options = { startCash: 1500, freeParking: false, roundLimit: 0, timeLimitMin: 0, endsAt: null }; s.pot = 0; s.round = 1;
  assert.strictEqual(canon(Net.decodeState(Net.encodeState(s))), canon(strip(s, 10)));
  s.options = { startCash: 2000 }; delete s.pot; delete s.round;
  assert.strictEqual(canon(Net.decodeState(Net.encodeState(s))), canon(strip(s, 10)));
  s.options = { startCash: 1500, freeParking: true, extra: 'x', roundLimit: 30 }; s.pot = 15; s.round = 7;
  assert.strictEqual(canon(Net.decodeState(Net.encodeState(s))), canon(strip(s, 10)));
});

test('off-schema engine fields fall back to JSON and still round-trip', () => {
  const s = worstCase();
  s.players[2].stats = { rentPaid: 99 };
  s.players[3].jailCards = ['chance', 'mystery'];
  s.props['39'].note = 'x';
  s.auction.minRaise = 10;
  s.debt.creditor = 'p2'; delete s.debt.creditors; delete s.debt.resume;
  s.trade.note = 'hi';
  s.lastCard = { deck: 'chest', id: 'n9', pid: 'p2', seq: 5, text: 'birthday' };
  s.events.push({ type: 'newThing', pid: 'p1', foo: [1, 2] });
  s.events.push({ type: 'pay', from: 'p1', to: null, amount: 5, reason: 'tax' });
  s.log[79].pid = 'p1';
  s.turnCount = 12;
  s.winner = 'p4';
  const back = Net.decodeState(JSON.parse(JSON.stringify(Net.encodeState(s, { maxBytes: 20000 }))));
  assert.strictEqual(canon(back), canon(strip(s, 10)));
});

test('null-ish sub-objects decode as null; minimal start-of-game state round-trips', () => {
  const s = worstCase();
  Object.assign(s, { pending: null, auction: null, debt: null, trade: null, lastCard: null, dice: null, doublesCount: 0, canRollAgain: false, events: [], log: [] });
  const back = Net.decodeState(Net.encodeState(s));
  assert.strictEqual(canon(back), canon(strip(s, 10)));
});

test('decodeState never throws on garbage / mutated input', () => {
  const base = Net.encodeState(worstCase());
  const junk = [null, undefined, 0, 'x', [], {}, { p: 'x' }, { p: [[1]] }, { p: [['a', 99, 99, 9, 'x', 1, 1, '']] }];
  junk.forEach((j) => { Net.decodeState(j); });
  let r = 1;
  const rnd = () => { r = (r * 1103515245 + 12345) & 0x7fffffff; return r / 0x7fffffff; };
  const vals = [null, -1, 0, 1, 2, 99, 1e12, -1e12, 'p1', '', 'zz', [], [1, 2], {}, true, false, '\u0000<img src=x>'];
  let decodedOk = 0;
  for (let i = 0; i < 3000; i++) {
    const m = JSON.parse(JSON.stringify(base));
    for (let k = 0; k < 3; k++) {
      const keys = Object.keys(m), key = keys[Math.floor(rnd() * keys.length)];
      const v = m[key];
      if (Array.isArray(v) && v.length && rnd() < 0.7) {
        const j = Math.floor(rnd() * v.length);
        if (Array.isArray(v[j]) && v[j].length) v[j][Math.floor(rnd() * v[j].length)] = vals[Math.floor(rnd() * vals.length)];
        else v[j] = vals[Math.floor(rnd() * vals.length)];
      } else if (rnd() < 0.2) delete m[key];
      else m[key] = vals[Math.floor(rnd() * vals.length)];
    }
    const out = Net.decodeState(m);
    if (out) {
      decodedOk++;
      assert.ok(Array.isArray(out.players) && out.players.length >= 1);
      out.players.forEach((p) => assert.ok(/^#[0-9a-fA-F]{6}$/.test(p.color)));
    }
  }
  assert.ok(decodedOk > 0);
});

test('sanitizeAction: accepts schema, rejects junk, strips extras', () => {
  const S = Net.sanitizeAction;
  assert.deepStrictEqual(S({ type: 'roll', evil: 1 }), { type: 'roll' });
  assert.deepStrictEqual(S({ type: 'bid', amount: '120' }), { type: 'bid', amount: 120 });
  assert.strictEqual(S({ type: 'bid', amount: -5 }), null);
  assert.strictEqual(S({ type: 'bid', amount: 1.5 }), null);
  assert.strictEqual(S({ type: 'build', idx: 40 }), null);
  assert.deepStrictEqual(S({ type: 'build', idx: 39 }), { type: 'build', idx: 39 });
  assert.deepStrictEqual(S({ type: 'respondTrade', accept: true }), { type: 'respondTrade', accept: true });
  assert.strictEqual(S({ type: 'respondTrade', accept: 'yes' }), null);
  assert.deepStrictEqual(S({ type: 'proposeTrade', to: 'p2', give: { cash: 10, props: [1, 3] }, get: { props: [], jailCards: 1 } }),
    { type: 'proposeTrade', to: 'p2', give: { cash: 10, props: [1, 3], jailCards: 0 }, get: { cash: 0, props: [], jailCards: 1 } });
  assert.strictEqual(S({ type: 'proposeTrade', to: 'p2', give: { props: [1, 1] }, get: {} }), null);
  assert.strictEqual(S({ type: 'proposeTrade', to: '<b>', give: {}, get: {} }), null);
  assert.strictEqual(S({ type: '__proto__' }), null);
  assert.strictEqual(S({ type: 'x y' }), null);
  assert.strictEqual(S('roll'), null);
  assert.deepStrictEqual(S({ type: 'endGame', reason: 'time' }), { type: 'endGame', reason: 'time' });
  const odd = S({ type: 'futureMove', idx: 3, label: 'ok', obj: { a: 1 }, __proto__x: 1 });
  assert.deepStrictEqual(odd, { type: 'futureMove', idx: 3, label: 'ok', __proto__x: 1 });
  assert.strictEqual(Object.getPrototypeOf(S(JSON.parse('{"type":"roll","__proto__":{"polluted":1}}'))), Object.prototype);
  assert.strictEqual(({}).polluted, undefined);
});

test('sanitizeRules / sanitizeProfile / normalizeCode / cleanName', () => {
  assert.deepStrictEqual(Net.sanitizeRules({ freeParking: true, roundLimit: '30', timeLimitMin: 60, endsAt: 5 }),
    { freeParking: true, roundLimit: 30, timeLimitMin: 60, endsAt: null });
  assert.deepStrictEqual(Net.sanitizeRules({ freeParking: 'yes', roundLimit: -1, timeLimitMin: 1e9 }),
    { freeParking: false, roundLimit: 0, timeLimitMin: 0, endsAt: null });
  assert.deepStrictEqual(Net.sanitizeRules(null), { freeParking: false, roundLimit: 0, timeLimitMin: 0, endsAt: null });
  const p = Net.sanitizeProfile({ name: '  <b>Noah</b>\u202E\u0000 the   Great and Powerful ', color: 'red', token: 'nope' });
  assert.strictEqual(p.name, '<b>Noah</b> th');
  assert.strictEqual(p.color, D.COLORS[0]);
  assert.strictEqual(p.token, D.TOKENS[0].id);
  assert.strictEqual(Net.normalizeCode(' k7qx '), 'K7QX');
  assert.strictEqual(Net.normalizeCode('k7-qx'), 'K7QX');
  assert.strictEqual(Net.normalizeCode('chi-k7qx'), 'K7QX');
  assert.strictEqual(Net.normalizeCode('K0QX'), null);
  assert.strictEqual(Net.normalizeCode('KIQX'), null);
  assert.strictEqual(Net.normalizeCode('K7Q'), null);
  assert.strictEqual(Net.normalizeCode(42), null);
  assert.strictEqual(Net.cleanName('\u{1F32D}'.repeat(20)).length, 28);   // 14 code points (surrogate pairs)
});

test('engine extras pay.toPot / gameOver.reason use compact rows and round-trip', () => {
  const s = worstCase();
  s.events = [
    { type: 'pay', from: 'p1', to: null, amount: 200, toPot: true },
    { type: 'pay', from: null, to: 'p2', amount: 350, pot: true },
    { type: 'pay', from: 'p1', to: 'p2', amount: 26 },
    { type: 'gameOver', winner: 'p3', reason: 'time' },
    { type: 'gameOver', winner: null }
  ];
  const enc = Net.encodeState(s);
  assert.ok(enc.ev.every((row) => row[0] !== 'x'), 'no JSON fallback rows: ' + JSON.stringify(enc.ev));
  assert.deepStrictEqual(enc.ev[0], ['p', 0, -1, 200, 2]);
  assert.deepStrictEqual(enc.ev[2], ['p', 0, 1, 26]);
  assert.strictEqual(canon(Net.decodeState(enc)), canon(strip(s, 10)));
  s.events = [{ type: 'pay', from: 'p1', to: null, amount: 5, toPot: 'yes' }, { type: 'gameOver', winner: 'p1', reason: 7 }];
  const enc2 = Net.encodeState(s);
  assert.ok(enc2.ev.every((row) => row[0] === 'x'), 'odd values fall back to exact JSON');
  assert.strictEqual(canon(Net.decodeState(enc2)), canon(strip(s, 10)));
});

test('client ids are identifier-safe', () => {
  assert.ok(T.validCid('cq1w2e3r4t5'));
  assert.ok(!T.validCid('a-b-c-d'), 'no dashes (cids are used as object keys)');
  assert.ok(!T.validCid('1abc'));
  assert.ok(/^c[a-z0-9]{10}$/.test(Net.clientId()));
});

if (HAVE_ENGINE && HAVE_AI) {
  test('engine games: every state round-trips and fits the budget', () => {
    let steps = 0, maxSize = 0, trimmed = 0, games = 0;
    for (let g = 0; g < 6; g++) {
      const n = 2 + (g % 5);
      let st = CHI.Engine.createGame({
        players: NAMES.slice(0, n).map((name, i) => ({ name, color: D.COLORS[i], token: D.TOKENS[i].id, isBot: true })),
        seed: 1000 + g, rules: { freeParking: g % 2 === 0, roundLimit: g === 3 ? 20 : 0, timeLimitMin: 0, endsAt: null }
      });
      games++;
      for (let i = 0; i < 2500 && st.phase !== 'gameOver'; i++) {
        const pid = CHI.Engine.whoMustAct(st);
        let a = CHI.AI.decide(st, pid);
        let r = a ? CHI.Engine.applyAction(st, pid, a) : { ok: false };
        if (!r.ok) {
          for (const t of ['payDebt', 'roll', 'endTurn', 'pass', 'auction', 'bankrupt']) {
            r = CHI.Engine.applyAction(st, pid, t === 'respondTrade' ? { type: t, accept: false } : { type: t });
            if (r.ok) break;
          }
          if (!r.ok && st.trade) r = CHI.Engine.applyAction(st, pid, { type: 'respondTrade', accept: false });
        }
        assert.ok(r.ok, 'stuck at ' + st.phase);
        st = r.state;
        const pres = hostPresence(st);
        const size = bytes(pres);
        maxSize = Math.max(maxSize, size);
        assert.ok(size <= 3600, 'size ' + size + ' at seq ' + st.seq);
        const back = Net.decodeState(JSON.parse(JSON.stringify(pres.gs)));
        const keep = back.log.length;
        if (keep < Math.min(10, st.log.length)) trimmed++;
        assert.strictEqual(canon(back), canon(strip(st, keep)), 'round trip at seq ' + st.seq);
        // read-only helpers work identically on the decoded view
        st.players.forEach((p) => {
          assert.deepStrictEqual(CHI.Engine.legal(back, p.id), CHI.Engine.legal(st, p.id));
          assert.strictEqual(CHI.Engine.netWorth(back, p.id), CHI.Engine.netWorth(st, p.id));
        });
        assert.strictEqual(CHI.Engine.whoMustAct(back), CHI.Engine.whoMustAct(st));
        D.OWNABLE.forEach((idx) => assert.strictEqual(CHI.Engine.rentFor(back, idx, 7), CHI.Engine.rentFor(st, idx, 7)));
        steps++;
      }
    }
    console.log('       ' + games + ' engine games, ' + steps + ' states checked, max host presence ' + maxSize + ' bytes, log trimmed in ' + trimmed);
  });
} else console.log('  (skipping engine round-trip test: engine.js/ai.js not present yet)');

// the retired room transport must be inert: never connects, never throws
(async () => {
  try {
    assert.strictEqual(await Net.available(), false);
    await assert.rejects(Net.host({ name: 'x' }), (e) => e.code === 'unavailable');
    await assert.rejects(Net.join('K7QX', { name: 'x' }), (e) => e.code === 'unavailable');
    const got = await new Promise((resolve) => { Net.watchOpenGames(resolve); });
    assert.deepStrictEqual(got, []);
    passed++; console.log('  ok  disabled transport: available() false, host/join reject, no open games');
  } catch (e) { failed++; console.log('  FAIL disabled transport\n       ' + (e && e.stack || e)); }
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})();
