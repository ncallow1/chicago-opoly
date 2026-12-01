'use strict';
/* Fuzz / simulation harness for CHI.Engine.
   Plays full games with a random-legal-action policy (biased toward progress) and checks invariants,
   legal()/applyAction agreement, purity, JSON round-tripping and money conservation after EVERY action.
   Used by tests/engine.test.js; also runnable alone:  node tests/engine-fuzz.js [games] [seed]        */
const assert = require('assert');
require('../js/data.js');
require('../js/engine.js');
const E = globalThis.CHI.Engine;
const D = globalThis.CHI.DATA;

function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (R, arr) => arr[Math.floor(R() * arr.length)];
function weighted(R, w) {
  const keys = Object.keys(w).filter(k => w[k] > 0);
  let total = 0;
  keys.forEach(k => { total += w[k]; });
  let x = R() * total;
  for (const k of keys) { x -= w[k]; if (x < 0) return k; }
  return keys[keys.length - 1];
}

const MANAGE = ['build', 'sell', 'mortgage', 'unmortgage'];
const KNOWN_EVENTS = new Set(['dice', 'move', 'card', 'pay', 'buy', 'build', 'sell', 'mortgage', 'jail', 'passGo',
  'auctionEnd', 'trade', 'bankrupt', 'gameOver', 'handover', 'bills']);
const PHASES = new Set(['preRoll', 'buy', 'auction', 'debt', 'postRoll', 'gameOver']);
const ALL_IDS = {}, JAIL_ID = {};
['chance', 'chest'].forEach(d => {
  ALL_IDS[d] = D.CARDS[d].map(c => c.id).sort();
  JAIL_ID[d] = D.CARDS[d].find(c => c.fx.type === 'jailFree').id;
});

// ---------------------------------------------------------------- invariants
// True iff x is made only of null/strings/booleans/finite numbers/arrays/plain objects (so it
// round-trips through JSON exactly). With freeze=true it also deep-freezes x on the way.
function plainJSON(x, freeze) {
  if (x === null) return true;
  const t = typeof x;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return isFinite(x);
  if (t !== 'object') return false;
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) if (!plainJSON(x[i], freeze)) return false;
  } else {
    if (Object.getPrototypeOf(x) !== Object.prototype) return false;
    for (const k in x) if (!plainJSON(x[k], freeze)) return false;
  }
  if (freeze) Object.freeze(x);
  return true;
}
// Slow path only used to explain a failure.
function findNonJSON(x, path) {
  if (x === null || typeof x === 'string' || typeof x === 'boolean') return null;
  if (typeof x === 'number') return isFinite(x) ? null : path;
  if (typeof x !== 'object') return path;
  if (!Array.isArray(x) && Object.getPrototypeOf(x) !== Object.prototype) return path;
  for (const k of Object.keys(x)) { const p = findNonJSON(x[k], path + '.' + k); if (p) return p; }
  return null;
}
function jsonSafe(x, path, freeze) {
  if (!plainJSON(x, !!freeze)) assert.fail('state is not plain JSON at ' + findNonJSON(x, path || 'state'));
}

