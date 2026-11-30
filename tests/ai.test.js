/* Windy City Tycoon — AI tests.
 *   node tests/ai.test.js            (500 bot games + 120 house-rule games + 200 AI-vs-random games)
 *   node tests/ai.test.js 100        (quicker: N bot games, scaled others)
 * Exit code 1 on any failure.
 */
'use strict';
require('../js/data.js');
require('../js/engine.js');
require('../js/ai.js');

var CHI = globalThis.CHI, E = CHI.Engine, AI = CHI.AI, D = CHI.DATA;
var N_BOT = +(process.argv[2] || 500);
var N_RULES = Math.max(20, Math.round(N_BOT * 0.24));
var N_VS = Math.max(40, Math.round(N_BOT * 0.4));
var CAP = 4000;

var failures = [];
function fail(msg) { failures.push(msg); if (failures.length <= 25) console.log('  FAIL: ' + msg); }
function check(cond, msg) { if (!cond) fail(msg); }

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    var t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function ok(r) { return r === true || !!(r && r.ok); }
function clone(x) { return JSON.parse(JSON.stringify(x)); }
function remoteView(st) {            // what a guest sees after Net.decodeState: no rng/decks, short log
  var s = clone(st);
  delete s.rng; delete s.decks;
  s.log = (s.log || []).slice(-8);
  return s;
}
function now() { return Number(process.hrtime.bigint()) / 1e6; }

// ------------------------------------------------------------------ policies
function aiPolicy(st, pid) { return AI.decide(st, pid); }

function randomPolicy(rand) {
  function pick(a) { return a[Math.floor(rand() * a.length)]; }
  return function (st, pid) {
    var me = E.player(st, pid), legal = E.legal(st, pid), props = E.propsOf(st, pid), opts;
    if (st.trade && st.trade.to === pid) return { type: 'respondTrade', accept: rand() < 0.35 };
    if (st.phase === 'auction') {
      var a = st.auction, p = D.SPACES[a.idx].price;
      var top = Math.min(me.cash, Math.round(p * (0.5 + rand())));
      if (top > a.high && rand() < 0.55) return { type: 'bid', amount: a.high + 1 + Math.floor(rand() * Math.max(1, Math.min(40, top - a.high))) };
      return { type: 'pass' };
    }
    if (st.phase === 'debt') {
      if (me.cash >= st.debt.amount) return { type: 'payDebt' };
      opts = [];
      props.forEach(function (i) {
        if (ok(E.canSell(st, pid, i))) opts.push({ type: 'sell', idx: i });
        if (ok(E.canMortgage(st, pid, i))) opts.push({ type: 'mortgage', idx: i });
      });
      return opts.length ? pick(opts) : { type: 'bankrupt' };
    }
    var r = rand();
    if (r < 0.12 && legal.indexOf('build') >= 0) {
      opts = props.filter(function (i) { return ok(E.canBuild(st, pid, i)); });
      if (opts.length) return { type: 'build', idx: pick(opts) };
    } else if (r < 0.16 && legal.indexOf('mortgage') >= 0) {
      opts = props.filter(function (i) { return ok(E.canMortgage(st, pid, i)); });
      if (opts.length) return { type: 'mortgage', idx: pick(opts) };
    } else if (r < 0.20 && legal.indexOf('unmortgage') >= 0) {
      opts = props.filter(function (i) { return ok(E.canUnmortgage(st, pid, i)); });
      if (opts.length) return { type: 'unmortgage', idx: pick(opts) };
    } else if (r < 0.22 && legal.indexOf('sell') >= 0) {
      opts = props.filter(function (i) { return ok(E.canSell(st, pid, i)); });
      if (opts.length) return { type: 'sell', idx: pick(opts) };
    }
    if (st.phase === 'buy') return (rand() < 0.65 && legal.indexOf('buy') >= 0) ? { type: 'buy' } : { type: 'auction' };
    if (st.phase === 'preRoll') {
      if (me.inJail) {
        opts = ['roll'];
        if (legal.indexOf('payJail') >= 0) opts.push('payJail');
        if (legal.indexOf('useJailCard') >= 0) opts.push('useJailCard');
        if (legal.indexOf('roll') < 0) opts.shift();
        return { type: pick(opts) };
      }
      return { type: 'roll' };
    }
    if (st.phase === 'postRoll') return st.canRollAgain ? { type: 'roll' } : { type: 'endTurn' };
    return null;
  };
}

