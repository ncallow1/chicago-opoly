/* Windy City Tycoon — AI tests.
 *   node tests/ai.test.js        unit checks + 500 classic bot games + 120 house-rule bot games + 200 AI-vs-random games
 *   node tests/ai.test.js 100    quicker: N classic bot games (the other batches scale with N)
 * In about a third of the bot games one seat is an idle online human whose moves come from
 * CHI.AI.decideIdle (every move, or half of them with the rest from decide()).
 * Every decision of every policy must apply ok. Exit code 1 on any failure.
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
function remoteView(st) {            // what a guest / server sees after Net.decodeState: no rng/decks, short log
  var s = clone(st);
  delete s.rng; delete s.decks;
  s.log = (s.log || []).slice(-8);
  return s;
}
function now() { return Number(process.hrtime.bigint()) / 1e6; }
function completesFor(st, pid, idx) {
  var m = D.GROUPS[D.SPACES[idx].group].members;
  return m.length > 1 && m.every(function (i) { return i === idx || st.props[i].owner === pid; });
}

// ------------------------------------------------------------------ policies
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

// The promises decideIdle makes (contract LATE ADDITIONS).
var idleStats = { calls: 0, bids: 0, buys: 0, declined: 0, rejected: 0, debtMoves: 0 };
function checkIdle(st, pid, a, tag) {
  idleStats.calls++;
  var me = E.player(st, pid);
  if (a.type === 'proposeTrade') fail(tag + 'decideIdle proposed a trade');
  if (a.type === 'respondTrade') { if (a.accept) fail(tag + 'decideIdle accepted a trade'); else idleStats.rejected++; }
  if (a.type === 'build' || a.type === 'unmortgage') fail(tag + 'decideIdle chose optional ' + a.type);
  if ((a.type === 'mortgage' || a.type === 'sell') && st.phase !== 'debt') fail(tag + 'decideIdle chose ' + a.type + ' outside a debt');
  if (st.phase === 'debt') idleStats.debtMoves++;
  if (a.type === 'bid') {
    idleStats.bids++;
    var idx = st.auction.idx;
    if (!completesFor(st, pid, idx)) fail(tag + 'decideIdle bid on ' + D.SPACES[idx].name + ' which does not complete a set');
    if (a.amount > D.SPACES[idx].price) fail(tag + 'decideIdle bid ' + a.amount + ' above the price of ' + D.SPACES[idx].name);
  }
  if (a.type === 'buy') {
    idleStats.buys++;
    var left = me.cash - D.SPACES[st.pending.idx].price, R = AI._internals.reserve(st, pid);
    if (left < R) fail(tag + 'decideIdle bought leaving $' + left + ' < reserve $' + R);
  }
  if (a.type === 'auction') idleStats.declined++;
}

// ------------------------------------------------------------------ game runner
var timing = [], idleTiming = [], bankruptCalls = 0;
function runGame(o) {
  // o: { seats: [{kind: 'ai'|'rnd'|'idle', share?}], seed, rules, stripProb, rand }
  var rand = o.rand, label = { ai: 'Bot ', rnd: 'Rnd ', idle: 'Away ' };
  var players = o.seats.map(function (s, i) {
    return { name: label[s.kind] + (i + 1), color: D.COLORS[i], token: D.TOKENS[i].id, isBot: s.kind === 'ai' };
  });
  var st = E.createGame({ players: players, seed: o.seed, rules: o.rules });
  var rnd = randomPolicy(rand), tag = 'seed ' + o.seed + ': ';
  var res = { actions: 0, turns: 0, natural: false, limit: false, capped: false, failed: false, winner: null,
              proposals: 0, tradesAccepted: 0, bids: 0, rounds: 0, idleMoves: 0 };
  var sinceRoll = 0, endTurns = {}, lastProp = {}, sigs = {};
  st.players.forEach(function (p) { endTurns[p.id] = 0; lastProp[p.id] = -100; });

  while (st.phase !== 'gameOver' && res.actions < CAP) {
    var pid = E.whoMustAct(st);
    if (!pid) { fail(tag + 'whoMustAct null while not gameOver (phase ' + st.phase + ')'); res.failed = true; break; }
    var seat = +pid.slice(1) - 1, kind = o.seats[seat].kind, view = st, a, t0, dt, usedIdle = false;
    if (kind !== 'rnd' && o.stripProb && rand() < o.stripProb) view = remoteView(st);
    if (kind === 'rnd') a = rnd(st, pid);
    else if (kind === 'idle' && rand() < (o.seats[seat].share || 1)) {
      usedIdle = true;
      t0 = now(); a = AI.decideIdle(view, pid); dt = now() - t0;
      idleTiming.push(dt);
    } else {
      t0 = now(); a = AI.decide(view, pid); dt = now() - t0;
      timing.push(dt);
    }
    if (kind !== 'rnd' && res.actions % 97 === 0) {
      // nobody else may act now
      for (var q = 0; q < st.players.length; q++) {
        var other = st.players[q].id;
        if (other === pid) continue;
        if (AI.decide(st, other) !== null) { fail(tag + 'decide acted out of turn for ' + other); res.failed = true; }
        if (AI.decideIdle(st, other) !== null) { fail(tag + 'decideIdle acted out of turn for ' + other); res.failed = true; }
      }
    }
    if (!a) { fail(tag + kind + ' returned null for ' + pid + ' in phase ' + st.phase); res.failed = true; break; }
    if (kind !== 'rnd') {
      if (a.type === 'endGame') { fail(tag + 'computer chose endGame'); res.failed = true; }
      if (a.type === 'bankrupt') {
        bankruptCalls++;
        if (E.liquidValue(st, pid) >= st.debt.amount) { fail(tag + 'went bankrupt although liquidValue ' + E.liquidValue(st, pid) + ' >= ' + st.debt.amount); res.failed = true; }
      }
      if (usedIdle) { checkIdle(st, pid, a, tag); res.idleMoves++; }
    }
    var r = E.applyAction(st, pid, a);
    if (!r || !r.ok) {
      fail(tag + 'illegal ' + kind + ' action ' + JSON.stringify(a) + ' by ' + pid + ' in ' + st.phase + ': ' + (r && r.error));
      res.failed = true; break;
    }
    if (kind !== 'rnd' && a.type === 'proposeTrade') {
      res.proposals++;
      var sig = pid + '>' + a.to + ':' + (a.give.props || []).slice().sort().join(',') + '/' + (a.get.props || []).slice().sort().join(',');
      if (sigs[sig]) { fail(tag + 'repeated proposal ' + sig); res.failed = true; }
      sigs[sig] = 1;
      if (endTurns[pid] - lastProp[pid] < 8) { fail(tag + pid + ' proposed twice within 8 own turns'); res.failed = true; }
      lastProp[pid] = endTurns[pid];
    }
    if (a.type === 'respondTrade' && a.accept) res.tradesAccepted++;
    if (a.type === 'bid') res.bids++;
    if (a.type === 'endTurn') { res.turns++; endTurns[pid]++; }
    if (a.type === 'roll') sinceRoll = 0; else sinceRoll++;
    if (sinceRoll > 400) { fail(tag + sinceRoll + ' actions without a dice roll (loop?) last ' + JSON.stringify(a)); res.failed = true; break; }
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
  var n = list.length, nat = 0, lim = 0, cap = 0, fl = 0, acts = 0, turns = 0, props = 0, acc = 0, idle = 0;
  if (!n) return;
  list.forEach(function (r) {
    if (r.natural) nat++; if (r.limit) lim++; if (r.capped) cap++; if (r.failed) fl++;
    acts += r.actions; turns += r.turns; props += r.proposals; acc += r.tradesAccepted; idle += r.idleMoves;
  });
  console.log(label + ': ' + n + ' games | ended by bankruptcy ' + (100 * nat / n).toFixed(1) + '% | limit ' + lim +
              ' | capped ' + cap + ' | failed ' + fl + ' | avg actions ' + (acts / n).toFixed(0) + ' | avg turns ' + (turns / n).toFixed(0) +
              ' | proposals ' + props + ' (trades accepted ' + acc + ')' + (idle ? ' | idle moves ' + idle : ''));
}

// ------------------------------------------------------------------ unit checks
function game(n, rules, humans) {
  var ps = [];
  for (var i = 0; i < n; i++) ps.push({ name: String.fromCharCode(65 + i), color: D.COLORS[i], token: D.TOKENS[i].id, isBot: !(humans && humans.indexOf(i) >= 0) });
  return E.createGame({ players: ps, seed: 7 + n, rules: rules });
}
function own(s, idx, pid) { s.props[idx].owner = pid; }
function offer(from, to, giveProps, giveCash, getProps, getCash) {
  return { id: 'u', from: from, to: to, give: { cash: giveCash || 0, props: giveProps || [], jailCards: 0 },
           get: { cash: getCash || 0, props: getProps || [], jailCards: 0 } };
}
// smallest cash (in $10 steps) `buyer` must pay for `lots` before `seller` accepts; Infinity if never
function sellThreshold(s, seller, buyer, lots) {
  for (var c = 0; c <= 3000; c += 10) if (AI.reviewTrade(s, offer(buyer, seller, [], c, lots, 0), seller)) return c;
  return Infinity;
}

function unitTests() {
  var st = game(3);
  var s1 = clone(st);
  [[16, 'p1'], [18, 'p1'], [19, 'p2'], [6, 'p1'], [8, 'p2'], [9, 'p2']].forEach(function (x) { own(s1, x[0], x[1]); });
  check(AI.reviewTrade(s1, offer('p2', 'p1', [19], 0, [], 300), 'p1') === true, 'unit: should buy set-completing orange for $300');
  check(AI.reviewTrade(s1, offer('p2', 'p1', [], 150, [6], 0), 'p1') === false, 'unit: must not sell a set-completing lot cheaply ($150)');
  var thr = sellThreshold(s1, 'p1', 'p2', [6]);
  check(thr >= 250 && thr < Infinity, 'unit: 3 players: sells the light-blue completer only at a premium (threshold $' + thr + ')');
  var s1h = clone(s1); s1h.players[1].isBot = false;
  var thrH = sellThreshold(s1h, 'p1', 'p2', [6]);
  check(thrH >= thr, 'unit: a human pays at least as much as a bot for a set-completing lot ($' + thrH + ' vs $' + thr + ')');
  check(AI.reviewTrade(s1, offer('p2', 'p1', [19], 0, [6], 0), 'p1') === true, 'unit: orange-for-light-blue swap should be accepted by the orange side');
  check(AI.reviewTrade(s1, offer('p1', 'p2', [6], 0, [19], 0), 'p2') === false, 'unit: light-blue side must reject giving up the orange set');
  // head-to-head: a set-completing lot is never sold for cash
  var h2 = game(2), s2p = clone(h2);
  [[16, 'p1'], [18, 'p1'], [19, 'p2'], [6, 'p2'], [8, 'p2'], [9, 'p1']].forEach(function (x) { own(s2p, x[0], x[1]); });
  s2p.players[1].cash = 5000;
  check(sellThreshold(s2p, 'p1', 'p2', [9]) === Infinity, 'unit: 2 players: never sells a set-completing lot for cash');
  // lowball for Magnificent Mile
  var s2 = clone(st); own(s2, 39, 'p1');
  check(AI.reviewTrade(s2, offer('p2', 'p1', [], 10, [39], 0), 'p1') === false, 'unit: reject lowball');
  // generous cash for a dead lot
  var s3 = clone(st); own(s3, 1, 'p1'); own(s3, 3, 'p3');
  check(AI.reviewTrade(s3, offer('p2', 'p1', [], 200, [1], 0), 'p1') === true, 'unit: accept $200 for an isolated $60 lot');
  // offer not addressed to pid / unsound offers
  check(AI.reviewTrade(s1, offer('p2', 'p3', [19], 0, [], 0), 'p1') === false, 'unit: offer to someone else');
  check(AI.reviewTrade(s1, offer('p2', 'p1', [], 99999, [16], 0), 'p1') === false, 'unit: unaffordable offer');
  check(AI.reviewTrade(s1, offer('p2', 'p1', [], 0, [], 0), 'p1') === false, 'unit: empty offer');
  check(AI.reviewTrade(s1, offer('p2', 'p1', [8], 0, [3], 0), 'p1') === false, 'unit: offer of a lot p1 does not own');
  // mortgaged lot received in a trade: the 10% fee must be affordable
  var s7 = clone(st); own(s7, 8, 'p1'); own(s7, 6, 'p1'); own(s7, 9, 'p2'); s7.props[9].mortgaged = true; s7.players[0].cash = 5;
  var gift = offer('p2', 'p1', [9], 0, [], 0);
  check(AI.reviewTrade(s7, gift, 'p1') === false, 'unit: cannot afford the fee on a mortgaged lot');
  s7.players[0].cash = 400;
  check(AI.reviewTrade(s7, gift, 'p1') === true, 'unit: free mortgaged set-completer accepted when the fee is affordable');
  // ---- decide: null out of turn, legal on host and remote views
  check(AI.decide(st, 'p2') === null, 'unit: decide returns null out of turn');
  check(AI.decideIdle(st, 'p2') === null, 'unit: decideIdle returns null out of turn');
  check(AI.decide(null, 'p1') === null && AI.decide({}, 'p1') === null, 'unit: decide survives garbage');
  check(AI.decideIdle(undefined, 'p1') === null, 'unit: decideIdle survives garbage');
  var a = AI.decide(st, 'p1');
  check(a && E.applyAction(st, 'p1', a).ok, 'unit: opening action legal');
  var a2 = AI.decide(remoteView(st), 'p1');
  check(a2 && E.applyAction(st, 'p1', a2).ok, 'unit: remote-view decision legal');
  // reserve grows with danger
  var s4 = clone(st); own(s4, 37, 'p2'); own(s4, 39, 'p2'); s4.props[37].houses = 5; s4.props[39].houses = 5;
  check(AI._internals.reserve(s4, 'p1') > AI._internals.reserve(st, 'p1'), 'unit: reserve scales with board danger');
  // valuation: a set-completing lot is worth more than an ordinary one
  var s5 = clone(st); own(s5, 16, 'p1'); own(s5, 18, 'p1');
  check(AI._internals.acquireInfo(s5, 'p1', 19).value > AI._internals.acquireInfo(st, 'p1', 19).value * 1.4, 'unit: set completion premium');
  var s6 = clone(s5); s6.options = Object.assign({}, s6.options, { roundLimit: 20 }); s6.round = 19;
  check(AI._internals.acquireInfo(s6, 'p1', 19).value <= D.SPACES[19].price, 'unit: endgame caps valuation at price');

  // ---- proposals
  var p4 = clone(game(4));
  [16, 18].forEach(function (i) { own(p4, i, 'p1'); }); own(p4, 19, 'p2');
  D.OWNABLE.forEach(function (i) { if (!p4.props[i].owner) own(p4, i, 'p4'); });   // nothing left for sale
  p4.players.forEach(function (p) { p.cash = 3000; });
  var pr = AI._internals.findProposal(p4, 'p1');
  check(pr && pr.to === 'p2' && pr.get.props.join() === '19' && pr.give.cash > D.SPACES[19].price + 0.5 * 560 - 1,
        'unit: proposes to buy the orange completer at a premium (' + JSON.stringify(pr) + ')');
  if (pr) check(AI.reviewTrade(p4, { id: 'x', from: 'p1', to: 'p2', give: pr.give, get: pr.get }, 'p2') === true, 'unit: the computer partner accepts that proposal');
  var c3 = clone(game(4));
  own(c3, 21, 'p1'); own(c3, 23, 'p2'); own(c3, 24, 'p3');
  D.OWNABLE.forEach(function (i) { if (!c3.props[i].owner) own(c3, i, 'p4'); });
  c3.players.forEach(function (p) { p.cash = 2500; });
  var pc = AI._internals.findProposal(c3, 'p1');
  check(pc && (pc.get.props.join() === '23' || pc.get.props.join() === '24'), 'unit: consolidates a three-way split (' + JSON.stringify(pc) + ')');
  var h2p = clone(game(2));
  [16, 18].forEach(function (i) { own(h2p, i, 'p1'); }); own(h2p, 19, 'p2');
  D.OWNABLE.forEach(function (i) { if (!h2p.props[i].owner) own(h2p, i, i % 2 ? 'p1' : 'p2'); });
  h2p.players.forEach(function (p) { p.cash = 3000; });
  check(AI._internals.findProposal(h2p, 'p1') === null, 'unit: no proposal to the computer opponent head-to-head');

  // ---- house rules: near a round limit the bot stops long-term spending
  var base = game(2, { roundLimit: 20 });
  function near(s) { var x = clone(s); x.round = 19; return x; }
  function act(s, f) { var r = (f || AI.decide)(s, 'p1'); check(r && E.applyAction(s, 'p1', r).ok, 'unit: decision legal ' + JSON.stringify(r)); return r || {}; }
  var j1 = clone(base); j1.players[0].inJail = true; j1.players[0].pos = 10;
  check(act(j1).type === 'payJail', 'unit: leaves jail early while property is for sale');
  check(act(near(j1)).type === 'roll', 'unit: stays in jail (no $50 fine) near the round limit');
  var u1 = clone(base); own(u1, 5, 'p1'); u1.props[5].mortgaged = true; u1.players[0].cash = 5000;
  check(act(u1).type === 'unmortgage', 'unit: unmortgages when rich');
  check(act(near(u1)).type === 'roll', 'unit: no unmortgaging near the round limit');
  var m1 = clone(base); [16, 18, 19, 5, 15].forEach(function (i) { own(m1, i, 'p1'); }); m1.players[0].cash = 60;
  check(act(m1).type === 'mortgage', 'unit: mortgages a spare line to start building on a fresh set');
  check(act(near(m1)).type === 'roll', 'unit: no mortgaging to invest near the round limit');
  var bd = clone(base); [16, 18, 19].forEach(function (i) { own(bd, i, 'p1'); }); bd.players[0].cash = 1500;
  var bda = act(bd);
  check(bda.type === 'build' && [16, 18, 19].indexOf(bda.idx) >= 0, 'unit: builds on a fresh set when above the reserve');
  // house shortage: a rich bot moves houses from its weaker set to its best one until hotels free houses up
  var hs = clone(game(2));
  [16, 18, 19].forEach(function (i) { own(hs, i, 'p1'); hs.props[i].houses = 3; });     // orange 3/3/3
  [11, 13, 14].forEach(function (i) { own(hs, i, 'p1'); hs.props[i].houses = 2; });     // pink 2/2/2
  [21, 23, 24, 26, 27, 29].forEach(function (i) { own(hs, i, 'p2'); hs.props[i].houses = 3; });
  hs.bank.houses = 0; hs.players[0].cash = 6000;
  var steps = 0, sells = 0, x = hs, last;
  while (steps < 60) {
    last = AI.decide(x, 'p1');
    if (!last || last.type === 'roll') break;
    var rx = E.applyAction(x, 'p1', last);
    if (!rx.ok) { fail('unit: shortage step illegal ' + JSON.stringify(last) + ': ' + rx.error); break; }
    if (last.type === 'sell') { sells++; if ([11, 13, 14].indexOf(last.idx) < 0) fail('unit: shortage sold from the best set'); }
    x = rx.state; steps++;
  }
  check(steps < 60 && last && last.type === 'roll', 'unit: shortage rebalancing terminates (' + steps + ' steps)');
  check([16, 18, 19].every(function (i) { return x.props[i].houses === 5; }), 'unit: shortage rebalancing builds hotels on the best set (' +
        [16, 18, 19].map(function (i) { return x.props[i].houses; }) + ', sold ' + sells + ')');
  var b1 = clone(base); b1.phase = 'auction'; b1.auction = { idx: 28, high: 125, highBidder: 'p2', bidders: ['p1', 'p2'], cur: 0 };
  var bid = act(near(b1));
  check(bid.type === 'bid' && bid.amount <= D.SPACES[28].price - 1, 'unit: endgame bid stays below list price (' + JSON.stringify(bid) + ')');
  check(act(b1).type === 'pass', 'unit: normally a lone utility is worth ~0.8x price to this bot (passes at $125)');

  // ---- decideIdle (contract LATE ADDITIONS)
  var idle = AI.decideIdle;
  var t1 = clone(s1); t1.trade = offer('p2', 'p1', [19], 0, [], 10);           // a gift the bot would grab
  check(AI.decide(t1, 'p1').accept === true, 'unit: decide accepts the gift');
  var ti = idle(t1, 'p1');
  check(ti.type === 'respondTrade' && ti.accept === false, 'unit: decideIdle always rejects incoming trades');
  check(idle(bd, 'p1').type === 'roll', 'unit: decideIdle does not build, it rolls');
  check(idle(u1, 'p1').type === 'roll', 'unit: decideIdle does not unmortgage');
  var pre = clone(p4); pre.turn = 0; pre.phase = 'preRoll';
  check(idle(pre, 'p1').type === 'roll', 'unit: decideIdle never proposes');
  var post = clone(base); post.phase = 'postRoll'; post.dice = [2, 3];
  check(idle(post, 'p1').type === 'endTurn', 'unit: decideIdle ends the turn');
  post.canRollAgain = true; post.dice = [3, 3]; post.doublesCount = 1;
  check(idle(post, 'p1').type === 'roll', 'unit: decideIdle rolls again after doubles');
  var by = clone(base); by.phase = 'buy'; by.pending = { idx: 39 }; by.players[0].pos = 39;
  check(act(by, idle).type === 'buy', 'unit: decideIdle buys when cash stays above the reserve');
  by.players[0].cash = 450;
  check(act(by, idle).type === 'auction', 'unit: decideIdle declines when cash would drop under the reserve');
  var au = clone(base); au.phase = 'auction'; au.auction = { idx: 19, high: 0, highBidder: null, bidders: ['p1', 'p2'], cur: 0 };
  check(act(au, idle).type === 'pass', 'unit: decideIdle passes on a lot that completes nothing');
  own(au, 16, 'p1'); own(au, 18, 'p1');
  var ib = act(au, idle);
  check(ib.type === 'bid' && ib.amount <= D.SPACES[19].price, 'unit: decideIdle bids on its set-completer (' + JSON.stringify(ib) + ')');
  au.auction.high = 200; au.auction.highBidder = 'p2';
  check(act(au, idle).type === 'pass', 'unit: decideIdle never bids above the price');
  var dj = clone(base); dj.players[0].inJail = true; dj.players[0].pos = 10;
  check(act(dj, idle).type === 'payJail', 'unit: decideIdle handles jail like decide');
  var de = clone(base); [16, 18, 19].forEach(function (i) { own(de, i, 'p1'); de.props[i].houses = 2; }); own(de, 5, 'p1');
  de.players[0].cash = 20; de.phase = 'debt'; de.debt = { pid: 'p1', amount: 120, creditor: 'p2', creditors: [], reason: 'rent', resume: { k: 'end' } };
  var dd = act(de, idle);
  check(dd.type === 'mortgage' && dd.idx === 5, 'unit: decideIdle raises cash in a debt, cheapest first (' + JSON.stringify(dd) + ')');
  de.players[0].cash = 130;
  check(act(de, idle).type === 'payDebt', 'unit: decideIdle pays a debt it can cover');
  de.players[0].cash = 0; de.debt.amount = 9999;
  check(act(de, idle).type === 'bankrupt', 'unit: decideIdle goes bankrupt only when liquidation cannot cover the debt');
  var rv = remoteView(au), ri = idle(rv, 'p1');
  check(ri && E.applyAction(au, 'p1', ri).ok, 'unit: decideIdle works on a remote view');
  console.log('unit checks done (' + failures.length + ' failures so far)');
}

// ------------------------------------------------------------------ never-stall fuzz
// Snapshots of real games, mutated into odd-but-possible situations (and some inconsistent ones):
// whenever the seat that must act has any legal move, decide() and decideIdle() must return one that applies.
function fuzzStates(nStates) {
  var rand = mulberry32(31337), snaps = [], g, k;
  function ri(n) { return Math.floor(rand() * n); }
  function pick(a) { return a[ri(a.length)]; }
  for (g = 0; snaps.length < 400 && g < 60; g++) {
    var n = 2 + (g % 5), ps = [];
    for (k = 0; k < n; k++) ps.push({ name: 'F' + k, isBot: k % 2 === 0 });
    var st = E.createGame({ players: ps, seed: 777 + g, rules: g % 3 ? undefined : { freeParking: true, roundLimit: 30 } }), acts = 0;
    while (st.phase !== 'gameOver' && acts < 1500) {
      var pid = E.whoMustAct(st), a = AI.decide(st, pid), r = E.applyAction(st, pid, a);
      if (!r.ok) { fail('fuzz setup: illegal ' + JSON.stringify(a)); return; }
      st = r.state; acts++;
      if (acts % 9 === 0) snaps.push(st);
    }
  }
  var checked = 0, noMove = 0;
  for (var q = 0; q < nStates; q++) {
    var s = clone(pick(snaps));
    if (s.phase === 'gameOver') continue;
    var alive = s.players.filter(function (p) { return !p.bankrupt; }), owned = D.OWNABLE.filter(function (i) { return s.props[i].owner; });
    if (alive.length < 2) continue;
    s.players.forEach(function (p) { if (!p.bankrupt && rand() < 0.5) p.cash = pick([0, 1, 49, 50, 120, 400, 1500, 6000]); });
    owned.forEach(function (i) {
      if (rand() < 0.15) s.props[i].mortgaged = !s.props[i].mortgaged;
      if (D.SPACES[i].type === 'street' && rand() < 0.08) s.props[i].houses = ri(6);   // may break the even-build rule
    });
    var cur = s.players[s.turn], other = pick(alive.filter(function (p) { return p.id !== cur.id; }));
    var mode = ri(8);
    s.trade = null; s.auction = null; s.debt = null; s.pending = null; s.canRollAgain = false;
    if (mode === 0) {
      s.phase = 'preRoll';
      if (rand() < 0.5) { cur.inJail = true; cur.pos = 10; cur.jailTurns = ri(3); if (rand() < 0.4) cur.jailCards = ['chance']; }
    } else if (mode === 1) {
      s.phase = 'postRoll'; s.canRollAgain = rand() < 0.4; s.dice = [3, s.canRollAgain ? 3 : 4];
    } else if (mode === 2) {
      var free = D.OWNABLE.filter(function (i) { return !s.props[i].owner; });
      if (!free.length) continue;
      s.phase = 'buy'; s.pending = { idx: pick(free) }; cur.pos = s.pending.idx;
    } else if (mode === 3) {
      var bidders = alive.map(function (p) { return p.id; }).filter(function () { return rand() < 0.8; });
      if (!bidders.length) bidders = [cur.id];
      var hb = rand() < 0.5 ? null : pick(alive).id;
      s.phase = 'auction';
      s.auction = { idx: pick(D.OWNABLE), high: hb ? 1 + ri(300) : 0, highBidder: hb, bidders: bidders, cur: ri(bidders.length) };
    } else if (mode === 4) {
      var debtor = pick(alive), cr = pick([null, 'many', other.id]);
      if (cr === debtor.id) cr = null;
      s.phase = 'debt';
      s.debt = { pid: debtor.id, amount: 1 + ri(1200), creditor: cr, creditors: cr === 'many' ? alive.filter(function (p) { return p.id !== debtor.id; }).map(function (p) { return { pid: p.id, amount: 50 }; }) : [],
                 reason: 'fuzz', resume: { k: 'end' } };
    } else {
      // a pending trade (random, possibly unaffordable or otherwise invalid on accept)
      s.phase = rand() < 0.5 ? 'preRoll' : 'postRoll';
      var mineL = E.propsOf(s, cur.id), theirs = E.propsOf(s, other.id);
      s.trade = { id: 'tf' + q, from: cur.id, to: other.id,
                  give: { cash: ri(3) ? 0 : ri(cur.cash + 50), props: mineL.filter(function () { return rand() < 0.3; }), jailCards: 0 },
                  get: { cash: ri(3) ? 0 : ri(other.cash + 50), props: theirs.filter(function () { return rand() < 0.3; }), jailCards: 0 } };
    }
    [s, remoteView(s)].forEach(function (view, vi) {
      var who = E.whoMustAct(s);
      if (!who) return;
      var moves = E.legal(s, who).filter(function (t) { return t !== 'endGame'; });
      [['decide', AI.decide], ['decideIdle', AI.decideIdle]].forEach(function (f) {
        var a = f[1](view, who);
        checked++;
        if (!moves.length) { noMove++; if (a && E.applyAction(s, who, a).ok) return; if (a) fail('fuzz: ' + f[0] + ' returned an inapplicable ' + JSON.stringify(a) + ' with no legal move'); return; }
        if (!a) { fail('fuzz: ' + f[0] + (vi ? ' (remote view)' : '') + ' returned null in ' + s.phase + ' although ' + moves.join(',') + ' are legal'); return; }
        var r = E.applyAction(s, who, a);
        if (!r.ok) fail('fuzz: ' + f[0] + (vi ? ' (remote view)' : '') + ' chose ' + JSON.stringify(a) + ' in ' + s.phase + ': ' + r.error);
        if (a.type === 'endGame') fail('fuzz: ' + f[0] + ' chose endGame');
        if (f[0] === 'decideIdle' && (a.type === 'proposeTrade' || (a.type === 'respondTrade' && a.accept))) fail('fuzz: decideIdle traded');
        if (a.type === 'bankrupt' && E.liquidValue(s, who) >= s.debt.amount) fail('fuzz: ' + f[0] + ' went bankrupt with liquidValue >= debt');
      });
      s.players.forEach(function (p) {
        if (p.id !== who && (AI.decide(view, p.id) !== null || AI.decideIdle(view, p.id) !== null)) fail('fuzz: acted out of turn for ' + p.id);
      });
    });
  }
  console.log('never-stall fuzz: ' + checked + ' decisions on ' + nStates + ' mutated states (' + noMove + ' with no legal move at all)');
}

// ------------------------------------------------------------------ main
var T0 = Date.now();
unitTests();
fuzzStates(Math.max(300, N_BOT * 4));

var master = mulberry32(20261129), bot = [], ruled = [], vs = [];
function botSeats(n, g) {
  var seats = [], k;
  for (k = 0; k < n; k++) seats.push({ kind: 'ai' });
  if (g % 3 === 1) seats[g % n] = { kind: 'idle', share: g % 2 ? 1 : 0.5 };     // an idle online human
  return seats;
}
for (var g = 0; g < N_BOT; g++) {
  var n = 2 + (g % 5);
  bot.push(runGame({ seats: botSeats(n, g), seed: (master() * 4294967296) >>> 0, rand: mulberry32(g + 1), stripProb: g % 4 === 0 ? 0.3 : 0 }));
}
summarize('Bot games (2-6 seats, classic)', bot);
[2, 3, 4, 5, 6].forEach(function (n) { summarize('   ' + n + ' seats', bot.filter(function (r) { return r.final.players.length === n; })); });
summarize('   all-computer only', bot.filter(function (r) { return !r.idleMoves; }));

for (g = 0; g < N_RULES; g++) {
  var n2 = 2 + (g % 5), kind = g % 4, rules;
  if (kind === 0) rules = { freeParking: true, roundLimit: 0, timeLimitMin: 0, endsAt: null };
  else if (kind === 1) rules = { freeParking: g % 2 === 0, roundLimit: [20, 30, 50][g % 3], timeLimitMin: 0, endsAt: null };
  else if (kind === 2) rules = { freeParking: true, roundLimit: 20, timeLimitMin: 0, endsAt: null };
  else rules = { freeParking: false, roundLimit: 0, timeLimitMin: 1, endsAt: Date.now() + 40 + (g % 7) * 25 };   // tiny clock: time limit path
  ruled.push(runGame({ seats: botSeats(n2, g + 1), seed: (master() * 4294967296) >>> 0, rand: mulberry32(9000 + g), rules: rules, stripProb: 0.2 }));
  var fin = ruled[ruled.length - 1].final;
  if (rules.roundLimit && fin.round > rules.roundLimit) fail('round limit overrun: round ' + fin.round + ' > ' + rules.roundLimit);
}
summarize('House-rule bot games (free parking / round limit / time limit)', ruled);

var configs = [[1, 1], [1, 2], [2, 2], [1, 3]];     // [AI seats, random seats]
var vsWins = 0, vsSeatShare = 0;
for (g = 0; g < N_VS; g++) {
  var cf = configs[g % configs.length], seats3 = [], i;
  for (i = 0; i < cf[0]; i++) seats3.push({ kind: 'ai' });
  for (i = 0; i < cf[1]; i++) seats3.push({ kind: 'rnd' });
  var rr = mulberry32(5000 + g);
  for (i = seats3.length - 1; i > 0; i--) { var j = Math.floor(rr() * (i + 1)), t = seats3[i]; seats3[i] = seats3[j]; seats3[j] = t; }
  var res = runGame({ seats: seats3, seed: (master() * 4294967296) >>> 0, rand: rr, rules: g % 5 === 4 ? { freeParking: true, roundLimit: 30 } : undefined });
  vs.push(res);
  if (res.winner && seats3[+res.winner.slice(1) - 1].kind === 'ai') vsWins++;
  vsSeatShare += cf[0] / (cf[0] + cf[1]);
}
summarize('AI vs random-legal', vs);
var winRate = vsWins / N_VS, fair = vsSeatShare / N_VS;
console.log('   AI seats won ' + vsWins + '/' + N_VS + ' = ' + (100 * winRate).toFixed(1) + '% (equal-skill expectation ' + (100 * fair).toFixed(1) + '%)');
check(winRate >= 0.8, 'AI should win the large majority against random play (got ' + (100 * winRate).toFixed(1) + '%)');

function timeLine(label, arr) {
  arr.sort(function (a, b) { return a - b; });
  var avg = arr.reduce(function (s, x) { return s + x; }, 0) / Math.max(1, arr.length);
  console.log(label + ': ' + arr.length + ' calls, avg ' + avg.toFixed(3) + ' ms, median ' + (arr[Math.floor(arr.length / 2)] || 0).toFixed(3) +
              ' ms, p99 ' + (arr[Math.floor(arr.length * 0.99)] || 0).toFixed(3) + ' ms, max ' + (arr[arr.length - 1] || 0).toFixed(2) + ' ms');
  check(!arr.length || arr[Math.floor(arr.length / 2)] < 5, label + ' typical time < 5 ms');
}
timeLine('decide()', timing);
timeLine('decideIdle()', idleTiming);
console.log('decideIdle checks: ' + idleStats.calls + ' moves (' + idleStats.buys + ' buys, ' + idleStats.declined + ' declined, ' +
            idleStats.bids + ' bids, ' + idleStats.rejected + ' trades rejected, ' + idleStats.debtMoves + ' debt moves)');
check(idleStats.calls > 1000, 'decideIdle exercised in the bot games');
console.log('computer bankruptcies: ' + bankruptCalls + ' (each verified: liquidValue < debt)');

console.log('total ' + ((Date.now() - T0) / 1000).toFixed(1) + ' s');
if (failures.length) { console.log('AI TESTS FAILED: ' + failures.length + ' failure(s)'); process.exit(1); }
console.log('AI TESTS PASSED');