function invariants(s) {
  const ids = new Set(s.players.map(p => p.id));
  const held = { chance: 0, chest: 0 };
  s.players.forEach(p => {
    assert(Number.isInteger(p.cash) && p.cash >= 0, 'cash must be a non-negative integer: ' + p.id + '=' + p.cash);
    assert(Number.isInteger(p.pos) && p.pos >= 0 && p.pos < 40, 'pos');
    assert(Number.isInteger(p.jailTurns) && p.jailTurns >= 0 && p.jailTurns <= 2, 'jailTurns 0..2');
    assert(Array.isArray(p.jailCards), 'jailCards array');
    p.jailCards.forEach(d => { assert(d === 'chance' || d === 'chest', 'jail card deck'); held[d]++; });
    if (p.inJail) assert.strictEqual(p.pos, 10, 'jailed player sits on the jail space');
    // paper money: the wallet always adds up to the player's cash
    assert(Array.isArray(p.bills) && p.bills.length === E.DENOMS.length, 'bills array for ' + p.id);
    p.bills.forEach(n => assert(Number.isInteger(n) && n >= 0, 'bill counts are non-negative integers'));
    assert.strictEqual(E.billsTotal(p.bills), p.cash, 'bills add up to cash for ' + p.id);
    if (p.bankrupt) {
      assert.strictEqual(p.cash, 0, 'bankrupt cash');
      assert.strictEqual(p.jailCards.length, 0, 'bankrupt cards');
      assert.strictEqual(p.inJail, false, 'bankrupt not jailed');
    }
  });
  assert(held.chance <= 1 && held.chest <= 1 && held.chance + held.chest <= 2, 'at most one held jail card per deck');
  ['chance', 'chest'].forEach(d => {
    const dk = s.decks[d];
    const all = dk.order.slice();
    if (held[d]) all.push(JAIL_ID[d]);
    assert.deepStrictEqual(all.sort(), ALL_IDS[d], d + ' deck: every card exactly once across deck + hands');
    assert(Number.isInteger(dk.i) && dk.i >= 0 && dk.i <= dk.order.length, 'deck index');
  });
  let houses = 0, hotels = 0;
  D.OWNABLE.forEach(i => {
    const pr = s.props[i];
    assert(pr, 'prop entry ' + i);
    assert(pr.owner === null || ids.has(pr.owner), 'owner id');
    if (pr.owner) assert(!E.player(s, pr.owner).bankrupt, 'bankrupt players own nothing');
    assert(Number.isInteger(pr.houses) && pr.houses >= 0 && pr.houses <= 5, 'houses 0..5');
    assert(typeof pr.mortgaged === 'boolean', 'mortgaged bool');
    if (pr.houses > 0) { assert.strictEqual(D.SPACES[i].type, 'street', 'buildings only on streets'); assert(!pr.mortgaged, 'built lot not mortgaged'); }
    if (!pr.owner) { assert.strictEqual(pr.houses, 0, 'unowned has no houses'); assert.strictEqual(pr.mortgaged, false, 'unowned not mortgaged'); }
    if (pr.houses === 5) hotels++; else houses += pr.houses;
  });
  assert(s.bank.houses >= 0 && s.bank.houses <= 32 && s.bank.hotels >= 0 && s.bank.hotels <= 12, 'bank supply range');
  assert.strictEqual(houses + s.bank.houses, 32, 'houses on board + bank = 32');
  assert.strictEqual(hotels + s.bank.hotels, 12, 'hotels on board + bank = 12');
  Object.keys(D.GROUPS).forEach(g => {
    const ms = D.GROUPS[g].members, hs = ms.map(m => s.props[m].houses);
    if (hs.some(h => h > 0)) {
      const owner = s.props[ms[0]].owner;
      assert(owner && ms.every(m => s.props[m].owner === owner), 'buildings only on a fully owned set');
      assert(ms.every(m => !s.props[m].mortgaged), 'no building on a set with a mortgage');
      assert(Math.max.apply(null, hs) - Math.min.apply(null, hs) <= 1, 'even building in ' + g + ': ' + hs);
    }
  });
  assert(PHASES.has(s.phase), 'phase');
  assert(Number.isInteger(s.turn) && s.turn >= 0 && s.turn < s.players.length, 'turn index');
  assert(Number.isInteger(s.seq) && s.seq >= 0, 'seq');
  assert(Number.isInteger(s.pot) && s.pot >= 0, 'pot');
  if (!s.options.freeParking) assert.strictEqual(s.pot, 0, 'pot stays 0 with the rule off');
  assert(Number.isInteger(s.round) && s.round >= 1, 'round');
  if (s.options.roundLimit) assert(s.round <= s.options.roundLimit, 'round within limit');
  if (s.dice) assert(s.dice.length === 2 && s.dice.every(d => Number.isInteger(d) && d >= 1 && d <= 6), 'dice');
  assert(Array.isArray(s.events), 'events');
  s.events.forEach(e => assert(KNOWN_EVENTS.has(e.type), 'unknown event ' + e.type));
  s.events.filter(e => e.type === 'handover').forEach(e => {
    assert(Number.isInteger(e.amount) && e.amount > 0, 'handover amount');
    const t = E.billsTotal(e.bills);
    assert(t >= e.amount, 'handed bills cover the amount');
    assert.strictEqual(E.billsTotal(e.change), t - e.amount, 'change is the difference');
    e.bills.forEach((n, k) => { if (n > 0) assert(t - E.DENOMS[k] < e.amount, 'no unneeded bill handed over'); });
  });
  s.events.filter(e => e.type === 'dice' && e.power != null).forEach(e => {
    assert(e.power >= 0 && e.power <= 1 && e.spin >= -1 && e.spin <= 1, 'dice skill in range');
  });
  assert(Array.isArray(s.log) && s.log.length <= 80, 'log length');
  s.log.forEach(l => assert(typeof l.text === 'string' && l.text.length && Number.isInteger(l.seq), 'log entry'));
  if (s.phase === 'gameOver') {
    assert(s.winner === null || (ids.has(s.winner) && !E.player(s, s.winner).bankrupt), 'winner');
    assert(s.trade === null && s.auction === null && s.debt === null && s.pending === null, 'nothing pending at game over');
    assert.strictEqual(E.whoMustAct(s), null, 'no one acts after game over');
    assert.deepStrictEqual(E.legal(s, s.players[0].id), [], 'no legal actions after game over');
    return;
  }
  assert.strictEqual(s.winner, null, 'no winner yet');
  assert(!s.players[s.turn].bankrupt, 'turn points at a non-bankrupt player');
  const w = E.whoMustAct(s);
  assert(w && ids.has(w) && !E.player(s, w).bankrupt, 'whoMustAct is an active player');
  assert(s.players.filter(p => !p.bankrupt).length >= 2, 'at least two active players while playing');
  assert.strictEqual(!!s.pending, s.phase === 'buy', 'pending iff buy');
  assert.strictEqual(!!s.auction, s.phase === 'auction', 'auction iff auction phase');
  assert.strictEqual(!!s.debt, s.phase === 'debt', 'debt iff debt phase');
  if (s.pending) assert.strictEqual(s.props[s.pending.idx].owner, null, 'pending lot unowned');
  if (s.auction) {
    const A = s.auction;
    assert(A.bidders.length >= 1 && A.cur >= 0 && A.cur < A.bidders.length, 'auction cursor');
    assert.strictEqual(new Set(A.bidders).size, A.bidders.length, 'unique bidders');
    A.bidders.forEach(b => assert(!E.player(s, b).bankrupt, 'bidder active'));
    assert.strictEqual(s.props[A.idx].owner, null, 'auctioned lot unowned');
    if (A.highBidder) { assert(A.bidders.includes(A.highBidder), 'high bidder still in'); assert(A.high > 0); } else assert.strictEqual(A.high, 0);
  }
  if (s.debt) {
    const d = s.debt;
    assert(Number.isInteger(d.amount) && d.amount > 0, 'debt amount');
    assert(!E.player(s, d.pid).bankrupt, 'debtor active');
    assert(typeof d.reason === 'string' && d.reason.length, 'debt reason');
    if (d.creditor === 'many') {
      assert.strictEqual(d.creditors.reduce((a, c) => a + c.amount, 0), d.amount, 'many: creditor amounts add up');
    } else if (d.creditor !== null) {
      assert(ids.has(d.creditor) && d.creditor !== d.pid && !E.player(s, d.creditor).bankrupt, 'creditor');
    }
  }
  if (s.trade) {
    assert(s.phase === 'preRoll' || s.phase === 'postRoll', 'trades only before/after rolling');
    assert.strictEqual(s.trade.from, s.players[s.turn].id, 'only the current player proposes');
    assert(E.validateTrade(s, s.trade).ok, 'pending trade stays valid');
  }
  if (s.canRollAgain) assert.strictEqual(s.phase, 'postRoll', 'canRollAgain only in postRoll');
  assert(s.doublesCount >= 0 && s.doublesCount <= 2, 'doublesCount');
}

