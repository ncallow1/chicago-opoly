'use strict';
/* CHI.Engine tests: targeted unit tests for every rule, then the fuzz harness (tests/engine-fuzz.js).
 *   node tests/engine.test.js            unit tests + 2,200 simulated games (classic + house rules)
 *   node tests/engine.test.js --quick    unit tests + 300 simulated games
 *   node tests/engine.test.js --unit     unit tests only
 * Every successful step in the unit tests also checks: the input state was not mutated (it is deep-frozen),
 * legal() listed the action, all fuzz invariants hold, and money is conserved. Afterwards every state the
 * unit tests produced is re-checked for legal()/applyAction agreement (all players, all action types) and
 * for identical read-only answers on a remote view (no rng/decks).                                    */
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
require('../js/data.js');
const E = require('../js/engine.js');
const D = globalThis.CHI.DATA;
const fuzz = require('./engine-fuzz.js');

const TESTS = [];
const test = (name, fn) => TESTS.push({ name, fn });
const SEEN = [];   // every state produced by act()

// ---------------------------------------------------------------- forcing dice (mulberry32, as in engine.js)
function step(st) {
  const a = ((st >>> 0) + 0x6D2B79F5) >>> 0;
  let t = Math.imul(a ^ (a >>> 15), a | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return [a, ((t ^ (t >>> 14)) >>> 0) / 4294967296];
}
const seedCache = new Map();
function seedFor(dice) {
  const key = dice.join(',');
  if (seedCache.has(key)) return seedCache.get(key);
  for (let s0 = 1; s0 < 0xffffffff; s0++) {
    let st = s0, k = 0;
    for (; k < dice.length; k++) {
      const r = step(st);
      st = r[0];
      if (1 + Math.floor(r[1] * 6) !== dice[k]) break;
    }
    if (k === dice.length) { seedCache.set(key, s0); return s0; }
  }
  throw new Error('no seed for dice ' + key);
}

// ---------------------------------------------------------------- state builders (mutate fresh, unfrozen states)
const NAMES = ['Ann', 'Ben', 'Cat', 'Dan', 'Eve', 'Fay'];
const FP = { freeParking: true };
function game(n, rules) {
  return E.createGame({ players: NAMES.slice(0, n || 2).map(name => ({ name })), seed: 4242, rules });
}
const clone = s => JSON.parse(JSON.stringify(s));
const P = (s, pid) => s.players.find(p => p.id === pid);
function own(s, pid, ...idxs) { idxs.forEach(i => { s.props[i].owner = pid; }); return s; }
function mortgaged(s, ...idxs) { idxs.forEach(i => { s.props[i].mortgaged = true; }); return s; }
function setHouses(s, idx, n) {   // keeps the bank's supply consistent
  const pr = s.props[idx];
  if (pr.houses === 5) s.bank.hotels += 1; else s.bank.houses += pr.houses;
  if (n === 5) s.bank.hotels -= 1; else s.bank.houses -= n;
  pr.houses = n;
  return s;
}
function houses(s, list) { list.forEach(([i, n]) => setHouses(s, i, n)); return s; }
function at(s, pid, pos) { P(s, pid).pos = pos; return s; }
function cashOf(s, pid, c) { P(s, pid).cash = c; return s; }
function jail(s, pid, turns) { const p = P(s, pid); p.pos = 10; p.inJail = true; p.jailTurns = turns || 0; return s; }
function dice(s, ...d) { s.rng = seedFor(d); return s; }
function stack(s, deck, ...ids) {          // these cards come next (the deck stays a permutation)
  const d = s.decks[deck];
  d.order = ids.concat(d.order.filter(id => !ids.includes(id)));
  d.i = 0;
  return s;
}
const JAIL_ID = { chance: 'w9', chest: 'n5' };
function giveCard(s, pid, deck) {          // hand a Get Out of Jail Free card to pid (out of its deck)
  const d = s.decks[deck], k = d.order.indexOf(JAIL_ID[deck]);
  d.order.splice(k, 1);
  if (k < d.i) d.i--;
  P(s, pid).jailCards.push(deck);
  return s;
}
function bankruptSeat(s, pid) { const p = P(s, pid); p.bankrupt = true; p.cash = 0; return s; }

// ---------------------------------------------------------------- acting
function deepFreeze(x) {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) { Object.freeze(x); Object.keys(x).forEach(k => deepFreeze(x[k])); }
  return x;
}
// act() plays one action. When that action leaves a payment the payer can cover (rent, tax, a fine, a card), the
// payer hands it over with an automatic payDebt, as a quick player would, and the returned state carries both
// steps' events and log lines (FROM_SEQ), so the older rule tests read as before. act1() never does that.
const FROM_SEQ = new WeakMap();
function act(s, pid, action) {
  const r1 = act1(s, pid, action);
  let cur = r1, events = r1.events, prev = s, last = action;
  while (cur.phase === 'debt' && cur.debt && P(cur, cur.debt.pid).cash >= cur.debt.amount &&
    (prev.phase !== 'debt' || last.type === 'payDebt' || last.type === 'bankrupt')) {
    prev = cur; last = { type: 'payDebt' };
    cur = act1(cur, cur.debt.pid, last);
    events = events.concat(cur.events);
  }
  if (cur === r1) return r1;
  const out = clone(cur);
  out.events = events;
  FROM_SEQ.set(out, r1.seq);
  SEEN.push(out);
  return out;
}
function act1(s, pid, action) {
  const before = JSON.stringify(s);
  const listed = E.legal(s, pid);
  deepFreeze(s);
  const r = E.applyAction(s, pid, action);
  if (!r || !r.ok) assert.fail(pid + ' ' + JSON.stringify(action) + ' should succeed but failed: ' + (r && r.error));
  assert.strictEqual(JSON.stringify(s), before, 'applyAction must not mutate its input');
  assert(listed.includes(action.type), 'legal(' + pid + ') should list ' + action.type + ', got [' + listed + ']');
  assert.strictEqual(r.state.seq, s.seq + 1, 'seq +1');
  fuzz.invariants(r.state);
  fuzz.checkMoney(s, r.state);
  SEEN.push(r.state);
  return r.state;
}
function fail(s, pid, action, re) {
  const before = JSON.stringify(s);
  const r = E.applyAction(s, pid, action);
  assert(r && r.ok === false, pid + ' ' + JSON.stringify(action) + ' should be refused');
  assert(typeof r.error === 'string' && r.error.length > 5, 'error text expected');
  assert(/[.!?]$/.test(r.error), 'error should be a full sentence: ' + r.error);
  assert(!/Engine error/.test(r.error), 'unexpected engine error: ' + r.error);
  if (re) assert(re.test(r.error), 'error "' + r.error + '" should match ' + re);
  assert.strictEqual(JSON.stringify(s), before, 'a refused action must not touch the state');
  return r.error;
}
const roll = { type: 'roll' }, endTurn = { type: 'endTurn' };
const evs = (s, type) => s.events.filter(e => e.type === type);
function logged(s, re) {
  const from = FROM_SEQ.has(s) ? FROM_SEQ.get(s) : s.seq;
  const lines = s.log.filter(l => l.seq >= from && l.seq <= s.seq).map(l => l.text);
  assert(lines.some(t => (typeof re === 'string' ? t === re : re.test(t))), 'expected a log line ' + re + ' in ' + JSON.stringify(lines));
}
const eq = assert.strictEqual, deq = assert.deepStrictEqual;
const cash = (s, pid) => P(s, pid).cash;
const pos = (s, pid) => P(s, pid).pos;
const core = L => L.filter(t => t !== 'breakBill' && t !== 'tidyBills');   // legal() without the wallet actions

// ================================================================ createGame
test('createGame: seats, starting cash, board, bank, decks, house-rule fields', () => {
  const s = E.createGame({ players: [{ name: 'Ann', color: '#e4002b', token: 'hotdog', isBot: false }, { name: 'Ben', isBot: true }], seed: 7 });
  eq(s.v, 1); eq(s.seq, 0);
  assert(Number.isInteger(s.rng) && s.rng >= 0 && s.rng <= 0xffffffff);   // PRNG state (already advanced by the deck shuffles)
  deq(s.players.map(p => p.id), ['p1', 'p2']);
  s.players.forEach(p => {
    eq(p.cash, 1500); eq(p.pos, 0); eq(p.inJail, false); eq(p.jailTurns, 0); deq(p.jailCards, []); eq(p.bankrupt, false);
  });
  eq(s.players[1].isBot, true); eq(s.players[0].token, 'hotdog');
  deq(Object.keys(s.props).map(Number).sort((a, b) => a - b), D.OWNABLE.slice().sort((a, b) => a - b));
  Object.values(s.props).forEach(pr => deq(pr, { owner: null, houses: 0, mortgaged: false }));
  deq(s.bank, { houses: 32, hotels: 12 });
  eq(s.turn, 0); eq(s.phase, 'preRoll'); eq(s.dice, null); eq(s.doublesCount, 0); eq(s.canRollAgain, false);
  [s.pending, s.auction, s.debt, s.trade, s.lastCard, s.winner].forEach(x => eq(x, null));
  deq(s.events, []);
  deq(s.options, { startCash: 1500, freeParking: false, roundLimit: 0, timeLimitMin: 0, endsAt: null });
  eq(s.pot, 0); eq(s.round, 1);
  ['chance', 'chest'].forEach(d => {
    deq(s.decks[d].order.slice().sort(), D.CARDS[d].map(c => c.id).sort());
    eq(s.decks[d].i, 0);
  });
  assert(s.log.length >= 1 && /Ann goes first/.test(s.log[0].text));
  fuzz.invariants(s);
  deq(JSON.parse(JSON.stringify(s)), s);
});
test('createGame: house rules and start cash are stored in state.options', () => {
  const s = E.createGame({ players: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], seed: 1, startCash: 2000,
    rules: { freeParking: true, roundLimit: 30, timeLimitMin: 60, endsAt: 1700000000000 } });
  deq(s.options, { startCash: 2000, freeParking: true, roundLimit: 30, timeLimitMin: 60, endsAt: 1700000000000 });
  s.players.forEach(p => eq(p.cash, 2000));
  eq(s.pot, 0); eq(s.round, 1);
  assert(s.log.some(l => /House rules: Free Parking jackpot, 30-round limit, 60-minute time limit/.test(l.text)));
  const bad = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: 1, rules: { roundLimit: -3, timeLimitMin: 'x', freeParking: 0 } });
  deq(bad.options, { startCash: 1500, freeParking: false, roundLimit: 0, timeLimitMin: 0, endsAt: null });
});
test('createGame: same seed gives the same game; player count 2..6 enforced; names cleaned', () => {
  deq(game(4), game(4));
  const a = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: 1 });
  const b = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: 2 });
  assert.notDeepStrictEqual(a.decks, b.decks);
  assert.throws(() => E.createGame({ players: [{ name: 'Solo' }] }), /2 to 6 players/);
  assert.throws(() => E.createGame({ players: NAMES.concat(['Gus']).map(name => ({ name })) }), /2 to 6 players/);
  assert.throws(() => E.createGame({}), /2 to 6 players/);
  const s = E.createGame({ players: [{ name: '<img src=x>' }, { name: '   ' }, {}], seed: 3 });
  assert(!/[<>]/.test(s.players[0].name));
  eq(s.players[1].name, 'Player 2'); eq(s.players[2].name, 'Player 3');
  eq(new Set(game(6).players.map(p => p.color)).size, 6);
});