// ------------------------------------------------------------------ game runner
var timing = [], bankruptCalls = 0;
function runGame(o) {
  // o: { seats: [{ai: bool}], seed, rules, stripProb, rand }
  var rand = o.rand, players = o.seats.map(function (s, i) {
    return { name: (s.ai ? 'Bot ' : 'Rnd ') + (i + 1), color: D.COLORS[i], token: D.TOKENS[i].id, isBot: !!s.ai };
  });
  var st = E.createGame({ players: players, seed: o.seed, rules: o.rules });
  var policies = o.seats.map(function (s) { return s.ai ? aiPolicy : randomPolicy(rand); });
  var res = { actions: 0, turns: 0, natural: false, limit: false, capped: false, failed: false, winner: null,
              proposals: 0, tradesAccepted: 0, bids: 0, rounds: 0 };
  var sinceRoll = 0, endTurns = {}, lastProp = {}, sigs = {};
  st.players.forEach(function (p) { endTurns[p.id] = 0; lastProp[p.id] = -100; });

  while (st.phase !== 'gameOver' && res.actions < CAP) {
    var pid = E.whoMustAct(st);
    if (!pid) { fail('seed ' + o.seed + ': whoMustAct null while not gameOver (phase ' + st.phase + ')'); res.failed = true; break; }
    var seat = +pid.slice(1) - 1, isAI = o.seats[seat].ai, view = st;
    if (isAI && o.stripProb && rand() < o.stripProb) view = remoteView(st);
    var t0 = now(), a = policies[seat](view, pid), dt = now() - t0;
    if (isAI) {
      timing.push(dt);
      // some other bot must not act now
      if (res.actions % 97 === 0) {
        for (var q = 0; q < st.players.length; q++) {
          var other = st.players[q].id;
          if (other !== pid && o.seats[q].ai && AI.decide(st, other) !== null) { fail('seed ' + o.seed + ': decide acted out of turn for ' + other); res.failed = true; }
        }
      }
    }
    if (!a) { fail('seed ' + o.seed + ': ' + (isAI ? 'AI' : 'random') + ' returned null for ' + pid + ' in phase ' + st.phase); res.failed = true; break; }
    if (isAI && a.type === 'bankrupt') {
      bankruptCalls++;
      if (E.liquidValue(st, pid) >= st.debt.amount) { fail('seed ' + o.seed + ': AI went bankrupt although liquidValue ' + E.liquidValue(st, pid) + ' >= ' + st.debt.amount); res.failed = true; }
    }
    var r = E.applyAction(st, pid, a);
    if (!r || !r.ok) {
      fail('seed ' + o.seed + ': illegal ' + (isAI ? 'AI' : 'random') + ' action ' + JSON.stringify(a) + ' by ' + pid + ' in ' + st.phase + ': ' + (r && r.error));
      res.failed = true; break;
    }
    if (isAI && a.type === 'proposeTrade') {
      res.proposals++;
      var sig = pid + '>' + a.to + ':' + (a.give.props || []).slice().sort().join(',') + '/' + (a.get.props || []).slice().sort().join(',');
      if (sigs[sig]) { fail('seed ' + o.seed + ': repeated proposal ' + sig); res.failed = true; }
      sigs[sig] = 1;
      if (endTurns[pid] - lastProp[pid] < 8) { fail('seed ' + o.seed + ': ' + pid + ' proposed twice within 8 own turns'); res.failed = true; }
      lastProp[pid] = endTurns[pid];
    }
    if (a.type === 'respondTrade' && a.accept) res.tradesAccepted++;
    if (a.type === 'bid') res.bids++;
    if (a.type === 'endTurn') { res.turns++; endTurns[pid]++; }
    if (a.type === 'roll') sinceRoll = 0; else sinceRoll++;
    if (sinceRoll > 400) { fail('seed ' + o.seed + ': ' + sinceRoll + ' actions without a dice roll (loop?) last ' + JSON.stringify(a)); res.failed = true; break; }
    st = r.state;
    res.actions++;
    // app.js behaviour for time limits: after a successful endTurn, end the game when time is up
    if (a.type === 'endTurn' && st.phase !== 'gameOver' && st.options && st.options.endsAt && Date.now() >= st.options.endsAt) {
      var rt = E.applyAction(st, E.currentPlayer(st).id, { type: 'endGame', reason: 'time' });
      if (!rt.ok) { fail('endGame(time) failed: ' + rt.error); res.failed = true; break; }
      st = rt.state; res.limit = true;
    }
  }
  if (st.phase !== 'gameOver' && !res.failed) {
    res.capped = true;
    var re = E.applyAction(st, E.currentPlayer(st).id, { type: 'endGame', reason: 'manual' });
    if (!re.ok) { fail('endGame failed: ' + re.error); res.failed = true; } else st = re.state;
  }
  if (st.phase === 'gameOver') {
    var alive = st.players.filter(function (p) { return !p.bankrupt; }).length;
    if (!res.capped && !res.limit) { if (alive === 1) res.natural = true; else res.limit = true; }
    res.winner = st.winner;
  }
  res.rounds = st.round || 0;
  res.final = st;
  return res;
}