// Money conservation: money in circulation (all cash + pot) changes only by flows to/from the bank,
// and every flow is visible as an event. Returns nothing; throws on mismatch.
function checkMoney(prev, next) {
  let issued = 0, retired = 0, intoPot = 0, outOfPot = 0;
  for (const e of next.events) {
    switch (e.type) {
      case 'pay':
        assert(Number.isInteger(e.amount) && e.amount > 0, 'pay amount');
        assert(e.from || e.to, 'pay has a side');
        if (e.toPot) { assert(next.options.freeParking && e.from && !e.to, 'toPot shape'); intoPot += e.amount; }
        else if (e.pot) { assert(next.options.freeParking && e.to && !e.from, 'jackpot shape'); outOfPot += e.amount; }
        else if (!e.from) issued += e.amount;
        else if (!e.to) retired += e.amount;
        break;
      case 'passGo': issued += 200; break;
      case 'buy': assert.strictEqual(e.price, D.SPACES[e.idx].price, 'buy price'); retired += e.price; break;
      case 'auctionEnd': if (e.winner) retired += e.price; else assert.strictEqual(e.price, 0); break;
      case 'build': retired += E.buildCost(e.idx); break;
      case 'sell': issued += (prev.props[e.idx].houses - e.houses) * E.buildCost(e.idx) / 2; break;
      case 'mortgage': if (e.on) issued += E.mortgageValue(e.idx); else retired += E.unmortgageCost(e.idx); break;
    }
  }
  const circ = s => s.players.reduce((a, p) => a + p.cash, 0) + s.pot;
  assert.strictEqual(circ(next) - circ(prev), issued - retired, 'money in circulation changed without a matching bank flow');
  assert.strictEqual(next.pot - prev.pot, intoPot - outOfPot, 'pot changed without matching events');
}