// ================================================================ defensive validation
test('validation: junk actions, players and params are refused with a clear sentence (never thrown)', () => {
  const s = deepFreeze(game(2));
  const bad = [
    [s, 'p1', null], [s, 'p1', undefined], [s, 'p1', 'roll'], [s, 'p1', []], [s, 'p1', {}], [s, 'p1', { type: 42 }],
    [s, 'p1', { type: 'nope' }], [s, 'p1', { type: 'constructor' }], [s, 'p1', { type: '__proto__' }],
    [s, 'p1', { type: 'toString' }], [s, 'p1', { type: 'hasOwnProperty' }],
    [s, null, roll], [s, undefined, roll], [s, 7, roll], [s, {}, roll], [s, 'p9', roll], [s, '__proto__', roll], [s, 'p2', roll],
    [s, 'p1', { type: 'build', idx: '__proto__' }], [s, 'p1', { type: 'build', idx: -1 }], [s, 'p1', { type: 'build', idx: 40 }],
    [s, 'p1', { type: 'build', idx: 1e300 }], [s, 'p1', { type: 'build', idx: NaN }], [s, 'p1', { type: 'build', idx: {} }],
    [s, 'p1', { type: 'build' }], [s, 'p1', { type: 'build', idx: 1.5 }], [s, 'p1', { type: 'mortgage', idx: '1; drop' }],
    [s, 'p1', { type: 'sell', idx: [1] }], [s, 'p1', { type: 'unmortgage', idx: 0 }],
    [s, 'p1', { type: 'bid', amount: 5 }], [s, 'p1', { type: 'pass' }], [s, 'p1', { type: 'buy' }], [s, 'p1', { type: 'auction' }],
    [s, 'p1', { type: 'payDebt' }], [s, 'p1', { type: 'bankrupt' }], [s, 'p1', { type: 'respondTrade', accept: true }],
    [s, 'p1', { type: 'cancelTrade' }], [s, 'p1', { type: 'payJail' }], [s, 'p1', { type: 'useJailCard' }], [s, 'p1', endTurn],
    [s, 'p1', { type: 'proposeTrade' }], [s, 'p1', { type: 'proposeTrade', to: 'p2', give: { props: new Array(41).fill(1) } }],
    [s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: 1e300 } }], [s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: '12abc' } }],
    [s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: Infinity } }], [s, 'p1', { type: 'proposeTrade', to: 'p2', give: [] }],
    [s, 'p1', { type: 'proposeTrade', to: 'p2', give: { props: ['__proto__'] } }],
    [s, 'p1', { type: 'endGame', reason: {} }], [s, 'p1', { type: 'endGame', reason: 'toString' }],
  ];
  bad.forEach(([st, pid, a]) => fail(st, pid, a));
  [null, undefined, {}, [], 'state', 5, { players: [] }, { players: 'x', props: {}, bank: {} }].forEach(st => {
    const r = E.applyAction(st, 'p1', roll);
    assert(r.ok === false && /invalid/.test(r.error), JSON.stringify(st));
  });
});
test('validation: wrong player / wrong phase messages name the situation', () => {
  const s = game(2);
  fail(s, 'p2', roll, /^It's not your turn — it's Ann's turn\.$/);
  fail(s, 'p1', endTurn, /Roll the dice before ending your turn/);
  fail(s, 'p1', { type: 'buy' }, /nothing to buy/);
  fail(s, 'p1', { type: 'auction' }, /nothing to auction/);
  fail(s, 'p1', { type: 'bid', amount: 5 }, /no auction/);
  fail(s, 'p1', { type: 'payDebt' }, /no debt/);
  fail(s, 'p1', { type: 'bankrupt' }, /only declare bankruptcy when you owe/);
  fail(s, 'p1', { type: 'respondTrade', accept: true }, /no trade offer to answer/);
  fail(s, 'p1', { type: 'cancelTrade' }, /no trade offer to withdraw/);
  fail(s, 'p1', { type: 'build', idx: 1 }, /You don't own Little Village/);
});
test('read-only helpers never throw on junk states', () => {
  const junk = [null, undefined, {}, [], 'x', 5, { players: 'x' }, { players: [null], props: {}, bank: {} },
    { players: [{ id: 'p1' }], props: null, bank: {} }, { players: [{ id: 'p1', name: 'A' }], props: { 1: null }, bank: {}, phase: 'preRoll', turn: 0 },
    { players: [{ id: 'p1' }, { id: 'p2' }], props: {}, bank: {}, phase: 'auction', auction: {}, turn: 0 },
    { players: [{ id: 'p1' }], props: {}, bank: {}, phase: 'debt', debt: {}, trade: { from: 'p1' } }];
  junk.forEach(st => {
    assert(Array.isArray(E.legal(st, 'p1')));
    const w = E.whoMustAct(st); assert(w === null || typeof w === 'string');
    eq(typeof E.rentFor(st, 1), 'number');
    ['canBuild', 'canSell', 'canMortgage', 'canUnmortgage'].forEach(fn => eq(E[fn](st, 'p1', 1).ok, false));
    eq(typeof E.netWorth(st, 'p1'), 'number'); eq(typeof E.liquidValue(st, 'p1'), 'number');
    assert(Array.isArray(E.propsOf(st, 'p1')));
    eq(E.validateTrade(st, { from: 'p1', to: 'p2', give: { cash: 1 } }).ok, false);
    E.currentPlayer(st); E.player(st, 'p1');
    eq(E.ownsGroup(st, 'p1', 'brown'), false);
    E.manageable(st, 'p1'); E.tradeFees(st, {}); E.sellPreview(st, 'p1', 1);
  });
  const s = game(2);
  eq(E.ownsGroup(s, 'p1', '__proto__'), false); eq(E.ownsGroup(s, 'p1', 'toString'), false);
  eq(E.rentFor(s, '__proto__'), 0); eq(E.rentFor(s, 0), 0); eq(E.rentFor(s, 99), 0);
  eq(E.buildCost('x'), 0); eq(E.mortgageValue(null), 0); eq(E.unmortgageCost({}), 0);
  eq(E.player(s, 'p9'), null);
});

test('legal(): lists build/sell/mortgage/unmortgage only when some lot qualifies; whoMustAct precedence', () => {
  const s = game(2);
  deq(core(E.legal(s, 'p1')), ['roll', 'proposeTrade', 'endGame']);
  deq(core(E.legal(s, 'p2')), ['endGame']);              // endGame is the admin action (documented); nothing else
  deq(core(E.legal(s, 'nobody')), ['endGame']);
  own(s, 'p1', 1);
  deq(core(E.legal(s, 'p1')), ['roll', 'mortgage', 'proposeTrade', 'endGame']);
  own(s, 'p1', 3);
  deq(core(E.legal(s, 'p1')), ['roll', 'build', 'mortgage', 'proposeTrade', 'endGame']);
  setHouses(s, 1, 1);
  deq(core(E.legal(s, 'p1')), ['roll', 'build', 'sell', 'proposeTrade', 'endGame']);   // no mortgage with buildings in the set
  const m = mortgaged(own(game(2), 'p2', 5), 5);
  deq(core(E.legal(m, 'p2')), ['unmortgage', 'endGame']);
  deq(E.manageable(m, 'p2'), { build: [], sell: [], mortgage: [], unmortgage: [5] });
  eq(E.whoMustAct(s), 'p1');
});

// ================================================================ GO
test('GO: passing GO by dice pays $200', () => {
  let s = dice(at(game(2), 'p1', 38), 3, 4);
  s = act(s, 'p1', roll);
  deq(evs(s, 'dice'), [{ type: 'dice', pid: 'p1', d: [3, 4] }]);
  deq(evs(s, 'move'), [{ type: 'move', pid: 'p1', from: 38, to: 5, path: 'forward' }]);
  eq(evs(s, 'passGo').length, 1);
  eq(pos(s, 'p1'), 5); eq(cash(s, 'p1'), 1700);
  eq(s.phase, 'buy'); deq(s.pending, { idx: 5 });
  logged(s, 'Ann passed GO and collected $200.');
});
test('GO: landing exactly on GO pays $200', () => {
  let s = act(dice(at(game(2), 'p1', 33), 3, 4), 'p1', roll);
  eq(pos(s, 'p1'), 0); eq(cash(s, 'p1'), 1700); eq(s.phase, 'postRoll');
  logged(s, 'Ann landed on GO and collected $200.');
});
test('GO: "Advance to GO" cards pay the salary exactly once', () => {
  let s = act(dice(stack(game(2), 'chance', 'w1'), 3, 4), 'p1', roll);
  eq(pos(s, 'p1'), 0); eq(cash(s, 'p1'), 1700); eq(evs(s, 'passGo').length, 1);
  let t = act(dice(stack(at(game(2), 'p1', 10), 'chest', 'n1'), 3, 4), 'p1', roll);
  eq(pos(t, 'p1'), 0); eq(cash(t, 'p1'), 1700); eq(evs(t, 'passGo').length, 1);
});
test('GO: advance cards collect only when they actually pass GO', () => {
  let s = act(dice(stack(at(game(2), 'p1', 29), 'chance', 'w3'), 3, 4), 'p1', roll);   // 36 -> River North, wraps
  eq(pos(s, 'p1'), 24); eq(cash(s, 'p1'), 1700); eq(s.phase, 'buy');
  let t = act(dice(stack(game(2), 'chance', 'w3'), 3, 4), 'p1', roll);                 // 7 -> River North
  eq(pos(t, 'p1'), 24); eq(cash(t, 'p1'), 1500); eq(evs(t, 'passGo').length, 0);
  let u = act(dice(stack(at(game(2), 'p1', 15), 'chance', 'w14'), 3, 4), 'p1', roll);  // 22 -> Union Station, wraps
  eq(pos(u, 'p1'), 5); eq(cash(u, 'p1'), 1700);
});
test('GO: going to jail or going back never pays the salary', () => {
  let s = act(dice(stack(at(game(2), 'p1', 29), 'chance', 'w11'), 3, 4), 'p1', roll);  // 36 -> jail (forward would pass GO)
  eq(pos(s, 'p1'), 10); eq(P(s, 'p1').inJail, true); eq(cash(s, 'p1'), 1500); eq(evs(s, 'passGo').length, 0);
  deq(evs(s, 'move')[1], { type: 'move', pid: 'p1', from: 36, to: 10, path: 'jump' });
  deq(evs(s, 'jail'), [{ type: 'jail', pid: 'p1', in: true }]);
  let t = act(dice(stack(game(2), 'chance', 'w10'), 3, 4), 'p1', roll);                // 7 back 3 -> Cook County Tax
  eq(pos(t, 'p1'), 4); eq(cash(t, 'p1'), 1300); eq(evs(t, 'passGo').length, 0);
  deq(evs(t, 'move')[1], { type: 'move', pid: 'p1', from: 7, to: 4, path: 'back' });
});

// ================================================================ doubles
test('Doubles: roll again (endTurn refused); a third double in a row is jail without moving', () => {
  let s = dice(own(game(2), 'p1', 6, 14), 3, 3, 4, 4, 5, 5);
  s = act(s, 'p1', roll);                                   // 0 -> 6 (own lot)
  eq(s.phase, 'postRoll'); eq(s.canRollAgain, true); eq(s.doublesCount, 1);
  fail(s, 'p1', endTurn, /doubles — roll again/);
  assert(E.legal(s, 'p1').includes('roll') && !E.legal(s, 'p1').includes('endTurn'));
  s = act(s, 'p1', roll);                                   // 6 -> 14 (own lot)
  eq(pos(s, 'p1'), 14); eq(s.canRollAgain, true); eq(s.doublesCount, 2);
  s = act(s, 'p1', roll);                                   // third double
  eq(pos(s, 'p1'), 10); eq(P(s, 'p1').inJail, true); eq(P(s, 'p1').jailTurns, 0);
  deq(evs(s, 'move'), [{ type: 'move', pid: 'p1', from: 14, to: 10, path: 'jump' }]);
  eq(s.canRollAgain, false); eq(s.doublesCount, 0); eq(s.phase, 'postRoll'); eq(evs(s, 'passGo').length, 0);
  logged(s, /third double in a row/);
  fail(s, 'p1', roll, /already rolled/);
  s = act(s, 'p1', endTurn);
  eq(s.turn, 1);
});
test('Doubles: a plain roll ends the chain; the next player starts fresh', () => {
  let s = act(dice(own(game(2), 'p1', 6, 9), 3, 3, 1, 2), 'p1', roll);
  s = act(s, 'p1', roll);
  eq(pos(s, 'p1'), 9); eq(s.canRollAgain, false); eq(s.doublesCount, 0);
  s = act(s, 'p1', endTurn);
  eq(s.turn, 1); eq(s.phase, 'preRoll'); eq(s.doublesCount, 0); eq(s.canRollAgain, false);
  logged(s, "It's Ben's turn.");
});
test('Doubles: landing on Go To Jail ends the doubles chain', () => {
  let s = act(dice(at(game(2), 'p1', 26), 2, 2), 'p1', roll);
  eq(pos(s, 'p1'), 10); eq(P(s, 'p1').inJail, true); eq(s.canRollAgain, false); eq(s.phase, 'postRoll');
  logged(s, /Ann goes to jail \(landed on Go To Jail\)/);
});

// ================================================================ jail
test('Jail: pay $50 before rolling, then roll normally (doubles count again)', () => {
  let s = own(jail(game(2), 'p1'), 'p1', 14);
  s = act(s, 'p1', { type: 'payJail' });
  eq(cash(s, 'p1'), 1450); eq(P(s, 'p1').inJail, false); eq(s.phase, 'preRoll');
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 50 }]);
  deq(evs(s, 'jail'), [{ type: 'jail', pid: 'p1', in: false }]);
  s = act(dice(s, 2, 2), 'p1', roll);
  eq(pos(s, 'p1'), 14); eq(s.canRollAgain, true);
});
test('Jail: payJail is refused when not jailed, after rolling, without $50 or on another turn', () => {
  fail(game(2), 'p1', { type: 'payJail' }, /not in jail/);
  fail(cashOf(jail(game(2), 'p1'), 'p1', 40), 'p1', { type: 'payJail' }, /fine is \$50 but you have only \$40/);
  fail(jail(game(2), 'p2'), 'p2', { type: 'payJail' }, /not your turn/);
  let s = act(dice(jail(game(2), 'p1'), 1, 2), 'p1', roll);
  fail(s, 'p1', { type: 'payJail' }, /before rolling/);
  assert(!E.legal(s, 'p1').includes('payJail'));
});
test('Jail: a Get Out of Jail Free card frees you and goes to the bottom of its deck', () => {
  let s = giveCard(jail(game(2), 'p1'), 'p1', 'chance');
  eq(s.decks.chance.order.length, 15);
  fail(jail(game(2), 'p1'), 'p1', { type: 'useJailCard' }, /don't have a Get Out of Jail Free card/);
  fail(s, 'p1', { type: 'useJailCard', deck: 'chest' }, /from that deck/);
  fail(s, 'p1', { type: 'useJailCard', deck: 'bogus' }, /Unknown card deck/);
  s = act(s, 'p1', { type: 'useJailCard' });
  deq(P(s, 'p1').jailCards, []); eq(P(s, 'p1').inJail, false); eq(s.phase, 'preRoll'); eq(cash(s, 'p1'), 1500);
  eq(s.decks.chance.order.length, 16); eq(s.decks.chance.order[15], 'w9');
  logged(s, 'Ann used a Get Out of Jail Free card.');
  let t = giveCard(giveCard(jail(game(2), 'p1'), 'p1', 'chance'), 'p1', 'chest');
  t = act(t, 'p1', { type: 'useJailCard', deck: 'chest' });
  deq(P(t, 'p1').jailCards, ['chance']); eq(t.decks.chest.order[15], 'n5');
});
test('Jail: rolling doubles gets you out and moves you, with no extra roll', () => {
  let s = act(dice(own(jail(game(2), 'p1'), 'p1', 14), 2, 2), 'p1', roll);
  eq(pos(s, 'p1'), 14); eq(P(s, 'p1').inJail, false); eq(P(s, 'p1').jailTurns, 0);
  eq(s.canRollAgain, false); eq(s.doublesCount, 0); eq(s.phase, 'postRoll');
  assert(E.legal(s, 'p1').includes('endTurn') && !E.legal(s, 'p1').includes('roll'));
  logged(s, /doubles! Out of jail/);
});
test('Jail: failed rolls keep you in; the third failure charges $50 and moves you by that roll', () => {
  let s = act(dice(jail(game(2), 'p1'), 1, 2), 'p1', roll);
  eq(P(s, 'p1').inJail, true); eq(P(s, 'p1').jailTurns, 1); eq(pos(s, 'p1'), 10);
  eq(s.phase, 'postRoll'); eq(s.canRollAgain, false);
  logged(s, /still in jail \(attempt 1 of 3\)/);
  let t = act(dice(jail(game(2), 'p1', 1), 1, 2), 'p1', roll);
  eq(P(t, 'p1').jailTurns, 2); eq(P(t, 'p1').inJail, true);
  let u = act(dice(own(jail(game(2), 'p1', 2), 'p1', 13), 1, 2), 'p1', roll);
  eq(cash(u, 'p1'), 1450); eq(P(u, 'p1').inJail, false); eq(P(u, 'p1').jailTurns, 0); eq(pos(u, 'p1'), 13);
  eq(u.phase, 'postRoll'); eq(u.canRollAgain, false);
  deq(evs(u, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 50 }]);
  deq(evs(u, 'move'), [{ type: 'move', pid: 'p1', from: 10, to: 13, path: 'forward' }]);
});
test('Jail: third failure without the cash -> debt; paying it moves you on', () => {
  let s = cashOf(own(jail(game(2), 'p1', 2), 'p1', 13), 'p1', 20);
  s = act(dice(s, 1, 2), 'p1', roll);
  eq(s.phase, 'debt'); eq(s.debt.pid, 'p1'); eq(s.debt.amount, 50); eq(s.debt.creditor, null);
  eq(P(s, 'p1').inJail, true); eq(pos(s, 'p1'), 10); eq(E.whoMustAct(s), 'p1');
  const L = E.legal(s, 'p1');
  assert(L.includes('mortgage') && L.includes('bankrupt'));
  ['payDebt', 'build', 'unmortgage', 'roll', 'endTurn', 'proposeTrade', 'payJail'].forEach(t => assert(!L.includes(t), t));
  fail(s, 'p1', { type: 'payDebt' }, /owe \$50 but have only \$20/);
  s = act(s, 'p1', { type: 'mortgage', idx: 13 });
  eq(cash(s, 'p1'), 90);
  s = act(s, 'p1', { type: 'payDebt' });
  eq(cash(s, 'p1'), 40); eq(P(s, 'p1').inJail, false); eq(pos(s, 'p1'), 13); eq(s.phase, 'postRoll'); eq(s.debt, null);
});
test('Jail: third failure and bankrupt -> the next player takes over', () => {
  let s = act(dice(cashOf(jail(game(3), 'p1', 2), 'p1', 10), 1, 2), 'p1', roll);
  s = act(s, 'p1', { type: 'bankrupt' });
  eq(P(s, 'p1').bankrupt, true); eq(P(s, 'p1').inJail, false); eq(s.turn, 1); eq(s.phase, 'preRoll');
});
test('Jail: jailed owners still collect rent, may build and may trade', () => {
  let s = dice(own(jail(game(2), 'p2'), 'p2', 1, 3), 1, 2);
  s = act(s, 'p1', roll);                                   // Ann -> Pilsen, Ben owns the set: double rent
  eq(cash(s, 'p1'), 1492); eq(cash(s, 'p2'), 1508);
  s = act(s, 'p2', { type: 'build', idx: 1 });              // Ben builds on Ann's turn, from jail
  eq(s.props[1].houses, 1);
  s = act(s, 'p1', endTurn);
  s = act(s, 'p2', { type: 'proposeTrade', to: 'p1', give: { cash: 10 }, get: {} });
  eq(s.trade.from, 'p2');
});