function summarize(label, list) {
  var n = list.length, nat = 0, lim = 0, cap = 0, fl = 0, acts = 0, turns = 0, props = 0, acc = 0;
  list.forEach(function (r) { if (r.natural) nat++; if (r.limit) lim++; if (r.capped) cap++; if (r.failed) fl++; acts += r.actions; turns += r.turns; props += r.proposals; acc += r.tradesAccepted; });
  console.log(label + ': ' + n + ' games | natural bankruptcy finish ' + (100 * nat / n).toFixed(1) + '% | limit ' + lim +
              ' | capped ' + cap + ' | failed ' + fl + ' | avg actions ' + (acts / n).toFixed(0) + ' | avg turns ' + (turns / n).toFixed(0) +
              ' | AI proposals ' + props + ' (accepted trades ' + acc + ')');
}

// ------------------------------------------------------------------ unit checks
function unitTests() {
  var st = E.createGame({ players: [
    { name: 'A', color: '#111', token: 'hotdog', isBot: true },
    { name: 'B', color: '#222', token: 'pizza', isBot: true },
    { name: 'C', color: '#333', token: 'train', isBot: true }], seed: 7 });
  function own(s, idx, pid) { s.props[idx].owner = pid; }
  var s1 = clone(st);
  own(s1, 16, 'p1'); own(s1, 18, 'p1'); own(s1, 19, 'p2'); own(s1, 6, 'p1'); own(s1, 8, 'p2'); own(s1, 9, 'p2');
  // p2 offers its orange (completes p1's set) for cash
  check(AI.reviewTrade(s1, { id: 1, from: 'p2', to: 'p1', give: { cash: 0, props: [19], jailCards: 0 }, get: { cash: 300, props: [], jailCards: 0 } }, 'p1') === true,
        'unit: should buy set-completing orange for $300');
  // p1 (as receiver) asked to give its lone light blue (completes p2's set) for cash -> never
  check(AI.reviewTrade(s1, { id: 2, from: 'p2', to: 'p1', give: { cash: 500, props: [], jailCards: 0 }, get: { cash: 0, props: [6], jailCards: 0 } }, 'p1') === false,
        'unit: must not sell a set-completing lot for cash');
  // swap: p1 completes orange, p2 completes light blue -> good for p1
  check(AI.reviewTrade(s1, { id: 3, from: 'p2', to: 'p1', give: { cash: 0, props: [19], jailCards: 0 }, get: { cash: 0, props: [6], jailCards: 0 } }, 'p1') === true,
        'unit: orange-for-light-blue swap should be accepted by the orange side');
  // the same swap judged by p2 (gets light blue, gives orange) -> reject
  check(AI.reviewTrade(s1, { id: 4, from: 'p1', to: 'p2', give: { cash: 0, props: [6], jailCards: 0 }, get: { cash: 0, props: [19], jailCards: 0 } }, 'p2') === false,
        'unit: light-blue side must reject giving up orange set');
  // lowball for Magnificent Mile
  var s2 = clone(st); own(s2, 39, 'p1');
  check(AI.reviewTrade(s2, { id: 5, from: 'p2', to: 'p1', give: { cash: 10, props: [], jailCards: 0 }, get: { cash: 0, props: [39], jailCards: 0 } }, 'p1') === false,
        'unit: reject lowball');
  // generous cash for a dead lot
  var s3 = clone(st); own(s3, 1, 'p1'); own(s3, 3, 'p3');
  check(AI.reviewTrade(s3, { id: 6, from: 'p2', to: 'p1', give: { cash: 200, props: [], jailCards: 0 }, get: { cash: 0, props: [1], jailCards: 0 } }, 'p1') === true,
        'unit: accept $200 for an isolated $60 lot');
  // offer not addressed to pid / unsound offers
  check(AI.reviewTrade(s1, { id: 7, from: 'p2', to: 'p3', give: { cash: 0, props: [19] }, get: { cash: 0, props: [] } }, 'p1') === false, 'unit: offer to someone else');
  check(AI.reviewTrade(s1, { id: 8, from: 'p2', to: 'p1', give: { cash: 99999, props: [] }, get: { cash: 0, props: [16] } }, 'p1') === false, 'unit: unaffordable offer');
  // decide: null when not your turn, legal action when it is
  check(AI.decide(st, 'p2') === null, 'unit: decide returns null out of turn');
  var a = AI.decide(st, 'p1');
  check(a && E.applyAction(st, 'p1', a).ok, 'unit: opening action legal');
  var rv = remoteView(st), a2 = AI.decide(rv, 'p1');
  check(a2 && E.applyAction(st, 'p1', a2).ok, 'unit: remote-view decision legal');
  // reserve grows with danger
  var s4 = clone(st); own(s4, 37, 'p2'); own(s4, 39, 'p2'); s4.props[37].houses = 5; s4.props[39].houses = 5;
  check(AI._internals.reserve(s4, 'p1') > AI._internals.reserve(st, 'p1'), 'unit: reserve scales with board danger');
  // valuation: a set-completing lot is worth more than an ordinary one
  var s5 = clone(st); own(s5, 16, 'p1'); own(s5, 18, 'p1');
  check(AI._internals.acquireInfo(s5, 'p1', 19).value > AI._internals.acquireInfo(st, 'p1', 19).value * 1.4, 'unit: set completion premium');
  // near a round limit: no premium beyond price
  var s6 = clone(s5); s6.options = Object.assign({}, s6.options, { roundLimit: 20 }); s6.round = 19;
  check(AI._internals.acquireInfo(s6, 'p1', 19).value <= D.SPACES[19].price, 'unit: endgame caps valuation at price');
  // mortgaged lot received in a trade: the 10% fee must be affordable
  var s7 = clone(st); own(s7, 8, 'p1'); own(s7, 6, 'p1'); own(s7, 9, 'p2'); s7.props[9].mortgaged = true; s7.players[0].cash = 5;
  var gift = { id: 9, from: 'p2', to: 'p1', give: { cash: 0, props: [9], jailCards: 0 }, get: { cash: 0, props: [], jailCards: 0 } };
  check(AI.reviewTrade(s7, gift, 'p1') === false, 'unit: cannot afford the fee on a mortgaged lot');
  s7.players[0].cash = 400;
  check(AI.reviewTrade(s7, gift, 'p1') === true, 'unit: free mortgaged set-completer accepted when the fee is affordable');

  // ---- house rules: near a round limit the bot stops long-term spending
  var two = [{ name: 'A', isBot: true }, { name: 'B', isBot: true }];
  var base = E.createGame({ players: two, seed: 11, rules: { roundLimit: 20 } });
  function near(s) { var x = clone(s); x.round = 19; return x; }
  function act(s) { var a = AI.decide(s, 'p1'); check(a && E.applyAction(s, 'p1', a).ok, 'unit: house-rule decision legal ' + JSON.stringify(a)); return a || {}; }
  var j1 = clone(base); j1.players[0].inJail = true; j1.players[0].pos = 10;
  check(act(j1).type === 'payJail', 'unit: leaves jail early while property is for sale');
  check(act(near(j1)).type === 'roll', 'unit: stays in jail (no $50 fine) near the round limit');
  var u1 = clone(base); own(u1, 5, 'p1'); u1.props[5].mortgaged = true; u1.players[0].cash = 5000;
  check(act(u1).type === 'unmortgage', 'unit: unmortgages when rich');
  check(act(near(u1)).type === 'roll', 'unit: no unmortgaging near the round limit');
  var m1 = clone(base); [16, 18, 19, 5, 15].forEach(function (i) { own(m1, i, 'p1'); }); m1.players[0].cash = 60;
  check(act(m1).type === 'mortgage', 'unit: mortgages a spare line to start building on a fresh set');
  check(act(near(m1)).type === 'roll', 'unit: no mortgaging to invest near the round limit');
  var b1 = clone(base); b1.phase = 'auction'; b1.auction = { idx: 28, high: 125, highBidder: 'p2', bidders: ['p1', 'p2'], cur: 0 };
  var bid = act(near(b1));
  check(bid.type === 'bid' && bid.amount <= D.SPACES[28].price - 1, 'unit: endgame bid stays below list price (' + JSON.stringify(bid) + ')');
  check(act(b1).type === 'pass', 'unit: normally a lone utility is worth ~0.8x price to this bot (passes at $125)');
  console.log('unit checks done (' + failures.length + ' failures so far)');
}