// What a remote client holds: the net codec drops rng and decks, may drop debt.resume and events, and
// keeps only the newest log lines. Every read-only helper must answer exactly as on the host's state.
function remoteView(s) {
  const v = JSON.parse(JSON.stringify(s));
  delete v.rng;
  delete v.decks;
  if (v.debt) delete v.debt.resume;
  v.events = [];
  v.log = v.log.slice(-10);
  return v;
}
function viewCheck(s) {
  const v = remoteView(s);
  assert.strictEqual(E.whoMustAct(v), E.whoMustAct(s), 'view: whoMustAct');
  assert.strictEqual(E.currentPlayer(v).id, E.currentPlayer(s).id, 'view: currentPlayer');
  s.players.forEach(p => {
    assert.deepStrictEqual(E.legal(v, p.id), E.legal(s, p.id), 'view: legal(' + p.id + ')');
    assert.deepStrictEqual(E.manageable(v, p.id), E.manageable(s, p.id), 'view: manageable(' + p.id + ')');
    assert.strictEqual(E.netWorth(v, p.id), E.netWorth(s, p.id), 'view: netWorth');
    assert.strictEqual(E.liquidValue(v, p.id), E.liquidValue(s, p.id), 'view: liquidValue');
    assert.deepStrictEqual(E.propsOf(v, p.id), E.propsOf(s, p.id), 'view: propsOf');
  });
  D.OWNABLE.forEach(i => {
    assert.strictEqual(E.rentFor(v, i), E.rentFor(s, i), 'view: rentFor(' + i + ')');
    const owner = s.props[i].owner || s.players[s.turn].id;
    ['canBuild', 'canSell', 'canMortgage', 'canUnmortgage'].forEach(fn => {
      assert.deepStrictEqual(E[fn](v, owner, i), E[fn](s, owner, i), 'view: ' + fn + '(' + i + ')');
    });
  });
  if (s.trade) assert.deepStrictEqual(E.validateTrade(v, s.trade), E.validateTrade(s, s.trade), 'view: validateTrade');
}