// ================================================================ buying & auctions
test('Buy: pay the price and take the deed', () => {
  let s = act(dice(game(2), 1, 2), 'p1', roll);
  eq(s.phase, 'buy'); deq(s.pending, { idx: 3 });
  assert(E.legal(s, 'p1').includes('buy') && E.legal(s, 'p1').includes('auction'));
  assert(!E.legal(s, 'p2').includes('buy'));
  fail(s, 'p2', { type: 'buy' }, /not your turn/);
  fail(s, 'p1', roll, /First decide whether to buy Pilsen/);
  fail(s, 'p1', endTurn, /First decide whether to buy Pilsen/);
  fail(s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: 1 } }, /before or after your roll/);
  s = act(s, 'p1', { type: 'buy' });
  eq(cash(s, 'p1'), 1440); eq(s.props[3].owner, 'p1'); eq(s.phase, 'postRoll'); eq(s.pending, null);
  deq(evs(s, 'buy'), [{ type: 'buy', pid: 'p1', idx: 3, price: 60 }]);
  logged(s, 'Ann bought Pilsen for $60.');
  fail(s, 'p1', { type: 'buy' }, /nothing to buy/);
});
test('Buy: without the cash you must raise it first or send the lot to auction', () => {
  let s = act(dice(cashOf(own(game(2), 'p1', 39), 'p1', 50), 1, 2), 'p1', roll);
  fail(s, 'p1', { type: 'buy' }, /Pilsen costs \$60 but you have only \$50/);
  const L = E.legal(s, 'p1');
  assert(!L.includes('buy') && L.includes('auction') && L.includes('mortgage'));
  s = act(s, 'p1', { type: 'mortgage', idx: 39 });
  s = act(s, 'p1', { type: 'buy' });
  eq(cash(s, 'p1'), 190); eq(s.props[3].owner, 'p1');
});
test('Auction: bidding starts after the current player, includes everyone, last bidder wins', () => {
  let s = game(4);
  s.turn = 1;
  s = act(dice(s, 1, 2), 'p2', roll);
  s = act(s, 'p2', { type: 'auction' });
  eq(s.phase, 'auction'); eq(s.pending, null);
  deq(s.auction, { idx: 3, high: 0, highBidder: null, bidders: ['p3', 'p4', 'p1', 'p2'], cur: 0 });
  eq(E.whoMustAct(s), 'p3');
  logged(s, /Ben passed on buying Pilsen — it goes up for auction\. Cat bids first\./);
  fail(s, 'p1', { type: 'bid', amount: 5 }, /not your turn to bid/);
  s = act(s, 'p3', { type: 'bid', amount: 10 });
  eq(E.whoMustAct(s), 'p4');
  fail(s, 'p4', { type: 'bid', amount: 10 }, /more than \$10/);
  fail(s, 'p4', { type: 'bid', amount: 10.5 }, /whole number/);
  fail(s, 'p4', { type: 'bid', amount: 'abc' }, /whole number/);
  fail(s, 'p4', { type: 'bid' }, /whole number/);
  fail(s, 'p4', { type: 'bid', amount: 99999 }, /can't bid more than the \$1,500 you have/);
  s = act(s, 'p4', { type: 'pass' });
  deq(s.auction.bidders, ['p3', 'p1', 'p2']); eq(E.whoMustAct(s), 'p1');
  s = act(s, 'p1', { type: 'bid', amount: '20' });          // digit strings are accepted
  eq(s.auction.high, 20);
  s = act(s, 'p2', { type: 'bid', amount: 30 });
  eq(E.whoMustAct(s), 'p3');
  s = act(s, 'p3', { type: 'pass' });
  eq(E.whoMustAct(s), 'p1');
  s = act(s, 'p1', { type: 'pass' });
  eq(s.phase, 'postRoll'); eq(s.auction, null); eq(s.props[3].owner, 'p2'); eq(cash(s, 'p2'), 1470);
  deq(evs(s, 'auctionEnd'), [{ type: 'auctionEnd', idx: 3, winner: 'p2', price: 30 }]);
  eq(E.whoMustAct(s), 'p2');
  logged(s, 'Ben won Pilsen at auction for $30.');
});
test('Auction: if nobody bids the lot stays with the bank', () => {
  let s = act(act(dice(game(3), 1, 2), 'p1', roll), 'p1', { type: 'auction' });
  deq(s.auction.bidders, ['p2', 'p3', 'p1']);
  s = act(s, 'p2', { type: 'pass' }); s = act(s, 'p3', { type: 'pass' });
  eq(s.phase, 'auction'); deq(s.auction.bidders, ['p1']); eq(E.whoMustAct(s), 'p1');
  const L = E.legal(s, 'p1');
  assert(L.includes('bid') && L.includes('pass'));
  const none = act(clone(s), 'p1', { type: 'pass' });
  eq(none.props[3].owner, null); eq(none.phase, 'postRoll');
  deq(evs(none, 'auctionEnd'), [{ type: 'auctionEnd', idx: 3, winner: null, price: 0 }]);
  logged(none, 'Nobody bid on Pilsen, so it stays with the bank.');
  const one = act(clone(s), 'p1', { type: 'bid', amount: 1 });   // the last bidder may still bid
  eq(one.props[3].owner, 'p1'); eq(cash(one, 'p1'), 1499); eq(one.phase, 'postRoll');
});
test('Auction: a bidder with no cash can only pass; nothing else can happen during an auction', () => {
  let s = act(dice(own(game(3), 'p2', 39), 1, 2), 'p1', roll);
  s = cashOf(clone(s), 'p2', 0);
  s = act(s, 'p1', { type: 'auction' });
  deq(E.legal(s, 'p2'), ['pass', 'endGame']);
  fail(s, 'p2', { type: 'bid', amount: 1 }, /can't bid more than the \$0/);
  fail(s, 'p2', { type: 'mortgage', idx: 39 }, /Wait until the auction is over/);
  fail(s, 'p2', { type: 'sell', idx: 39 }, /Wait until the auction is over/);
  fail(s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: 1 } }, /not your turn|before or after/);
  fail(s, 'p1', endTurn, /auction is in progress|not your turn/);
});

// ================================================================ rent
test('Rent: base, double for a full colour set (even with a mortgaged lot), houses and hotels', () => {
  const s = game(2);
  eq(E.rentFor(s, 1), 0);
  own(s, 'p2', 1); eq(E.rentFor(s, 1), 2);
  own(s, 'p2', 3); eq(E.rentFor(s, 1), 4); eq(E.rentFor(s, 3), 8);
  s.props[3].mortgaged = true; eq(E.rentFor(s, 3), 0); eq(E.rentFor(s, 1), 4);
  own(s, 'p2', 11, 13, 14);
  for (let h = 1; h <= 5; h++) {
    [11, 13, 14].forEach(i => setHouses(s, i, h));
    eq(E.rentFor(s, 11), D.SPACES[11].rent[h]); eq(E.rentFor(s, 14), D.SPACES[14].rent[h]);
  }
  eq(E.rentFor(s, 14), 900); eq(E.rentFor(s, '14'), 900);
  houses(s, [[11, 4], [13, 4], [14, 4]]); eq(E.rentFor(s, 13), 625);
});
test('Rent: landing pays the owner (even an owner in jail); own and mortgaged lots are free', () => {
  let s = act(dice(jail(own(game(2), 'p2', 3), 'p2'), 1, 2), 'p1', roll);
  eq(cash(s, 'p1'), 1496); eq(cash(s, 'p2'), 1504);
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: 'p2', amount: 4 }]);
  logged(s, 'Ann paid $4 rent to Ben for Pilsen.');
  let m = act(dice(mortgaged(own(game(2), 'p2', 3), 3), 1, 2), 'p1', roll);
  eq(evs(m, 'pay').length, 0); eq(cash(m, 'p1'), 1500);
  logged(m, /mortgaged — no rent is due/);
  let o = act(dice(own(game(2), 'p1', 3), 1, 2), 'p1', roll);
  eq(evs(o, 'pay').length, 0); eq(o.phase, 'postRoll');
});
test('Rent: transit lines charge 25 / 50 / 100 / 200', () => {
  const s = game(2);
  [5, 15, 25, 35].forEach((i, k) => { own(s, 'p2', i); eq(E.rentFor(s, 5), [25, 50, 100, 200][k]); eq(E.rentFor(s, i), [25, 50, 100, 200][k]); });
  s.props[35].mortgaged = true;           // a mortgaged line collects nothing but still counts (documented)
  eq(E.rentFor(s, 35), 0); eq(E.rentFor(s, 5), 200);
  let t = act(dice(own(game(2), 'p2', 5, 15), 2, 3), 'p1', roll);
  eq(cash(t, 'p1'), 1450); eq(cash(t, 'p2'), 1550);
});
test('Rent: utilities charge 4x the dice with one, 10x with both', () => {
  const s = own(game(2), 'p2', 12);
  eq(E.rentFor(s, 12, 7), 28); eq(E.rentFor(s, 12), 28);   // no roll yet -> 7
  own(s, 'p2', 28);
  eq(E.rentFor(s, 12, 7), 70); eq(E.rentFor(s, 28, 12), 120);
  let t = act(dice(at(own(game(2), 'p2', 12), 'p1', 5), 3, 4), 'p1', roll);
  eq(cash(t, 'p1'), 1472); eq(cash(t, 'p2'), 1528);
  eq(E.rentFor(t, 12), 28);                                 // without diceTotal: the last roll
  let u = act(dice(at(own(game(2), 'p2', 12, 28), 'p1', 5), 3, 4), 'p1', roll);
  eq(cash(u, 'p1'), 1430);
});