// ------------------------------------------------------------------ main
var T0 = Date.now();
unitTests();

var master = mulberry32(20261129), bot = [], ruled = [], vs = [];
for (var g = 0; g < N_BOT; g++) {
  var n = 2 + (g % 5), seats = [];
  for (var k = 0; k < n; k++) seats.push({ ai: true });
  bot.push(runGame({ seats: seats, seed: (master() * 4294967296) >>> 0, rand: mulberry32(g + 1), stripProb: g % 4 === 0 ? 0.3 : 0 }));
}
summarize('Bot-only (2-6 bots, classic)', bot);
[2, 3, 4, 5, 6].forEach(function (n) { summarize('   ' + n + ' bots', bot.filter(function (r) { return r.final.players.length === n; })); });

for (g = 0; g < N_RULES; g++) {
  var n2 = 2 + (g % 5), seats2 = [], kind = g % 4, rules;
  for (k = 0; k < n2; k++) seats2.push({ ai: true });
  if (kind === 0) rules = { freeParking: true, roundLimit: 0, timeLimitMin: 0, endsAt: null };
  else if (kind === 1) rules = { freeParking: g % 2 === 0, roundLimit: [20, 30, 50][g % 3], timeLimitMin: 0, endsAt: null };
  else if (kind === 2) rules = { freeParking: true, roundLimit: 20, timeLimitMin: 0, endsAt: null };
  else rules = { freeParking: false, roundLimit: 0, timeLimitMin: 1, endsAt: Date.now() + 40 + (g % 7) * 25 };   // tiny clock: time limit path
  ruled.push(runGame({ seats: seats2, seed: (master() * 4294967296) >>> 0, rand: mulberry32(9000 + g), rules: rules, stripProb: 0.2 }));
  var fin = ruled[ruled.length - 1].final;
  if (rules.roundLimit && fin.round > rules.roundLimit + 1) fail('round limit overrun: round ' + fin.round + ' > ' + rules.roundLimit);
}
summarize('House-rule games (free parking / round limit / time limit)', ruled);