// ---------------------------------------------------------------- action construction
function groupBuilt(s, idx) {
  const g = D.SPACES[idx].group;
  return D.SPACES[idx].type === 'street' && D.GROUPS[g].members.some(m => s.props[m].houses > 0);
}
function singleItemTrades(s, pid) {
  const out = [];
  s.players.filter(q => !q.bankrupt && q.id !== pid).forEach(q => {
    const c = [{ give: { cash: 1 } }, { get: { cash: 1 } }, { give: { jailCards: 1 } }, { get: { jailCards: 1 } }];
    E.propsOf(s, pid).forEach(i => c.push({ give: { props: [i] } }));
    E.propsOf(s, q.id).forEach(i => c.push({ get: { props: [i] } }));
    c.forEach(x => out.push({ type: 'proposeTrade', to: q.id, give: x.give || {}, get: x.get || {} }));
  });
  return out;
}
function genTrade(s, pid, R) {
  const me = E.player(s, pid);
  const others = s.players.filter(p => !p.bankrupt && p.id !== pid);
  const tradeable = owner => E.propsOf(s, owner).filter(i => !groupBuilt(s, i));
  for (let attempt = 0; attempt < 5; attempt++) {
    const q = pick(R, others);
    const give = { cash: 0, props: [], jailCards: 0 }, get = { cash: 0, props: [], jailCards: 0 };
    const mine = tradeable(pid), theirs = tradeable(q.id);
    if (R() < 0.5) { // try to complete a colour set for the proposer
      theirs.forEach(i => {
        const ms = D.GROUPS[D.SPACES[i].group].members;
        if (ms.every(m => s.props[m].owner === pid || s.props[m].owner === q.id) && ms.some(m => s.props[m].owner === pid)) get.props.push(i);
      });
      if (get.props.length) give.cash = Math.min(me.cash, get.props.reduce((a, i) => a + D.SPACES[i].price, 0));
    }
    if (!get.props.length) {
      if (R() < 0.5 && mine.length) give.props.push(pick(R, mine));
      if (R() < 0.5 && theirs.length) get.props.push(pick(R, theirs));
      if (R() < 0.4) give.cash = Math.floor(R() * me.cash / 3);
      if (R() < 0.3) get.cash = Math.floor(R() * q.cash / 3);
      if (R() < 0.2 && me.jailCards.length) give.jailCards = 1;
      if (R() < 0.2 && q.jailCards.length) get.jailCards = 1;
      if (R() < 0.1 && give.props.length) give.props.push(give.props[0]); // dedup path
    }
    if (E.validateTrade(s, { from: pid, to: q.id, give, get }).ok) return { type: 'proposeTrade', to: q.id, give, get };
  }
  const singles = singleItemTrades(s, pid).filter(a => E.validateTrade(s, Object.assign({ from: pid }, a)).ok);
  return singles.length ? pick(R, singles) : null;
}
// Candidate parameterizations for type t (exhaustive enough to find a valid one when one exists).
function candidates(s, pid, t, R) {
  const me = E.player(s, pid);
  switch (t) {
    case 'build': case 'sell': case 'mortgage': case 'unmortgage':
      return D.OWNABLE.map(i => ({ type: t, idx: i }));
    case 'bid': {
      const high = s.auction ? s.auction.high : 0;
      return [{ type: t, amount: high + 1 }, { type: t, amount: me ? me.cash : 1 }];
    }
    case 'proposeTrade': {
      const c = singleItemTrades(s, pid);
      if (R && me && !me.bankrupt) { const g = genTrade(s, pid, R); if (g) c.push(g); }
      return c;
    }
    case 'respondTrade': return [{ type: t, accept: false }, { type: t, accept: true }];
    case 'useJailCard': return [{ type: t }, { type: t, deck: 'chance' }, { type: t, deck: 'chest' }];
    case 'breakBill': return E.DENOMS.map(d => ({ type: t, denom: d }));
    case 'roll': return [{ type: t }, { type: t, power: 1, spin: 1 }, { type: t, power: 0, spin: -1 }];
    case 'payDebt': {
      const c = [{ type: t }];
      if (me && s.debt && s.debt.pid === pid) { const g = E.pickBills(E.walletOf(me), s.debt.amount); if (g) c.push({ type: t, bills: g }); }
      return c;
    }
    default: return [{ type: t }];
  }
}
// legal() must agree with applyAction for every action type.
function fullLegalCheck(s, pid) {
  const L = E.legal(s, pid);
  for (const t of E.ACTIONS) {
    let okAny = false;
    for (const a of candidates(s, pid, t, null)) {
      const r = E.applyAction(s, pid, a);
      assert(r.ok || !/^Engine error/.test(r.error), 'engine error: ' + r.error);
      if (r.ok) { okAny = true; break; }
    }
    if (L.includes(t)) assert(okAny, 'legal() lists ' + t + ' for ' + pid + ' but no parameterization succeeds (phase ' + s.phase + ')');
    else assert(!okAny, 'legal() omits ' + t + ' for ' + pid + ' but it succeeds (phase ' + s.phase + ')');
  }
}
// An action type NOT listed by legal() must fail with every parameterization tried.
function negativeCheck(s, pid, R) {
  const L = E.legal(s, pid);
  const missing = E.ACTIONS.filter(t => !L.includes(t));
  if (!missing.length) return;
  const t = pick(R, missing);
  for (const a of candidates(s, pid, t, R)) {
    const r = E.applyAction(s, pid, a);
    assert(!r.ok, t + ' is not legal for ' + pid + ' but succeeded: ' + JSON.stringify(a));
    assert(typeof r.error === 'string' && r.error.length > 3 && !/^Engine error/.test(r.error), 'bad error: ' + r.error);
  }
}