// ================================================================ cards
test('Card: nearest transit line — twice the fare if owned, may buy if not', () => {
  let s = act(dice(stack(own(game(2), 'p2', 5, 15), 'chance', 'w5'), 3, 4), 'p1', roll);
  eq(pos(s, 'p1'), 15); eq(cash(s, 'p1'), 1400); eq(cash(s, 'p2'), 1600); eq(evs(s, 'passGo').length, 0);
  logged(s, 'Ann paid $100 (double fare) to Ben for Red Line.');
  let t = act(dice(stack(at(game(2), 'p1', 29), 'chance', 'w6'), 3, 4), 'p1', roll);   // 36 -> Union Station, wraps
  eq(pos(t, 'p1'), 5); eq(cash(t, 'p1'), 1700); eq(t.phase, 'buy'); deq(t.pending, { idx: 5 });
  t = act(t, 'p1', { type: 'auction' });
  eq(t.auction.idx, 5);
});
test('Card: nearest utility — if owned, roll new dice and pay 10x (even with one utility)', () => {
  let s = act(dice(stack(at(own(game(2), 'p2', 28), 'p1', 15), 'chance', 'w7'), 3, 4, 5, 5), 'p1', roll);
  eq(pos(s, 'p1'), 28);
  deq(evs(s, 'dice'), [{ type: 'dice', pid: 'p1', d: [3, 4] }, { type: 'dice', pid: 'p1', d: [5, 5] }]);
  deq(s.dice, [5, 5]);
  eq(cash(s, 'p1'), 1400); eq(cash(s, 'p2'), 1600);
  eq(s.canRollAgain, false);                                // the utility roll is not a doubles roll
  logged(s, /rolled 5 \+ 5 and paid \$100 \(10× the roll\) to Ben for Lake Water Works/);
  let t = act(dice(stack(game(2), 'chance', 'w7'), 3, 4), 'p1', roll);
  eq(pos(t, 'p1'), 12); eq(t.phase, 'buy');
  let u = act(dice(stack(own(game(2), 'p1', 12), 'chance', 'w7'), 3, 4), 'p1', roll);
  eq(pos(u, 'p1'), 12); eq(evs(u, 'dice').length, 1); eq(cash(u, 'p1'), 1500); eq(u.phase, 'postRoll');
  let v = act(dice(stack(at(own(game(2), 'p2', 12), 'p1', 29), 'chance', 'w7'), 3, 4, 1, 2), 'p1', roll);  // 36 -> 12, wraps
  eq(pos(v, 'p1'), 12); eq(cash(v, 'p1'), 1500 + 200 - 30);
});
const mustPos = (s, p) => eq(pos(s, 'p1'), p);
const mustCash = (s, c, pid) => eq(cash(s, pid || 'p1'), c);
const buying = (s, idx) => { eq(s.phase, 'buy'); deq(s.pending, { idx }); };
const CHANCE_AT_7 = {     // Ann rolled 3+4 from GO onto Windy City (7); Ben and Cat have $1,500
  w1: s => { mustPos(s, 0); mustCash(s, 1700); eq(s.phase, 'postRoll'); },
  w2: s => { mustPos(s, 39); mustCash(s, 1500); buying(s, 39); },
  w3: s => { mustPos(s, 24); mustCash(s, 1500); buying(s, 24); },
  w4: s => { mustPos(s, 11); mustCash(s, 1500); buying(s, 11); },
  w5: s => { mustPos(s, 15); buying(s, 15); },
  w6: s => { mustPos(s, 15); buying(s, 15); },
  w7: s => { mustPos(s, 12); buying(s, 12); },
  w8: s => mustCash(s, 1550),
  w9: s => { deq(P(s, 'p1').jailCards, ['chance']); assert(!s.decks.chance.order.includes('w9')); eq(s.decks.chance.i, 0); },
  w10: s => { mustPos(s, 4); mustCash(s, 1300); },
  w11: s => { mustPos(s, 10); eq(P(s, 'p1').inJail, true); eq(s.canRollAgain, false); },
  w12: s => { mustCash(s, 1500); logged(s, /no buildings/); },
  w13: s => mustCash(s, 1485),
  w14: s => { mustPos(s, 5); mustCash(s, 1700); buying(s, 5); },
  w15: s => { mustCash(s, 1400); mustCash(s, 1550, 'p2'); mustCash(s, 1550, 'p3'); },
  w16: s => mustCash(s, 1650)
};
const CHEST_AT_17 = {     // Ann (just visiting) rolled 3+4 from 10 onto Neighborhood (17)
  n1: s => { mustPos(s, 0); mustCash(s, 1700); },
  n2: s => mustCash(s, 1700), n3: s => mustCash(s, 1450), n4: s => mustCash(s, 1550),
  n5: s => { deq(P(s, 'p1').jailCards, ['chest']); assert(!s.decks.chest.order.includes('n5')); },
  n6: s => { mustPos(s, 10); eq(P(s, 'p1').inJail, true); },
  n7: s => mustCash(s, 1600), n8: s => mustCash(s, 1520),
  n9: s => { mustCash(s, 1520); mustCash(s, 1490, 'p2'); mustCash(s, 1490, 'p3'); },
  n10: s => mustCash(s, 1600), n11: s => mustCash(s, 1400), n12: s => mustCash(s, 1450), n13: s => mustCash(s, 1525),
  n14: s => mustCash(s, 1500), n15: s => mustCash(s, 1510), n16: s => mustCash(s, 1600)
};
test('Cards: every Chance and Community Chest card does what it says', () => {
  deq(Object.keys(CHANCE_AT_7).sort(), D.CARDS.chance.map(c => c.id).sort());
  deq(Object.keys(CHEST_AT_17).sort(), D.CARDS.chest.map(c => c.id).sort());
  [['chance', CHANCE_AT_7, 0], ['chest', CHEST_AT_17, 10]].forEach(([deck, cases, from]) => {
    D.CARDS[deck].forEach(card => {
      try {
        let s = act(dice(stack(at(game(3), 'p1', from), deck, card.id), 3, 4), 'p1', roll);
        deq(evs(s, 'card'), [{ type: 'card', pid: 'p1', deck, id: card.id }]);
        deq(s.lastCard, { deck, id: card.id, pid: 'p1', seq: FROM_SEQ.has(s) ? FROM_SEQ.get(s) : s.seq });
        assert(s.log.some(l => l.text.indexOf(card.text) >= 0), 'card text logged');
        if (card.fx.type !== 'jailFree') eq(s.decks[deck].i, 1);
        cases[card.id](s);
      } catch (e) { e.message = deck + ' card ' + card.id + ': ' + e.message; throw e; }
    });
  });
});
test('Cards: repairs cost per house and per hotel', () => {
  const base = () => houses(own(game(2), 'p1', 6, 8, 9), [[6, 5], [8, 4], [9, 4]]);    // 8 houses + 1 hotel
  let s = act(dice(stack(base(), 'chance', 'w12'), 3, 4), 'p1', roll);
  eq(cash(s, 'p1'), 1500 - (8 * 25 + 100));
  logged(s, 'Ann paid $300 for repairs on 8 houses and 1 hotel.');
  let t = act(dice(stack(at(base(), 'p1', 10), 'chest', 'n14'), 3, 4), 'p1', roll);
  eq(cash(t, 'p1'), 1500 - (8 * 40 + 115));
});
test('Cards: a held Get Out of Jail Free card stays out of the deck, even through a reshuffle', () => {
  let s = act(dice(stack(game(2), 'chance', 'w9', 'w8'), 3, 4), 'p1', roll);
  eq(s.decks.chance.order.length, 15); eq(s.decks.chance.order[0], 'w8'); eq(s.decks.chance.i, 0);
  let t = giveCard(game(2), 'p2', 'chance');
  t.decks.chance.i = t.decks.chance.order.length;            // deck exhausted
  t = act(dice(t, 3, 4), 'p1', roll);
  logged(t, 'The Chance deck was reshuffled.');
  eq(t.decks.chance.order.length, 15); assert(!t.decks.chance.order.includes('w9')); eq(t.decks.chance.i, 1);
  deq(t.decks.chance.order.slice().sort(), D.CARDS.chance.map(c => c.id).filter(id => id !== 'w9').sort());
});

// ================================================================ taxes & Free Parking (classic)
test('Taxes: Cook County Tax $200 and Parking Ticket $100 go to the bank', () => {
  let s = act(dice(game(2), 1, 3), 'p1', roll);
  eq(pos(s, 'p1'), 4); eq(cash(s, 'p1'), 1300); eq(s.pot, 0);
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 200 }]);
  logged(s, 'Ann paid the $200 Cook County Tax.');
  let t = act(dice(at(game(2), 'p1', 34), 1, 3), 'p1', roll);
  eq(pos(t, 'p1'), 38); eq(cash(t, 'p1'), 1400);
  logged(t, 'Ann paid the $100 Parking Ticket.');
});
test('Free Parking does nothing under classic rules', () => {
  let s = act(dice(at(game(2), 'p1', 13), 3, 4), 'p1', roll);
  eq(pos(s, 'p1'), 20); eq(cash(s, 'p1'), 1500); eq(evs(s, 'pay').length, 0); eq(s.pot, 0); eq(s.phase, 'postRoll');
});