var configs = [[1, 1], [1, 2], [2, 2], [1, 3]];     // [AI seats, random seats]
var vsWins = 0, vsSeatShare = 0;
for (g = 0; g < N_VS; g++) {
  var cf = configs[g % configs.length], seats3 = [], i;
  for (i = 0; i < cf[0]; i++) seats3.push({ ai: true });
  for (i = 0; i < cf[1]; i++) seats3.push({ ai: false });
  var rr = mulberry32(5000 + g);
  for (i = seats3.length - 1; i > 0; i--) { var j = Math.floor(rr() * (i + 1)), t = seats3[i]; seats3[i] = seats3[j]; seats3[j] = t; }
  var res = runGame({ seats: seats3, seed: (master() * 4294967296) >>> 0, rand: rr, rules: g % 5 === 4 ? { freeParking: true, roundLimit: 30 } : undefined });
  vs.push(res);
  if (res.winner) {
    var ws = +res.winner.slice(1) - 1;
    if (seats3[ws].ai) vsWins++;
  }
  vsSeatShare += cf[0] / (cf[0] + cf[1]);
}
summarize('AI vs random-legal', vs);
var winRate = vsWins / N_VS, fair = vsSeatShare / N_VS;
console.log('   AI seats won ' + vsWins + '/' + N_VS + ' = ' + (100 * winRate).toFixed(1) + '% (equal-skill expectation ' + (100 * fair).toFixed(1) + '%)');
check(winRate >= 0.8, 'AI should win the large majority against random play (got ' + (100 * winRate).toFixed(1) + '%)');

timing.sort(function (a, b) { return a - b; });
var avg = timing.reduce(function (s, x) { return s + x; }, 0) / timing.length;
console.log('decide(): ' + timing.length + ' calls, avg ' + avg.toFixed(3) + ' ms, median ' + timing[Math.floor(timing.length / 2)].toFixed(3) +
            ' ms, p99 ' + timing[Math.floor(timing.length * 0.99)].toFixed(3) + ' ms, max ' + timing[timing.length - 1].toFixed(2) + ' ms');
check(timing[Math.floor(timing.length / 2)] < 5, 'decide typical time < 5 ms');
console.log('AI bankruptcies: ' + bankruptCalls + ' (each verified: liquidValue < debt)');

console.log('total ' + ((Date.now() - T0) / 1000).toFixed(1) + ' s');
if (failures.length) { console.log('AI TESTS FAILED: ' + failures.length + ' failure(s)'); process.exit(1); }
console.log('AI TESTS PASSED');