const BASE = { roll: 10, endTurn: 10, buy: 9, auction: 1.5, bid: 4, pass: 3, payJail: 2, useJailCard: 3,
  build: 7, sell: 0.4, mortgage: 0.5, unmortgage: 1.5, proposeTrade: 0.5, respondTrade: 10, cancelTrade: 1.5,
  payDebt: 20, bankrupt: 0.2, breakBill: 0.4, tidyBills: 0.3 };

function choose(s, pid, L, R) {
  const me = E.player(s, pid);
  const w = {};
  L.forEach(t => { if (t !== 'endGame') w[t] = BASE[t]; });
  if (s.phase === 'debt' && s.debt && s.debt.pid === pid) {
    if (w.payDebt) { if (w.sell) w.sell = 0.5; if (w.mortgage) w.mortgage = 0.5; }
    else {
      if (w.sell) w.sell = 4;
      if (w.mortgage) w.mortgage = 4;
      w.bankrupt = (w.sell || w.mortgage) ? 0.3 : 1;
    }
  }
  if (s.phase === 'auction' && w.bid) {
    const price = D.SPACES[s.auction.idx].price;
    if (s.auction.high < price * 0.8) { w.bid = 6; w.pass = 2; } else { w.bid = 0.5; w.pass = 6; }
  }
  const t = weighted(R, w);
  let a = { type: t };
  switch (t) {
    case 'bid': {
      const A = s.auction, price = D.SPACES[A.idx].price;
      a.amount = Math.min(me.cash, A.high + 1 + Math.floor(R() * Math.max(1, price / 3)));
      if (R() < 0.1) a.amount = String(a.amount);
      break;
    }
    case 'build': case 'sell': case 'mortgage': case 'unmortgage': {
      a.idx = pick(R, E.manageable(s, pid)[t]);
      if (R() < 0.05) a.idx = String(a.idx);
      break;
    }
    case 'proposeTrade': a = genTrade(s, pid, R); break;
    case 'respondTrade': a.accept = R() < 0.5; break;
    case 'useJailCard': if (R() < 0.5) a.deck = pick(R, me.jailCards); break;
    case 'roll': if (R() < 0.6) { a.power = R(); a.spin = R() * 2 - 1; if (R() < 0.1) a.power = 'x'; } break;
    case 'payDebt': if (R() < 0.6) { a.bills = E.pickBills(E.walletOf(me), s.debt.amount); } break;
    case 'breakBill': {
      const w = E.walletOf(me), can = E.DENOMS.filter((d, k) => k > 0 && w[k] > 0);
      a.denom = pick(R, can);
      break;
    }
  }
  return a;
}

// Winner of a net-worth ending: highest net worth, ties -> most cash, then seat order.
function checkNetWorthWinner(s) {
  let best = null;
  s.players.forEach(p => {
    if (p.bankrupt) return;
    const w = E.netWorth(s, p.id);
    if (!best || w > best.w || (w === best.w && p.cash > best.cash)) best = { id: p.id, w, cash: p.cash };
  });
  assert.strictEqual(s.winner, best.id, 'net-worth winner');
}
// House-rule mode: random rule mix per game (Free Parking mostly on, assorted round limits).
function houseRules(R) {
  return {
    freeParking: R() < 0.8,
    roundLimit: pick(R, [0, 0, 5, 10, 20, 30, 50]),
    timeLimitMin: pick(R, [0, 30, 60, 90]),
    endsAt: R() < 0.5 ? 1700000000000 + Math.floor(R() * 1e9) : null
  };
}