// ================================================================ building & selling
test('Build: needs the whole set, no mortgages, even building, the owner and the cash', () => {
  let s = own(game(2), 'p1', 6, 8, 5);
  fail(s, 'p1', { type: 'build', idx: 6 }, /You need all of Northwest Side before you can build there/);
  own(s, 'p1', 9); s.props[9].mortgaged = true;
  fail(s, 'p1', { type: 'build', idx: 6 }, /Pay off the mortgages in Northwest Side before building/);
  s.props[9].mortgaged = false;
  fail(s, 'p2', { type: 'build', idx: 6 }, /You don't own Humboldt Park/);
  fail(s, 'p1', { type: 'build', idx: 5 }, /Only neighborhood streets can have buildings — not Union Station/);
  fail(s, 'p1', { type: 'build', idx: 0 }, /Choose a street, transit line or utility/);
  deq(E.canBuild(s, 'p1', 6), { ok: true });
  eq(E.canBuild(s, 'p2', 6).ok, false);
  s = act(s, 'p1', { type: 'build', idx: 6 });
  eq(s.props[6].houses, 1); eq(cash(s, 'p1'), 1450); eq(s.bank.houses, 31);
  deq(evs(s, 'build'), [{ type: 'build', pid: 'p1', idx: 6, houses: 1 }]);
  logged(s, 'Ann built house #1 on Humboldt Park for $50.');
  fail(s, 'p1', { type: 'build', idx: 6 }, /Build evenly/);
  deq(E.manageable(s, 'p1').build, [8, 9]);
  s = act(s, 'p1', { type: 'build', idx: '8' }); s = act(s, 'p1', { type: 'build', idx: 9 });
  deq([6, 8, 9].map(i => s.props[i].houses), [1, 1, 1]);
  fail(cashOf(clone(s), 'p1', 49), 'p1', { type: 'build', idx: 6 }, /costs \$50 but you have only \$49/);
});
test('Build: a hotel needs 4 houses on every lot and gives the 4 houses back', () => {
  let s = houses(own(game(2), 'p1', 6, 8, 9), [[6, 4], [8, 4], [9, 3]]);
  fail(s, 'p1', { type: 'build', idx: 6 }, /Build evenly/);
  s = act(s, 'p1', { type: 'build', idx: 9 });
  eq(s.bank.houses, 20);
  s = act(s, 'p1', { type: 'build', idx: 6 });
  eq(s.props[6].houses, 5); eq(s.bank.hotels, 11); eq(s.bank.houses, 24);
  logged(s, 'Ann built a hotel on Humboldt Park for $50.');
  fail(s, 'p1', { type: 'build', idx: 6 }, /already has a hotel/);
  eq(E.rentFor(s, 6), 550);
});
test('Build: the bank has only 32 houses and 12 hotels', () => {
  let s = houses(own(game(2), 'p1', 6, 8, 9, 11, 13, 14, 16, 18, 19),
    [[6, 4], [8, 4], [9, 4], [11, 4], [13, 4], [14, 4], [16, 3], [18, 3], [19, 2]]);
  eq(s.bank.houses, 0);
  fail(s, 'p1', { type: 'build', idx: 19 }, /The bank has no houses left/);
  assert(!E.manageable(s, 'p1').build.includes(19));
  s = act(s, 'p1', { type: 'build', idx: 6 });               // a hotel needs no house from the bank
  eq(s.bank.houses, 4); eq(s.bank.hotels, 11);
  s = act(s, 'p1', { type: 'build', idx: 19 });
  const t = own(game(2), 'p1', 6, 8, 9, 11, 13, 14, 16, 18, 19, 21, 23, 24, 26, 27, 29);
  [6, 8, 9, 11, 13, 14, 16, 18, 19, 21, 23, 24].forEach(i => setHouses(t, i, 5));
  houses(t, [[26, 4], [27, 4], [29, 4]]);
  eq(t.bank.hotels, 0); eq(t.bank.houses, 20);
  fail(t, 'p1', { type: 'build', idx: 26 }, /The bank has no hotels left/);
});
test('Build: fine in the buy phase, from jail and on other turns; never in debt or auction', () => {
  let s = act(dice(own(game(2), 'p1', 6, 8, 9), 1, 2), 'p1', roll);   // buy phase on Pilsen
  s = act(s, 'p1', { type: 'build', idx: 6 });
  s = act(s, 'p1', { type: 'buy' });
  s = act(s, 'p1', endTurn);
  s = act(s, 'p1', { type: 'build', idx: 8 });                       // during Ben's turn
  let d = act(dice(cashOf(houses(own(game(2), 'p1', 6, 8, 9, 39), [[6, 1], [8, 1], [9, 1]]), 'p1', 100), 1, 3), 'p1', roll);
  eq(d.phase, 'debt');
  mortgaged(d = clone(d), 39);
  fail(d, 'p1', { type: 'build', idx: 6 }, /can't build while a debt is being settled/);
  fail(d, 'p1', { type: 'unmortgage', idx: 39 }, /can't pay off a mortgage while a debt is being settled/);
  assert(E.legal(d, 'p1').includes('sell'));
});
test('Sell: half the build cost, evenly', () => {
  let s = houses(own(game(2), 'p1', 6, 8, 9, 5), [[6, 2], [8, 2], [9, 1]]);
  fail(s, 'p1', { type: 'sell', idx: 9 }, /Sell evenly/);
  fail(s, 'p1', { type: 'sell', idx: 5 }, /no buildings on Union Station/);
  fail(s, 'p2', { type: 'sell', idx: 6 }, /You don't own Humboldt Park/);
  deq(E.sellPreview(s, 'p1', 6), { ok: true, refund: 25, changes: [{ idx: 6, houses: 1 }] });
  s = act(s, 'p1', { type: 'sell', idx: 6 });
  deq([6, 8, 9].map(i => s.props[i].houses), [1, 2, 1]);
  eq(cash(s, 'p1'), 1525); eq(s.bank.houses, 28);
  deq(evs(s, 'sell'), [{ type: 'sell', pid: 'p1', idx: 6, houses: 1 }]);
  logged(s, 'Ann sold a house on Humboldt Park for $25.');
});
test('Sell: a hotel goes back to 4 houses when the bank has them', () => {
  let s = act(houses(own(game(2), 'p1', 6, 8, 9), [[6, 5], [8, 5], [9, 5]]), 'p1', { type: 'sell', idx: 8 });
  deq([6, 8, 9].map(i => s.props[i].houses), [5, 4, 5]);
  eq(cash(s, 'p1'), 1525); eq(s.bank.hotels, 10); eq(s.bank.houses, 28);
  logged(s, 'Ann sold the hotel on Logan Square for $25.');
});
test('Sell: a hotel during a house shortage breaks the set down evenly (documented rule)', () => {
  // bank has 3 houses: [5,4,4] -> [4,4,3]: two levels sold
  let a = houses(own(game(2), 'p1', 6, 8, 9, 11, 13, 14, 16, 18, 19),
    [[6, 5], [8, 4], [9, 4], [11, 4], [13, 4], [14, 4], [16, 3], [18, 3], [19, 3]]);
  eq(a.bank.houses, 3);
  deq(E.sellPreview(a, 'p1', 6), { ok: true, refund: 50, changes: [{ idx: 6, houses: 4 }, { idx: 9, houses: 3 }] });
  a = act(a, 'p1', { type: 'sell', idx: 6 });
  deq([6, 8, 9].map(i => a.props[i].houses), [4, 4, 3]);
  eq(cash(a, 'p1'), 1550); eq(a.bank.houses, 0); eq(a.bank.hotels, 12);
  logged(a, /the bank was short of houses/);
  // bank has no houses: both brown hotels come off entirely
  let b = houses(own(game(2), 'p1', 1, 3, 6, 8, 9, 11, 13, 14, 16, 18, 19),
    [[1, 5], [3, 5], [6, 4], [8, 4], [9, 4], [11, 4], [13, 4], [14, 4], [16, 3], [18, 3], [19, 2]]);
  eq(b.bank.houses, 0);
  b = act(b, 'p1', { type: 'sell', idx: 1 });
  deq([1, 3].map(i => b.props[i].houses), [0, 0]); eq(cash(b, 'p1'), 1500 + 10 * 25); eq(b.bank.hotels, 12);
  // bank has 2 houses: [5,5,5] -> [1,1,0]
  let c = houses(own(game(2), 'p1', 6, 8, 9, 11, 13, 14, 16, 18, 19, 21, 23, 24),
    [[6, 5], [8, 5], [9, 5], [11, 4], [13, 4], [14, 4], [16, 4], [18, 4], [19, 4], [21, 2], [23, 2], [24, 2]]);
  eq(c.bank.houses, 2);
  c = act(c, 'p1', { type: 'sell', idx: 6 });
  deq([6, 8, 9].map(i => c.props[i].houses), [1, 1, 0]); eq(cash(c, 'p1'), 1500 + 13 * 25); eq(c.bank.houses, 0);
});

// ================================================================ mortgages
test('Mortgage: half the price; never while the colour set has buildings', () => {
  let s = setHouses(own(game(2), 'p1', 1, 3, 12), 1, 1);
  fail(s, 'p1', { type: 'mortgage', idx: 3 }, /Sell every building in South Side before mortgaging Pilsen/);
  s = act(s, 'p1', { type: 'sell', idx: 1 });
  s = act(s, 'p1', { type: 'mortgage', idx: 3 });
  eq(s.props[3].mortgaged, true); eq(cash(s, 'p1'), 1500 + 25 + 30);
  deq(evs(s, 'mortgage'), [{ type: 'mortgage', pid: 'p1', idx: 3, on: true }]);
  logged(s, 'Ann mortgaged Pilsen for $30.');
  fail(s, 'p1', { type: 'mortgage', idx: 3 }, /already mortgaged/);
  fail(s, 'p1', { type: 'build', idx: 1 }, /Pay off the mortgages/);
  s = act(s, 'p1', { type: 'mortgage', idx: 12 });
  eq(cash(s, 'p1'), 1555 + 75);
});
test('Unmortgage: the mortgage value plus 10%', () => {
  deq([3, 12, 5, 37, 39].map(i => E.unmortgageCost(i)), [33, 83, 110, 193, 220]);
  let s = mortgaged(own(game(2), 'p1', 3, 12), 3, 12);
  s = act(s, 'p1', { type: 'unmortgage', idx: 3 });
  eq(s.props[3].mortgaged, false); eq(cash(s, 'p1'), 1467);
  deq(evs(s, 'mortgage'), [{ type: 'mortgage', pid: 'p1', idx: 3, on: false }]);
  logged(s, 'Ann paid off the mortgage on Pilsen for $33.');
  fail(s, 'p1', { type: 'unmortgage', idx: 3 }, /Pilsen is not mortgaged/);
  fail(cashOf(clone(s), 'p1', 10), 'p1', { type: 'unmortgage', idx: 12 }, /costs \$83 but you have only \$10/);
});
test('Helpers: buildCost, mortgageValue, unmortgageCost, netWorth, liquidValue, propsOf, ownsGroup', () => {
  deq([1, 6, 11, 16, 21, 26, 31, 37, 5, 12, 0, 'x'].map(i => E.buildCost(i)), [50, 50, 100, 100, 150, 150, 200, 200, 0, 0, 0, 0]);
  deq([1, 39, 5, 12, 0].map(i => E.mortgageValue(i)), [30, 200, 100, 75, 0]);
  const s = cashOf(mortgaged(houses(own(game(2), 'p1', 6, 8, 9, 39), [[6, 1], [8, 1], [9, 1]]), 39), 'p1', 100);
  eq(E.netWorth(s, 'p1'), 100 + 320 + 150 + 200);
  eq(E.liquidValue(s, 'p1'), 100 + 75 + 160);
  eq(E.netWorth(s, 'p2'), 1500); eq(E.liquidValue(s, 'p2'), 1500);
  eq(E.netWorth(houses(clone(s), [[6, 5], [8, 5], [9, 5]]), 'p1'), 100 + 320 + 750 + 200);
  deq(E.propsOf(s, 'p1'), [6, 8, 9, 39]); deq(E.propsOf(s, 'p2'), []);
  eq(E.ownsGroup(s, 'p1', 'lblue'), true); eq(E.ownsGroup(s, 'p1', 'dblue'), false); eq(E.ownsGroup(s, 'p1', 'nope'), false);
  eq(E.currentPlayer(s).id, 'p1'); eq(E.player(s, 'p2').name, 'Ben');
  eq(E.groupOf(6), 'lblue'); eq(E.groupOf(0), null);
});

// ================================================================ trades
test('Trade: who may offer what, and when', () => {
  let s = cashOf(own(own(game(3), 'p1', 1), 'p2', 3, 5), 'p2', 100);
  const T = (o, re, who) => fail(s, who || 'p1', Object.assign({ type: 'proposeTrade' }, o), re);
  T({ to: 'p1', give: { cash: 10 } }, /not your turn/, 'p2');
  T({ to: 'p1', give: { cash: 10 } }, /trade with yourself/);
  T({ to: 'p9', give: { cash: 10 } }, /not in this game/);
  T({ to: {}, give: { cash: 10 } }, /Choose a player/);
  T({ to: 'p2' }, /The offer is empty/);
  T({ to: 'p2', give: { props: [3] } }, /Ann doesn't own Pilsen/);
  T({ to: 'p2', get: { props: [1] } }, /Ben doesn't own Little Village/);
  T({ to: 'p2', give: { cash: 1501 } }, /Ann has only \$1,500 to offer/);
  T({ to: 'p2', get: { cash: 101 } }, /Ben doesn't have that much cash/);
  T({ to: 'p2', give: { jailCards: 1 } }, /Ann doesn't have 1 Get Out of Jail Free card/);
  T({ to: 'p2', give: { cash: -5 } }, /non-negative/);
  T({ to: 'p2', give: { cash: 2.5 } }, /whole/);
  T({ to: 'p2', give: { props: [0] } }, /Only streets, transit lines and utilities/);
  T({ to: 'p2', give: { props: '1' } }, /must be a list/);
  T({ to: 'p2', give: { jailCards: 3 } }, /0, 1 or 2/);
  T({ to: 'p2', give: 'everything' }, /malformed/);
  fail(bankruptSeat(clone(s), 'p3'), 'p1', { type: 'proposeTrade', to: 'p3', give: { cash: 1 } }, /Cat is bankrupt/);
  const b = houses(own(clone(s), 'p1', 6, 8, 9), [[8, 1]]);
  fail(b, 'p1', { type: 'proposeTrade', to: 'p2', give: { props: [6] } }, /Sell the buildings in Northwest Side before trading Humboldt Park/);
  fail(cashOf(mortgaged(clone(s), 1), 'p2', 2), 'p1', { type: 'proposeTrade', to: 'p2', give: { props: [1] } },
    /Ben couldn't afford the \$3 interest/);
  const okWithCash = act(cashOf(mortgaged(clone(s), 1), 'p2', 0), 'p1', { type: 'proposeTrade', to: 'p2', give: { props: [1], cash: 5 } });
  eq(okWithCash.trade.to, 'p2');                             // cash received in the same deal covers the interest
  let post = act(dice(clone(s), 1, 1), 'p1', roll);          // postRoll with doubles still allows proposing
  eq(post.phase, 'postRoll');
  act(post, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: 1 } });
});
test('Trade: a pending offer freezes the game until it is answered', () => {
  let s = own(own(game(3), 'p1', 1), 'p2', 3);
  s = act(s, 'p1', { type: 'proposeTrade', to: 'p2', give: { props: [1, 1], cash: '25' }, get: { props: [3] }, extra: 'ignored' });
  deq(s.trade, { id: 't1', from: 'p1', to: 'p2', give: { cash: 25, props: [1], jailCards: 0 }, get: { cash: 0, props: [3], jailCards: 0 } });
  deq(evs(s, 'trade'), [{ type: 'trade', from: 'p1', to: 'p2', result: 'proposed' }]);
  logged(s, 'Ann offered Ben a trade: Little Village and $25 for Pilsen.');
  eq(E.whoMustAct(s), 'p2');
  deq(E.legal(s, 'p2'), ['respondTrade', 'endGame']);
  deq(E.legal(s, 'p1'), ['cancelTrade', 'endGame']);
  deq(E.legal(s, 'p3'), ['endGame']);
  fail(s, 'p1', roll, /waiting for Ben's answer/);
  fail(s, 'p2', { type: 'mortgage', idx: 3 }, /waiting for Ben's answer/);
  fail(s, 'p1', { type: 'proposeTrade', to: 'p3', give: { cash: 1 } }, /waiting/);
  fail(s, 'p3', { type: 'respondTrade', accept: true }, /Only Ben can answer/);
  fail(s, 'p2', { type: 'respondTrade', accept: 'yes' }, /accept: true or false/);
  fail(s, 'p2', { type: 'cancelTrade' }, /Only the player who made the offer/);
  const rej = act(s, 'p2', { type: 'respondTrade', accept: false });
  eq(rej.trade, null); eq(rej.props[1].owner, 'p1'); eq(rej.props[3].owner, 'p2');
  deq(evs(rej, 'trade'), [{ type: 'trade', from: 'p1', to: 'p2', result: 'rejected' }]);
  logged(rej, "Ben turned down Ann's trade offer.");
  const can = act(clone(s), 'p1', { type: 'cancelTrade' });
  eq(can.trade, null);
  deq(evs(can, 'trade'), [{ type: 'trade', from: 'p1', to: 'p2', result: 'cancelled' }]);
  act(rej, 'p1', roll);                                      // the game goes on
});
test('Trade: accepting swaps everything; 10% interest is due on each mortgaged lot received', () => {
  let s = giveCard(mortgaged(own(own(game(2), 'p1', 3), 'p2', 5), 3, 5), 'p1', 'chance');
  const offer = { type: 'proposeTrade', to: 'p2', give: { props: [3], cash: 100, jailCards: 1 }, get: { props: [5], cash: 50 } };
  deq(E.tradeFees(s, offer), { from: 10, to: 3 });
  deq(E.validateTrade(s, Object.assign({ from: 'p1' }, offer)), { ok: true });
  s = act(s, 'p1', offer);
  s = act(s, 'p2', { type: 'respondTrade', accept: true });
  eq(s.trade, null);
  eq(s.props[3].owner, 'p2'); eq(s.props[3].mortgaged, true);
  eq(s.props[5].owner, 'p1'); eq(s.props[5].mortgaged, true);
  eq(cash(s, 'p1'), 1500 - 100 + 50 - 10); eq(cash(s, 'p2'), 1500 + 100 - 50 - 3);
  deq(P(s, 'p1').jailCards, []); deq(P(s, 'p2').jailCards, ['chance']);
  deq(evs(s, 'trade'), [{ type: 'trade', from: 'p1', to: 'p2', result: 'accepted' }]);
  deq(evs(s, 'pay').filter(e => e.to === null), [{ type: 'pay', from: 'p1', to: null, amount: 10 }, { type: 'pay', from: 'p2', to: null, amount: 3 }]);
  logged(s, "Ben accepted Ann's trade.");
  logged(s, 'Ann paid $10 interest on the mortgaged property received.');
});
test('Trade: accepting is refused if the receiver cannot pay the interest', () => {
  const s = cashOf(mortgaged(own(game(2), 'p1', 3), 3), 'p2', 2);
  s.trade = { id: 't9', from: 'p1', to: 'p2', give: { cash: 0, props: [3], jailCards: 0 }, get: { cash: 0, props: [], jailCards: 0 } };
  fail(s, 'p2', { type: 'respondTrade', accept: true }, /This trade can't go through: Ben couldn't afford the \$3 interest/);
  const r = act(clone(s), 'p2', { type: 'respondTrade', accept: false });
  eq(r.props[3].owner, 'p1');
});
test('Trade: validateTrade checks content (owners, buildings, cash, cards, fees)', () => {
  const s = own(own(game(2), 'p1', 1), 'p2', 3);
  deq(E.validateTrade(s, { from: 'p1', to: 'p2', give: { props: [1] }, get: { props: [3], cash: 10 } }), { ok: true });
  assert(/doesn't own/.test(E.validateTrade(s, { from: 'p1', to: 'p2', give: { props: [3] } }).reason));
  assert(/empty/.test(E.validateTrade(s, { from: 'p1', to: 'p2', give: {}, get: {} }).reason));
  eq(E.validateTrade(s, { to: 'p2', give: { cash: 1 } }).ok, false);
  eq(E.validateTrade(s, null).ok, false);
  eq(E.validateTrade(null, { from: 'p1', to: 'p2', give: { cash: 1 } }).ok, false);
});

// ================================================================ debts
test('Debt: unpaid rent -> raise cash -> payDebt -> the turn goes on (doubles kept)', () => {
  let s = cashOf(at(houses(own(own(game(2), 'p2', 1, 3), 'p1', 6, 8, 9), [[3, 1], [6, 1], [8, 1], [9, 1]]), 'p1', 1), 'p1', 10);
  s = act(dice(s, 1, 1), 'p1', roll);                                  // 1 -> Pilsen (1 house): $20
  eq(s.phase, 'debt');
  deq(s.debt && { pid: s.debt.pid, amount: s.debt.amount, creditor: s.debt.creditor, creditors: s.debt.creditors, reason: s.debt.reason },
    { pid: 'p1', amount: 20, creditor: 'p2', creditors: [], reason: 'rent for Pilsen' });
  eq(cash(s, 'p1'), 10); eq(E.whoMustAct(s), 'p1');
  logged(s, /Ann owes \$20 \(rent for Pilsen\) to Ben but has only \$10/);
  const L = E.legal(s, 'p1');
  assert(L.includes('sell') && L.includes('bankrupt') && !L.includes('payDebt') && !L.includes('mortgage'));
  fail(s, 'p2', { type: 'payDebt' }, /Only Ann can settle this debt/);
  fail(s, 'p2', { type: 'bankrupt' }, /Only the player in debt/);
  fail(s, 'p1', { type: 'payDebt' }, /You owe \$20 but have only \$10/);
  fail(s, 'p1', roll, /settle a debt/);
  s = act(s, 'p1', { type: 'sell', idx: 6 });
  s = act(s, 'p1', { type: 'payDebt' });
  eq(cash(s, 'p1'), 15); eq(cash(s, 'p2'), 1520); eq(s.debt, null);
  eq(s.phase, 'postRoll'); eq(s.canRollAgain, true);
  logged(s, 'Ann paid $20 rent to Ben for Pilsen.');
});
test('Debt: a tax you cannot pay goes through the debt phase to the bank', () => {
  let s = act(dice(cashOf(own(game(2), 'p1', 39), 'p1', 100), 1, 3), 'p1', roll);
  eq(s.debt.creditor, null); eq(s.debt.amount, 200); eq(s.debt.reason, 'Cook County Tax');
  s = act(s, 'p1', { type: 'mortgage', idx: 39 });
  s = act(s, 'p1', { type: 'payDebt' });
  eq(cash(s, 'p1'), 100); eq(s.phase, 'postRoll');
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 200 }]);
});
test("Debt: 'pay each player' you cannot cover -> creditor 'many'", () => {
  let s = act(dice(stack(cashOf(own(game(3), 'p1', 39), 'p1', 60), 'chance', 'w15'), 3, 4), 'p1', roll);
  eq(s.phase, 'debt'); eq(s.debt.creditor, 'many'); eq(s.debt.amount, 100);
  deq(s.debt.creditors, [{ pid: 'p2', amount: 50 }, { pid: 'p3', amount: 50 }]);
  eq(s.debt.reason, '$50 to each player');
  s = act(s, 'p1', { type: 'mortgage', idx: 39 });
  s = act(s, 'p1', { type: 'payDebt' });
  eq(cash(s, 'p1'), 160); eq(cash(s, 'p2'), 1550); eq(cash(s, 'p3'), 1550); eq(s.phase, 'postRoll');
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: 'p2', amount: 50 }, { type: 'pay', from: 'p1', to: 'p3', amount: 50 }]);
  logged(s, 'Ann paid $50 to each player.');
});
test('Debt: birthday money — a short payer settles, then the collection continues', () => {
  let s = act(dice(stack(at(cashOf(own(game(3), 'p2', 39), 'p2', 5), 'p1', 10), 'chest', 'n9'), 3, 4), 'p1', roll);
  eq(s.phase, 'debt'); eq(s.debt.pid, 'p2'); eq(s.debt.creditor, 'p1'); eq(s.debt.amount, 10);
  eq(cash(s, 'p3'), 1500); eq(s.turn, 0); eq(E.whoMustAct(s), 'p2');
  const L1 = E.legal(s, 'p1');
  assert(!L1.includes('endTurn') && !L1.includes('roll'));
  s = act(s, 'p2', { type: 'mortgage', idx: 39 });
  s = act(s, 'p2', { type: 'payDebt' });
  eq(cash(s, 'p2'), 195); eq(cash(s, 'p3'), 1490); eq(cash(s, 'p1'), 1520);
  eq(s.phase, 'postRoll'); eq(s.turn, 0); eq(E.whoMustAct(s), 'p1');
});
test('Debt: birthday money — a payer who goes bankrupt hands everything to the birthday player', () => {
  let s = act(dice(stack(at(mortgaged(own(cashOf(game(3), 'p2', 5), 'p2', 1), 1), 'p1', 10), 'chest', 'n9'), 3, 4), 'p1', roll);
  s = act(s, 'p2', { type: 'bankrupt' });
  eq(P(s, 'p2').bankrupt, true);
  eq(s.props[1].owner, 'p1'); eq(s.props[1].mortgaged, true);
  eq(cash(s, 'p1'), 1500 + 5 + 10); eq(cash(s, 'p3'), 1490);
  eq(s.phase, 'postRoll'); eq(s.turn, 0);
  deq(evs(s, 'bankrupt'), [{ type: 'bankrupt', pid: 'p2', creditor: 'p1' }]);
});
test('Debt: other players may sell or mortgage meanwhile; nobody may build or unmortgage', () => {
  let s = act(dice(cashOf(own(game(3), 'p3', 39, 37), 'p1', 50), 1, 3), 'p1', roll);
  eq(s.phase, 'debt');
  s = act(s, 'p3', { type: 'mortgage', idx: 39 });
  fail(s, 'p3', { type: 'unmortgage', idx: 39 }, /while a debt is being settled/);
  fail(s, 'p3', { type: 'build', idx: 37 }, /while a debt is being settled/);
});

// ================================================================ bankruptcy & game over
test('Bankruptcy to a player: buildings sold for the creditor, then cash, deeds (mortgages kept) and cards', () => {
  let s = giveCard(cashOf(mortgaged(houses(own(game(3), 'p1', 3, 6, 8, 9), [[6, 2], [8, 2], [9, 2]]), 3), 'p1', 30), 'p1', 'chance');
  houses(own(s, 'p2', 37, 39), [[37, 5], [39, 5]]);
  s = act(dice(at(s, 'p1', 33), 3, 3), 'p1', roll);                 // Magnificent Mile hotel: $2,000
  eq(s.debt.amount, 2000); eq(s.debt.creditor, 'p2');
  s = act(s, 'p1', { type: 'bankrupt' });
  const ann = P(s, 'p1');
  eq(ann.bankrupt, true); eq(ann.cash, 0); deq(ann.jailCards, []); deq(E.propsOf(s, 'p1'), []);
  eq(cash(s, 'p2'), 1500 + 6 * 25 + 30);
  [3, 6, 8, 9].forEach(i => eq(s.props[i].owner, 'p2'));
  eq(s.props[3].mortgaged, true); [6, 8, 9].forEach(i => { eq(s.props[i].houses, 0); eq(s.props[i].mortgaged, false); });
  eq(s.bank.houses, 32); eq(s.bank.hotels, 10);
  deq(P(s, 'p2').jailCards, ['chance']);
  deq(evs(s, 'bankrupt'), [{ type: 'bankrupt', pid: 'p1', creditor: 'p2' }]);
  eq(s.turn, 1); eq(s.phase, 'preRoll'); eq(s.canRollAgain, false);
  logged(s, 'Ann is bankrupt! Ben takes $180 and Pilsen, Humboldt Park, Logan Square and Wicker Park.');
});
test('Bankruptcy to the bank: deeds go back unowned and unmortgaged, cards back to their decks', () => {
  let s = giveCard(cashOf(mortgaged(houses(own(game(3), 'p1', 3, 6, 8, 9), [[6, 1], [8, 1], [9, 1]]), 3), 'p1', 50), 'p1', 'chest');
  s = act(dice(s, 1, 3), 'p1', roll);
  s = act(s, 'p1', { type: 'bankrupt' });
  [3, 6, 8, 9].forEach(i => deq(s.props[i], { owner: null, houses: 0, mortgaged: false }));
  eq(s.bank.houses, 32);
  eq(s.decks.chest.order.length, 16); eq(s.decks.chest.order[15], 'n5');
  eq(P(s, 'p1').cash, 0); eq(s.turn, 1); eq(s.pot, 0);
  deq(evs(s, 'bankrupt'), [{ type: 'bankrupt', pid: 'p1', creditor: null }]);
  deq(evs(s, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 50 }]);
  logged(s, 'Ann is bankrupt! Pilsen, Humboldt Park, Logan Square and Wicker Park return to the bank.');
});
test("Bankruptcy on a 'pay each player' debt goes to the bank", () => {
  let s = act(dice(stack(cashOf(own(game(3), 'p1', 1), 'p1', 60), 'chance', 'w15'), 3, 4), 'p1', roll);
  s = act(s, 'p1', { type: 'bankrupt' });
  eq(cash(s, 'p2'), 1500); eq(cash(s, 'p3'), 1500); eq(s.props[1].owner, null);
  deq(evs(s, 'bankrupt'), [{ type: 'bankrupt', pid: 'p1', creditor: 'many' }]);
  eq(s.turn, 1);
});
test('Bankrupt players are skipped in turns and auctions', () => {
  let s = bankruptSeat(game(3), 'p2');
  s.phase = 'postRoll';
  s = act(s, 'p1', endTurn);
  eq(s.turn, 2);
  s = act(dice(s, 1, 2), 'p3', roll);
  s = act(s, 'p3', { type: 'auction' });
  deq(s.auction.bidders, ['p1', 'p3']);
  fail(s, 'p2', { type: 'pass' }, /Ben is bankrupt and can no longer act/);
});
test('Game over: the last player standing wins; nothing else can happen', () => {
  let s = cashOf(at(houses(own(game(2), 'p2', 37, 39), [[37, 5], [39, 5]]), 'p1', 33), 'p1', 100);
  s = act(dice(s, 3, 3), 'p1', roll);
  s = act(s, 'p1', { type: 'bankrupt' });
  eq(s.phase, 'gameOver'); eq(s.winner, 'p2'); eq(s.turn, 1);
  deq(evs(s, 'gameOver'), [{ type: 'gameOver', winner: 'p2', reason: 'bankruptcy' }]);
  eq(E.whoMustAct(s), null);
  deq(E.legal(s, 'p2'), []); deq(E.legal(s, 'p1'), []);
  ['roll', 'endTurn', 'endGame', 'payDebt'].forEach(t => fail(s, 'p2', { type: t }, /The game is over/));
  logged(s, 'Ben is the last tycoon standing and wins the game!');
});

// ================================================================ endGame
test('endGame: the highest net worth wins; the reason is logged and reported', () => {
  const s = cashOf(cashOf(mortgaged(own(cashOf(own(game(3), 'p1', 39), 'p1', 1000), 'p3', 1), 1), 'p3', 1300), 'p2', 1450);
  deq(s.players.map(p => E.netWorth(s, p.id)), [1400, 1450, 1330]);
  const m = act(clone(s), 'p3', { type: 'endGame' });   // an admin action: accepted from any seat (the app restricts it)
  eq(m.phase, 'gameOver'); eq(m.winner, 'p2'); eq(m.turn, 1);
  deq(evs(m, 'gameOver'), [{ type: 'gameOver', winner: 'p2', reason: 'manual' }]);
  logged(m, 'The game was ended early.');
  logged(m, 'Ben wins with a net worth of $1,450!');
  const t = act(clone(s), 'p1', { type: 'endGame', reason: 'time' });
  logged(t, "Time's up!"); eq(evs(t, 'gameOver')[0].reason, 'time');
  const r = act(clone(s), 'p1', { type: 'endGame', reason: 'rounds' });
  logged(r, 'Round limit reached.');
  fail(s, 'p1', { type: 'endGame', reason: 'boredom' }, /Unknown reason/);
  const g = E.applyAction(s, null, { type: 'endGame' });   // no seat at all (host console)
  eq(g.ok, true);
});
test('endGame: ties go to the player with more cash, then seat order', () => {
  const s = cashOf(own(game(2), 'p1', 3), 'p1', 1440);   // both worth $1,500
  eq(act(s, 'p1', { type: 'endGame' }).winner, 'p2');
  eq(act(game(3), 'p2', { type: 'endGame' }).winner, 'p1');
});
test('endGame: works mid-auction, mid-debt and with a trade pending', () => {
  let a = act(act(dice(game(2), 1, 2), 'p1', roll), 'p1', { type: 'auction' });
  let ea = act(a, 'p2', { type: 'endGame' });
  eq(ea.auction, null); eq(ea.phase, 'gameOver'); eq(ea.props[3].owner, null);
  let d = act(dice(cashOf(game(2), 'p1', 10), 1, 3), 'p1', roll);
  eq(act(d, 'p1', { type: 'endGame' }).debt, null);
  let t = act(own(game(2), 'p1', 1), 'p1', { type: 'proposeTrade', to: 'p2', give: { props: [1] } });
  assert(E.legal(t, 'p2').includes('endGame'));
  eq(act(t, 'p2', { type: 'endGame' }).trade, null);
});

// ================================================================ house rules: Free Parking jackpot
test('Free Parking jackpot: taxes, card fines, repairs and jail fines feed the pot', () => {
  let tax = act(dice(game(2, FP), 1, 3), 'p1', roll);
  eq(tax.pot, 200); eq(cash(tax, 'p1'), 1300);
  deq(evs(tax, 'pay'), [{ type: 'pay', from: 'p1', to: null, amount: 200, toPot: true }]);
  logged(tax, 'Ann paid the $200 Cook County Tax (into the Free Parking pot).');
  let fine = act(dice(stack(at(game(2, FP), 'p1', 10), 'chest', 'n3'), 3, 4), 'p1', roll);
  eq(fine.pot, 50);
  let rep = act(dice(stack(houses(own(game(2, FP), 'p1', 6, 8, 9), [[6, 1], [8, 1], [9, 1]]), 'chance', 'w12'), 3, 4), 'p1', roll);
  eq(rep.pot, 75); eq(cash(rep, 'p1'), 1425);
  let pj = act(jail(game(2, FP), 'p1'), 'p1', { type: 'payJail' });
  eq(pj.pot, 50);
  let third = act(dice(jail(game(2, FP), 'p1', 2), 1, 2), 'p1', roll);
  eq(third.pot, 50);
  let viaDebt = act(dice(cashOf(own(game(2, FP), 'p1', 39), 'p1', 100), 1, 3), 'p1', roll);
  eq(viaDebt.pot, 0);
  viaDebt = act(act(viaDebt, 'p1', { type: 'mortgage', idx: 39 }), 'p1', { type: 'payDebt' });
  eq(viaDebt.pot, 200); eq(cash(viaDebt, 'p1'), 100);
  let jailDebt = act(dice(cashOf(own(jail(game(2, FP), 'p1', 2), 'p1', 13), 'p1', 20), 1, 2), 'p1', roll);
  jailDebt = act(act(jailDebt, 'p1', { type: 'mortgage', idx: 13 }), 'p1', { type: 'payDebt' });
  eq(jailDebt.pot, 50); eq(pos(jailDebt, 'p1'), 13);
});
test('Free Parking jackpot: purchases, buildings, unmortgaging, trade interest, rent and bankruptcy never feed it', () => {
  let s = mortgaged(own(own(game(2, FP), 'p1', 6, 8, 9, 39), 'p2', 5), 39, 5);
  s = act(dice(s, 1, 2), 'p1', roll);
  s = act(s, 'p1', { type: 'buy' });
  s = act(s, 'p1', { type: 'build', idx: 6 });
  s = act(s, 'p1', { type: 'unmortgage', idx: 39 });
  s = act(s, 'p1', { type: 'proposeTrade', to: 'p2', give: { cash: 10 }, get: { props: [5] } });
  s = act(s, 'p2', { type: 'respondTrade', accept: true });
  eq(s.pot, 0);
  s = act(s, 'p1', endTurn);
  s = act(dice(s, 3, 3), 'p2', roll);                       // Ben -> Humboldt Park (1 house): rent to Ann
  eq(cash(s, 'p2'), 1510 - 30); eq(s.pot, 0);
  let b = act(dice(cashOf(game(2, FP), 'p1', 50), 1, 3), 'p1', roll);
  b = act(b, 'p1', { type: 'bankrupt' });
  eq(b.pot, 0);
});
test('Free Parking jackpot: landing there collects the whole pot', () => {
  let s = at(game(2, FP), 'p1', 13);
  s.pot = 350;
  s = act(dice(s, 3, 4), 'p1', roll);
  eq(cash(s, 'p1'), 1850); eq(s.pot, 0);
  deq(evs(s, 'pay'), [{ type: 'pay', from: null, to: 'p1', amount: 350, pot: true }]);
  logged(s, 'Ann hit the Free Parking jackpot: $350!');
  let e = act(dice(at(game(2, FP), 'p1', 13), 3, 4), 'p1', roll);
  eq(evs(e, 'pay').length, 0); logged(e, /jackpot is empty/);
  let c = act(dice(at(game(2, FP), 'p2', 13), 1, 3), 'p1', roll);   // full cycle: Ann pays tax, Ben collects
  c = act(c, 'p1', endTurn);
  c = act(dice(c, 3, 4), 'p2', roll);
  eq(cash(c, 'p2'), 1700); eq(c.pot, 0); eq(cash(c, 'p1'), 1300);
});
test('Free Parking jackpot: with the rule off the pot stays at 0', () => {
  let s = act(dice(game(2), 1, 3), 'p1', roll);
  eq(s.pot, 0); eq(cash(s, 'p1'), 1300);
  assert(!evs(s, 'pay').some(e => e.toPot));
  let j = act(jail(game(2), 'p1'), 'p1', { type: 'payJail' });
  eq(j.pot, 0);
});

// ================================================================ house rules: rounds
function pass(s) { s.phase = 'postRoll'; return act(s, E.currentPlayer(s).id, endTurn); }
test('Rounds: the counter goes up each time play wraps back to the first seat', () => {
  let s = game(3);
  eq(s.round, 1);
  s = pass(s); eq(s.turn, 1); eq(s.round, 1);
  s = pass(s); eq(s.turn, 2); eq(s.round, 1);
  s = pass(s); eq(s.turn, 0); eq(s.round, 2);
  logged(s, "Round 2 begins — it's Ann's turn.");
  for (let k = 0; k < 9; k++) s = pass(s);
  eq(s.round, 5); eq(s.phase, 'preRoll');
});
test('Rounds: bankrupt seats are skipped and the wrap still counts', () => {
  let s = bankruptSeat(game(3), 'p3');
  s = pass(s); eq(s.turn, 1); eq(s.round, 1);
  s = pass(s); eq(s.turn, 0); eq(s.round, 2);
  let t = bankruptSeat(game(3), 'p1');
  t.turn = 1;
  t = pass(t); eq(t.turn, 2); eq(t.round, 1);
  t = pass(t); eq(t.turn, 1); eq(t.round, 2);
});
test('Rounds: the round limit ends the game on the endTurn that would start the next round', () => {
  let s = game(2, { roundLimit: 2 });
  s = pass(s); s = pass(s); eq(s.round, 2); eq(s.turn, 0);
  s = pass(s); eq(s.turn, 1);
  s = cashOf(s, 'p1', 2000);
  s = pass(s);
  eq(s.phase, 'gameOver'); eq(s.winner, 'p1'); eq(s.round, 2);
  deq(evs(s, 'gameOver'), [{ type: 'gameOver', winner: 'p1', reason: 'rounds' }]);
  logged(s, 'Round limit reached.');
  logged(s, 'Ann wins with a net worth of $2,000!');
});
test('Rounds: the limit also applies when the last seat of the round goes bankrupt', () => {
  let s = game(3, { roundLimit: 1 });
  s.turn = 2;
  s = act(dice(cashOf(s, 'p3', 100), 1, 3), 'p3', roll);
  s = act(s, 'p3', { type: 'bankrupt' });
  eq(s.phase, 'gameOver'); eq(s.round, 1); eq(s.winner, 'p1');
  eq(evs(s, 'gameOver')[0].reason, 'rounds');
});

// ================================================================ purity, determinism, JSON, remote views, Node
function simplePolicy(s, pid) {
  const L = E.legal(s, pid);
  const m = E.manageable(s, pid);
  if (L.includes('payDebt')) return { type: 'payDebt' };
  if (L.includes('respondTrade')) return { type: 'respondTrade', accept: s.seq % 2 === 0 };
  if (s.phase === 'debt') {
    if (m.sell.length) return { type: 'sell', idx: m.sell[0] };
    if (m.mortgage.length) return { type: 'mortgage', idx: m.mortgage[0] };
    return { type: 'bankrupt' };
  }
  if (L.includes('buy')) return { type: 'buy' };
  if (L.includes('auction')) return { type: 'auction' };
  if (L.includes('bid') && s.auction.high < 40) return { type: 'bid', amount: s.auction.high + 7 };
  if (L.includes('pass')) return { type: 'pass' };
  if (m.build.length && P(s, pid).cash > 400) return { type: 'build', idx: m.build[0] };
  if (L.includes('payJail')) return { type: 'payJail' };
  if (L.includes('roll')) return roll;
  return endTurn;
}
function walk(seed, steps) {
  let s = E.createGame({ players: [{ name: 'A' }, { name: 'B' }, { name: 'C' }], seed, rules: { freeParking: true } });
  const trail = [JSON.stringify(s)];
  for (let k = 0; k < steps && s.phase !== 'gameOver'; k++) {
    const pid = E.whoMustAct(s);
    const r = E.applyAction(deepFreeze(s), pid, simplePolicy(s, pid));
    assert(r.ok, r.error);
    s = r.state;
    trail.push(JSON.stringify(s));
  }
  return { s, trail };
}
// ================================================================ handing money over, paper money, dice skill
test('Manual paying: rent waits for the payer to hand it over; incoming money lands by itself', () => {
  let s = act1(dice(own(game(2), 'p2', 3), 1, 2), 'p1', roll);
  eq(s.phase, 'debt'); deq(s.debt.pid, 'p1'); eq(s.debt.creditor, 'p2'); eq(s.debt.amount, 4);
  eq(cash(s, 'p1'), 1500); eq(cash(s, 'p2'), 1500);
  logged(s, 'Ann owes $4 (rent for Pilsen) to Ben.');
  eq(E.whoMustAct(s), 'p1');
  fail(s, 'p1', endTurn);
  fail(s, 'p1', { type: 'bankrupt' }, /enough cash to pay — hand it over/);
  fail(s, 'p1', { type: 'payDebt', bills: [1, 0, 0, 0, 0, 0, 0] }, /only \$1 — you owe \$4/);
  fail(s, 'p1', { type: 'payDebt', bills: [0, 1, 1, 0, 0, 0, 0] }, /don't need to hand over that \$5 bill/);
  fail(s, 'p1', { type: 'payDebt', bills: [0, 0, 0, 0, 0, 0, 3] }, /don't have that many \$500/);
  fail(s, 'p1', { type: 'payDebt', bills: [4, 0, 0] }, /list of counts/);
  const t = act1(s, 'p1', { type: 'payDebt', bills: [4, 0, 0, 0, 0, 0, 0] });
  eq(cash(t, 'p1'), 1496); eq(cash(t, 'p2'), 1504); eq(t.phase, 'postRoll');
  deq(P(t, 'p1').bills, [1, 5, 5, 6, 2, 2, 2]);
  deq(evs(t, 'handover'), [{ type: 'handover', pid: 'p1', to: 'p2', amount: 4, bills: [4, 0, 0, 0, 0, 0, 0], change: [0, 0, 0, 0, 0, 0, 0] }]);
  logged(t, 'Ann paid $4 rent to Ben for Pilsen.');
  // a $5 bill gets $1 change back from the creditor's side (the bank makes change)
  const u = act1(s, 'p1', { type: 'payDebt', bills: [0, 1, 0, 0, 0, 0, 0] });
  deq(evs(u, 'handover')[0].change, [1, 0, 0, 0, 0, 0, 0]);
  deq(P(u, 'p1').bills, [6, 4, 5, 6, 2, 2, 2]);
  eq(E.billsTotal(P(u, 'p2').bills), 1504);
});
test('Manual paying: taxes, fines, card charges and "pay each player" all wait for a hand-over', () => {
  let s = act1(dice(game(2), 1, 3), 'p1', roll);                        // Cook County Tax
  eq(s.phase, 'debt'); eq(s.debt.creditor, null); eq(s.debt.amount, 200);
  s = act1(s, 'p1', { type: 'payDebt' });
  eq(cash(s, 'p1'), 1300); eq(s.phase, 'postRoll');
  deq(evs(s, 'handover')[0].bills, [0, 0, 0, 0, 0, 2, 0]);             // two $100s, exact
  let c = act1(dice(stack(game(3), 'chance', 'w15'), 3, 4), 'p1', roll);  // pay each player $50
  eq(c.phase, 'debt'); eq(c.debt.creditor, 'many'); eq(c.debt.amount, 100);
  c = act1(c, 'p1', { type: 'payDebt' });
  eq(cash(c, 'p2'), 1550); eq(cash(c, 'p3'), 1550); eq(cash(c, 'p1'), 1400);
  let j = act1(dice(jail(game(2), 'p1', 2), 1, 2), 'p1', roll);         // third failed jail roll -> $50 fine
  eq(j.phase, 'debt'); eq(j.debt.amount, 50);
  j = act1(j, 'p1', { type: 'payDebt' });
  eq(P(j, 'p1').inJail, false); eq(pos(j, 'p1'), 13);
});
test('Manual paying: birthday money is handed over by each player in turn', () => {
  let s = act1(dice(stack(at(game(3), 'p1', 10), 'chest', 'n9'), 3, 4), 'p1', roll);
  eq(s.phase, 'debt'); eq(s.debt.pid, 'p2'); eq(s.debt.creditor, 'p1');
  s = act1(s, 'p2', { type: 'payDebt' });
  eq(s.phase, 'debt'); eq(s.debt.pid, 'p3');
  s = act1(s, 'p3', { type: 'payDebt', bills: [0, 0, 1, 0, 0, 0, 0] });
  eq(s.phase, 'postRoll'); eq(cash(s, 'p1'), 1520);
});
test('Paper money: the classic $1,500 wallet; every wallet always adds up to cash', () => {
  const s = game(3);
  s.players.forEach(p => deq(p.bills, [5, 5, 5, 6, 2, 2, 2]));
  eq(E.billsTotal(s.players[0].bills), 1500);
  const g = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: 1, startCash: 2000 });
  deq(g.players[0].bills, E.billsFor(2000));
  deq(E.billsFor(1789), [4, 1, 1, 1, 1, 2, 3]);
  // buying is counted out of the wallet automatically, with change
  let b = act(dice(game(2), 2, 3), 'p1', roll);                       // Union Station ($200)
  b = act(b, 'p1', { type: 'buy' });
  eq(cash(b, 'p1'), 1300); eq(E.billsTotal(P(b, 'p1').bills), 1300);
  // an old save without bills gets a wallet from its cash
  const old = clone(game(2)); delete old.players[0].bills; old.players[0].cash = 1234;
  deq(E.walletOf(old.players[0]), E.billsFor(1234));
  const r = E.applyAction(old, 'p1', { type: 'tidyBills' });
  eq(r.ok, false);                                                    // already as few as can be
  const r2 = E.applyAction(old, 'p2', { type: 'tidyBills' });
  eq(r2.ok, true); deq(P(r2.state, 'p1').bills, E.billsFor(1234));
});
test('Paper money: pickBills hands over the fewest needed, never a spare bill', () => {
  deq(E.pickBills([5, 5, 5, 6, 2, 2, 2], 4), [4, 0, 0, 0, 0, 0, 0]);
  deq(E.pickBills([0, 0, 0, 0, 0, 0, 3], 4), [0, 0, 0, 0, 0, 0, 1]);
  deq(E.pickBills([3, 0, 0, 0, 0, 1, 0], 4), [0, 0, 0, 0, 0, 1, 0]);
  deq(E.pickBills([0, 0, 0, 3, 0, 0, 0], 50), [0, 0, 0, 3, 0, 0, 0]);
  deq(E.pickBills([0, 0, 0, 0, 0, 0, 1], 600), null);
  for (let k = 0; k < 400; k++) {
    const have = E.DENOMS.map((d, i) => (k * 7 + i * 13) % (i === 6 ? 3 : 6));
    const total = E.billsTotal(have);
    if (!total) continue;
    const amt = 1 + (k * 37) % total;
    const g = E.pickBills(have, amt);
    assert(g, 'pick for ' + amt);
    eq(E.handProblem(have, g, amt), null);
  }
});
test('Paper money: break a bill or tidy the wallet at any time; never changes cash', () => {
  let s = game(2);
  fail(s, 'p1', { type: 'breakBill', denom: 1 }, /\$1 bill can't be broken/);
  fail(s, 'p1', { type: 'breakBill', denom: 7 }, /Choose a bill to break/);
  let t = act1(s, 'p2', { type: 'breakBill', denom: 500 });          // off turn is fine
  deq(P(t, 'p2').bills, [5, 5, 5, 6, 2, 7, 1]); eq(cash(t, 'p2'), 1500);
  deq(evs(t, 'bills'), [{ type: 'bills', pid: 'p2', broke: 500 }]);
  t = act1(t, 'p2', { type: 'breakBill', denom: 50 });
  deq(P(t, 'p2').bills, [5, 5, 6, 8, 1, 7, 1]);
  t = act1(t, 'p2', { type: 'tidyBills' });
  deq(P(t, 'p2').bills, E.billsFor(1500)); eq(cash(t, 'p2'), 1500);
  fail(t, 'p2', { type: 'tidyBills' }, /already as few/);
  eq(t.turn, 0); eq(t.phase, 'preRoll');
  const z = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: 1, startCash: 1 });
  fail(z, 'p1', { type: 'breakBill', denom: 5 }, /don't have a \$5 bill/);
  fail(bankruptSeat(game(3), 'p3'), 'p3', { type: 'tidyBills' }, /bankrupt/);
});
test('Dice skill: a hard throw leans high, a soft throw leans low, topspin brings doubles; a plain roll is unchanged', () => {
  const N = 3000;
  let hi = 0, lo = 0, plain = 0, top = 0, back = 0;
  for (let k = 1; k <= N; k++) {
    const base = E.createGame({ players: [{ name: 'A' }, { name: 'B' }], seed: k * 7919 });
    const sum = a => { const r = E.applyAction(base, 'p1', a); return r.state.dice; };
    const p = sum({ type: 'roll' }), h = sum({ type: 'roll', power: 1 }), l = sum({ type: 'roll', power: 0 });
    deq(sum({ type: 'roll', power: 0.5, spin: 0 }), p);                 // neutral skill == fair roll, same RNG use
    plain += p[0] + p[1]; hi += h[0] + h[1]; lo += l[0] + l[1];
    const tp = sum({ type: 'roll', spin: 1 }), bk = sum({ type: 'roll', spin: -1 });
    if (tp[0] === tp[1]) top++;
    if (bk[0] === bk[1]) back++;
  }
  plain /= N; hi /= N; lo /= N;
  assert(Math.abs(plain - 7) < 0.2, 'fair average ' + plain);
  assert(hi > plain + 0.4 && hi < plain + 1.6, 'hard throw leans high but stays a gamble: ' + hi);
  assert(lo < plain - 0.4 && lo > plain - 1.6, 'soft throw leans low: ' + lo);
  assert(top / N > 0.2 && top / N < 0.3, 'topspin doubles ' + top / N);
  assert(back / N < 0.16, 'backspin doubles ' + back / N);
  const r = E.applyAction(game(2), 'p1', { type: 'roll', power: 'lots', spin: Infinity });
  eq(r.ok, true); eq(evs(r.state, 'dice')[0].power, undefined);       // junk skill is ignored
  const q = E.applyAction(game(2), 'p1', { type: 'roll', power: 9, spin: -3 });
  eq(evs(q.state, 'dice')[0].power, 1); eq(evs(q.state, 'dice')[0].spin, -1);
});

test('Determinism: same seed + same actions -> identical states; inputs never change', () => {
  const a = walk(99, 600), b = walk(99, 600);
  eq(a.trail.length, b.trail.length);
  deq(a.trail, b.trail);
  const c = walk(100, 600);
  assert.notDeepStrictEqual(c.trail.slice(0, 50), a.trail.slice(0, 50));
  const mid = JSON.parse(a.trail[120]);
  const pid = E.whoMustAct(mid), action = simplePolicy(mid, pid);
  deq(E.applyAction(mid, pid, action), E.applyAction(mid, pid, action));
});
test('JSON: a state survives JSON round trips and plays on identically', () => {
  const { trail } = walk(7, 400);
  const s = JSON.parse(trail[200]), t = JSON.parse(JSON.stringify(s));
  deq(t, s);
  const pid = E.whoMustAct(s), a = simplePolicy(s, pid);
  deq(E.applyAction(t, pid, a), E.applyAction(s, pid, a));
  fuzz.jsonSafe(E.applyAction(s, pid, a).state);
});
test('Remote views (no rng/decks): read-only helpers answer exactly as on the full state', () => {
  const { trail } = walk(31, 500);
  trail.forEach((j, k) => { if (k % 5 === 0) fuzz.viewCheck(JSON.parse(j)); });
  const v = fuzz.remoteView(walk(31, 500).s);
  eq(v.rng, undefined); eq(v.decks, undefined);
  v.players.forEach(p => assert(Array.isArray(E.legal(v, p.id))));
  const bare = clone(v); delete bare.options; delete bare.pot; delete bare.round; delete bare.events; delete bare.log;
  bare.players.forEach(p => { E.legal(bare, p.id); E.netWorth(bare, p.id); });
  E.whoMustAct(bare); D.OWNABLE.forEach(i => E.rentFor(bare, i));
});
test('Remote views: applying an action to a view rebuilds rng and decks consistently', () => {
  const s = giveCard(jail(game(2), 'p1'), 'p1', 'chance');
  const v = clone(s); delete v.rng; delete v.decks;
  const r = E.applyAction(v, 'p1', { type: 'useJailCard' });
  assert(r.ok, r.error);
  eq(r.state.decks.chance.order.filter(id => id === 'w9').length, 1);
  eq(r.state.decks.chance.order.length, 16); eq(r.state.decks.chest.order.length, 16);
  assert(Number.isInteger(r.state.rng));
  fuzz.invariants(r.state);
  const held = giveCard(game(2), 'p2', 'chest'), hv = clone(held);
  delete hv.rng; delete hv.decks;
  const rr = E.applyAction(hv, 'p1', roll);
  assert(rr.ok, rr.error);
  assert(!rr.state.decks.chest.order.includes('n5'));
  fuzz.invariants(rr.state);
});
test('Damaged saves (junk decks, cards, missing lots) are repaired by the next action instead of jamming', () => {
  const s = clone(game(2));
  s.decks.chance = { order: ['w1', 'w1', 'zzz'], i: 'x' };   // duplicates + unknown card
  s.decks.chest = 'garbage';
  P(s, 'p2').jailCards = ['bogus'];
  delete s.props[39];
  delete P(s, 'p1').cash;
  const r = E.applyAction(s, 'p1', roll);
  assert(r.ok, r.error);
  fuzz.invariants(r.state);
  deq(P(r.state, 'p2').jailCards, []);
  deq(r.state.props[39], { owner: null, houses: 0, mortgaged: false });
  eq(typeof P(r.state, 'p1').cash, 'number');
  const good = game(2), g2 = E.applyAction(good, 'p1', roll).state;
  deq(g2.decks, good.decks);                                   // valid decks are left exactly as they are
  const d = clone(stack(game(2), 'chance', 'w8'));
  d.decks.chance.i = 99;                                       // index past the end -> treated as exhausted
  const rd = E.applyAction(dice(d, 3, 4), 'p1', roll);
  assert(rd.ok, rd.error); fuzz.invariants(rd.state);
  logged(rd.state, 'The Chance deck was reshuffled.');
});
test('Node: engine.js loads standalone via require() (server functions) and plays', () => {
  const file = path.join(__dirname, '..', 'js', 'engine.js');
  const out = execFileSync(process.execPath, ['-e',
    'const E = require(' + JSON.stringify(file) + ');' +
    'let s = E.createGame({ players: [{ name: "A" }, { name: "B" }], seed: 5 });' +
    'const r = E.applyAction(s, "p1", { type: "roll" });' +
    'process.stdout.write(JSON.stringify([typeof E.legal, r.ok, E.legal(r.state, E.whoMustAct(r.state)).length > 0]));'
  ], { encoding: 'utf8' });
  deq(JSON.parse(out), ['function', true, true]);
  eq(require('../js/engine.js'), globalThis.CHI.Engine);
});

// ================================================================ runner
function crossCheck() {
  // every state the unit tests produced: legal() == what applyAction accepts (all players, all types),
  // and a remote view answers every read-only helper identically
  let n = 0;
  SEEN.forEach(s => {
    s.players.forEach(p => fuzz.fullLegalCheck(s, p.id));
    fuzz.viewCheck(s);
    n++;
  });
  return n;
}
function codecCheck() {
  // Soft check against the real net codec (teammate's file): read-only helpers on decodeState(encodeState(s))
  let Net = null;
  try { require('../js/net.js'); Net = globalThis.CHI.Net; } catch (e) { return 'net.js not loadable in Node — skipped'; }
  try { return codecCompare(Net); } catch (e) { return 'WARNING codec check threw: ' + (e && e.message); }
}
function codecCompare(Net) {
  if (!Net || typeof Net.encodeState !== 'function' || typeof Net.decodeState !== 'function') return 'CHI.Net codec not present — skipped';
  let ok = 0, mismatch = [];
  SEEN.forEach(s => {
    let v;
    try { v = Net.decodeState(JSON.parse(JSON.stringify(Net.encodeState(s)))); } catch (e) { mismatch.push('codec threw: ' + e.message); return; }
    if (!v) { mismatch.push('decodeState returned null at seq ' + s.seq); return; }
    const same = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) mismatch.push(what + ' differs at seq ' + s.seq); };
    same(E.whoMustAct(v), E.whoMustAct(s), 'whoMustAct');
    s.players.forEach(p => same(E.legal(v, p.id), E.legal(s, p.id), 'legal(' + p.id + ')'));
    D.OWNABLE.forEach(i => same(E.rentFor(v, i), E.rentFor(s, i), 'rentFor(' + i + ')'));
    ok++;
  });
  if (mismatch.length) return 'WARNING codec views differ (' + mismatch.length + '): ' + mismatch.slice(0, 5).join('; ');
  return ok + ' states identical after encode/decode';
}
async function main() {
  const args = process.argv.slice(2);
  const quick = args.includes('--quick'), unitOnly = args.includes('--unit');
  const t0 = Date.now();
  let passed = 0, failed = 0;
  for (const t of TESTS) {
    try { t.fn(); passed++; } catch (e) {
      failed++;
      console.error('FAIL  ' + t.name + '\n      ' + String(e && e.stack || e).split('\n').slice(0, 7).join('\n      '));
    }
  }
  let checked = 0;
  if (!failed) {
    try { checked = crossCheck(); } catch (e) { failed++; console.error('FAIL  cross-check of unit-test states\n      ' + String(e.stack || e).split('\n').slice(0, 7).join('\n      ')); }
  }
  console.log('unit tests: ' + passed + ' passed, ' + failed + ' failed (' + TESTS.length + ' tests, ' + SEEN.length +
    ' states; legal()/applyAction agreement and remote views checked on ' + checked + ') in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  if (failed) process.exit(1);
  console.log('codec: ' + codecCheck());
  if (unitOnly) return;
  const plans = quick
    ? [{ mode: 'classic', games: 150, seed: 101 }, { mode: 'house', games: 150, seed: 202 }]
    : [{ mode: 'classic', games: 1200, seed: 101 }, { mode: 'house', games: 1000, seed: 202 }];
  let games = 0, actions = 0;
  for (const p of plans) {
    const st = await fuzz.runFuzzParallel(p);
    games += st.games; actions += st.actions;
    console.log('fuzz ' + p.mode + ': ' + st.games + ' games, ' + st.actions + ' actions, ' + st.turns + ' turns, ended by ' +
      JSON.stringify(st.endedBy) + ', players ' + JSON.stringify(st.byPlayers) + ', ' + (st.ms / 1000).toFixed(1) + 's');
  }
  console.log('fuzz total: ' + games + ' games / ' + actions + ' actions — invariants, legal() agreement, purity, money (incl. pot), ' +
    'JSON round trip and remote views held after every action. ALL ENGINE TESTS PASSED.');
}
// explicit exit: the optional codec check loads js/net.js, which must not be able to keep the process alive
main().then(() => process.exit(0), e => { console.error(e && e.stack || e); process.exit(1); });