// ---------------------------------------------------------------- one game
function playGame(gameSeed, opts) {
  opts = opts || {};
  const R = mulberry((gameSeed ^ 0x9E3779B9) >>> 0);
  const n = opts.players || (2 + Math.floor(R() * 5));
  const players = [];
  for (let i = 0; i < n; i++) players.push({ name: 'P' + (i + 1), isBot: R() < 0.5 });
  const rules = opts.mode === 'house' ? houseRules(R) : (typeof opts.rules === 'function' ? opts.rules(R) : opts.rules);
  let s = E.createGame({ players, seed: gameSeed >>> 0, rules });
  invariants(s);
  jsonSafe(s, 'state', true);   // JSON-safe AND deep-frozen: any write by applyAction to its input throws
  let str = null;
  const maxTurns = opts.maxTurns || 3000;
  const fullEvery = opts.fullCheckEvery || 25;
  const viewEvery = opts.viewCheckEvery || 16;
  let actions = 0, turns = 0, steps = 0, endedBy = null, lastType = null;
  while (s.phase !== 'gameOver') {
    steps++;
    let pid, action;
    if (turns >= maxTurns) {
      pid = R() < 0.5 ? null : E.whoMustAct(s);  // endGame is accepted from anyone
      action = { type: 'endGame' };
      endedBy = 'cap';
    } else if (lastType === 'endTurn' && s.options.endsAt && R() < 0.004) {
      // what app.js does when the time limit has passed after a successful endTurn
      pid = E.currentPlayer(s).id;
      action = { type: 'endGame', reason: 'time' };
    } else {
      const actor = E.whoMustAct(s);
      assert(actor, 'someone must act while the game is running');
      const La = E.legal(s, actor);
      assert(La.some(t => t !== 'endGame'), 'stuck: ' + actor + ' has no legal action in phase ' + s.phase);
      pid = actor;
      let L = La;
      if (R() < 0.05) { // occasionally another player manages their properties / withdraws an offer
        const others = s.players.filter(p => !p.bankrupt && p.id !== actor);
        if (others.length) {
          const q = pick(R, others).id;
          const Lq = E.legal(s, q).filter(t => t !== 'endGame');
          if (Lq.length) { pid = q; L = Lq; }
        }
      }
      if (steps % fullEvery === 0) {
        fullLegalCheck(s, actor);
        fullLegalCheck(s, pick(R, s.players).id);
      }
      if (steps % viewEvery === 0) viewCheck(s);
      if (R() < 0.03) negativeCheck(s, pid, R);
      action = choose(s, pid, L, R);
      assert(action && L.includes(action.type), 'policy picked an unlisted action: ' + JSON.stringify(action) + ' from [' + L + ']');
    }
    // The input is deep-frozen (strict-mode writes throw -> 'Engine error'), and every 8th action we
    // additionally compare its JSON before/after.
    const sampled = actions % 8 === 0;
    if (sampled) str = JSON.stringify(s);
    const res = E.applyAction(s, pid, action);
    if (sampled) assert.strictEqual(JSON.stringify(s), str, 'applyAction mutated its input');
    if (!res.ok) throw new Error('listed action failed: ' + JSON.stringify(action) + ' by ' + pid + ' -> ' + res.error);
    const next = res.state;
    assert.notStrictEqual(next, s, 'new state object');
    assert(!Object.isFrozen(next), 'result is a fresh (unfrozen) object');
    assert.strictEqual(next.seq, s.seq + 1, 'seq increments by one');
    checkMoney(s, next);
    invariants(next);
    jsonSafe(next, 'state', true);
    if (actions % 64 === 0) assert.deepStrictEqual(JSON.parse(JSON.stringify(next)), next, 'JSON round trip');
    assert.deepStrictEqual(next.options, s.options, 'options never change');
    // round counter: +1 exactly when the turn index wraps; a round-limit ending keeps round at N
    if (next.phase !== 'gameOver') {
      assert.strictEqual(next.round, s.round + (next.turn < s.turn ? 1 : 0), 'round counter');
    } else {
      assert.strictEqual(next.round, s.round, 'round unchanged at game end');
      const go = next.events.find(e => e.type === 'gameOver');
      assert(go && go.winner === next.winner, 'gameOver event');
      if (go.reason === 'rounds') { assert.strictEqual(next.round, next.options.roundLimit); assert.strictEqual(action.type === 'endTurn' || action.type === 'bankrupt', true); }
      if (go.reason !== 'bankruptcy') checkNetWorthWinner(next);
      else assert.strictEqual(next.players.filter(p => !p.bankrupt).length, 1, 'one survivor');
    }
    if (next.turn !== s.turn) turns++;
    s = next;
    actions++;
    lastType = action.type;
  }
  if (!endedBy) {
    const go = s.events.find(e => e.type === 'gameOver');
    endedBy = go ? go.reason : 'unknown';
  }
  return { state: s, actions, turns, endedBy, players: n, pot: s.pot };
}

function runFuzz(opts) {
  opts = opts || {};
  const games = opts.games || 2000, seed = opts.seed || 1, start = opts.start || 0;
  const t0 = Date.now();
  const stats = { games: 0, actions: 0, turns: 0, endedBy: {}, byPlayers: {}, ms: 0 };
  for (let g = start; g < start + games; g++) {
    const gs = (Math.imul(seed, 2654435761) + g * 40503 + 17) >>> 0;
    let r;
    try {
      r = playGame(gs, opts);
    } catch (e) {
      e.message = '[fuzz game seed ' + gs + '] ' + e.message;
      throw e;
    }
    stats.games++;
    stats.actions += r.actions;
    stats.turns += r.turns;
    stats.endedBy[r.endedBy] = (stats.endedBy[r.endedBy] || 0) + 1;
    stats.byPlayers[r.players] = (stats.byPlayers[r.players] || 0) + 1;
  }
  stats.ms = Date.now() - t0;
  return stats;
}

function mergeStats(parts) {
  const out = { games: 0, actions: 0, turns: 0, endedBy: {}, byPlayers: {}, ms: 0 };
  parts.forEach(p => {
    out.games += p.games; out.actions += p.actions; out.turns += p.turns; out.ms = Math.max(out.ms, p.ms);
    for (const k in p.endedBy) out.endedBy[k] = (out.endedBy[k] || 0) + p.endedBy[k];
    for (const k in p.byPlayers) out.byPlayers[k] = (out.byPlayers[k] || 0) + p.byPlayers[k];
  });
  return out;
}
// Runs the games split across worker threads (one per core, max 4); resolves merged stats.
function runFuzzParallel(opts) {
  const os = require('os');
  const { Worker } = require('worker_threads');
  const cores = (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 1;
  const n = Math.max(1, Math.min(4, cores, opts.games));
  if (n === 1) return Promise.resolve(runFuzz(opts));
  const per = Math.ceil(opts.games / n), jobs = [];
  for (let w = 0; w < n; w++) {
    const start = w * per, games = Math.min(per, opts.games - start);
    if (games <= 0) break;
    jobs.push(new Promise((resolve, reject) => {
      const wk = new Worker(__filename, { workerData: Object.assign({}, opts, { fuzzWorker: true, start, games }) });
      wk.once('message', m => (m.error ? reject(new Error(m.error)) : resolve(m.stats)));
      wk.once('error', reject);
    }));
  }
  return Promise.all(jobs).then(mergeStats);
}

module.exports = { playGame, runFuzz, runFuzzParallel, invariants, checkMoney, jsonSafe, fullLegalCheck, mulberry,
  remoteView, viewCheck, choose };

const WT = require('worker_threads');
if (!WT.isMainThread && WT.workerData && WT.workerData.fuzzWorker) {
  try { WT.parentPort.postMessage({ stats: runFuzz(WT.workerData) }); }
  catch (e) { WT.parentPort.postMessage({ error: (e && e.stack) || String(e) }); }
} else if (require.main === module) {
  const games = parseInt(process.argv[2] || '200', 10), seed = parseInt(process.argv[3] || '1', 10);
  const mode = process.argv[4] || 'classic';
  runFuzzParallel({ games, seed, mode }).then(st => console.log(JSON.stringify(st)), e => { console.error(e.message); process.exit(1); });
}
