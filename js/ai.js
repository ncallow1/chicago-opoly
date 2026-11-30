/* Windy City Tycoon — computer players (CHI.AI).
 *
 *   CHI.AI.decide(state, pid)             -> one legal action, or null when it is not pid's call
 *   CHI.AI.reviewTrade(state, offer, pid) -> bool (should pid accept this pending offer?)
 *
 * Strategy
 *   - Cash reserve scaled to the dearest rents opponents can charge right now.
 *   - Buys most lots early; prizes set completions / blocks, orange, red, light blue, transit.
 *     Declines (-> auction) when cash would fall under the reserve, unless the lot is strategic.
 *   - Auctions: bids up to a valuation (~price; more when it completes or blocks a set),
 *     capped by the cash it holds above a reserve floor.
 *   - Debt: raises what is needed choosing the cheapest loss first (mortgage low-earning lots,
 *     then sell houses, then mortgage monopoly lots), then pays. Bankrupt only when even full
 *     liquidation (Engine.liquidValue) cannot cover the debt.
 *   - Builds evenly toward 3 houses on completed sets (best rent-per-dollar first), then
 *     4 houses / hotels when comfortably rich; unmortgages when rich.
 *   - Jail: leaves early while property is still for sale, stays when the board is dangerous.
 *   - Trades: accepts only clearly favourable deals; never hands over a set-completing lot
 *     unless it completes a set too and comes out ahead. Proposes at most one deal per 8 of its
 *     own turns, only to complete one of its sets, and never repeats an offer.
 *   - House rules: near a round/time limit it stops long-term spending (no unmortgaging, no
 *     mortgaging to invest, no paying out of jail, bids capped at price). Free Parking pot is
 *     counted as a bonus square when judging whether to leave jail.
 *
 * decide() is pure with respect to the state it receives (it never mutates it and works on
 * remote views without rng/decks). The only module memory is a small per-game record: an
 * own-turn counter and the signatures of trade offers already made.
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  // ---------------------------------------------------------------- static tables
  // Approximate long-run landing frequency (% of turns) per board space (classic layout).
  var LAND = [3.09, 2.13, 1.88, 2.16, 2.33, 2.96, 2.26, 0.87, 2.32, 2.30,
              6.24, 2.70, 2.62, 2.38, 2.46, 2.92, 2.79, 2.58, 2.94, 3.08,
              2.88, 2.83, 1.05, 2.73, 3.19, 3.06, 2.71, 2.68, 2.81, 2.59,
              0.00, 2.68, 2.62, 2.36, 2.50, 2.43, 0.86, 2.18, 2.18, 2.62];
  // Strategic quality of a completed colour set (payback speed of developing it).
  var GQ = { brown: 0.55, lblue: 1.0, pink: 1.0, orange: 1.4, red: 1.25, yellow: 1.15, green: 0.95, dblue: 1.15 };
  // Buying appetite per group.
  var BUYPREF = { brown: 0.9, lblue: 1.08, pink: 1.0, orange: 1.15, red: 1.1, yellow: 1.0, green: 0.95, dblue: 1.0, rail: 1.05, util: 0.8 };
  var RAIL_BONUS = [0, 0, 40, 110, 220];
  var P2D6 = [0, 0, 1 / 36, 2 / 36, 3 / 36, 4 / 36, 5 / 36, 6 / 36, 5 / 36, 4 / 36, 3 / 36, 2 / 36, 1 / 36];
  var JAIL_CARD_VALUE = 35;
  var PROPOSE_EVERY = 8;          // own turns between trade proposals

  // ---------------------------------------------------------------- small helpers
  function Eng() { return CHI.Engine; }
  function Dat() { return CHI.DATA; }
  function okOf(r) { return r === true || !!(r && r.ok); }
  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function num(a, b) { return a - b; }
  function sp(i) { return Dat().SPACES[i]; }
  function priceOf(i) { return sp(i).price || 0; }
  function grpOf(i) { return sp(i).group; }
  function members(g) { return Dat().GROUPS[g].members; }
  function isStreetGroup(g) { return !!g && g !== 'rail' && g !== 'util'; }
  function houseCostOf(g) { return Dat().GROUPS[g].houseCost || 0; }
  function groupSum(g) { var m = members(g), s = 0; for (var k = 0; k < m.length; k++) s += priceOf(m[k]); return s; }
  function propOf(state, i) { var P = state.props || {}; return P[i] || P[String(i)] || null; }
  function isMort(state, i) { var p = propOf(state, i); return !!(p && p.mortgaged); }
  function housesOf(state, i) { var p = propOf(state, i); return (p && p.houses) || 0; }
  function findPlayer(state, pid) {
    var ps = state.players || [];
    for (var k = 0; k < ps.length; k++) if (ps[k].id === pid) return ps[k];
    return null;
  }
  function has(c, type) { return c.legal.indexOf(type) >= 0; }
  function toIdxList(a) { var out = []; if (!a) return out; for (var k = 0; k < a.length; k++) out.push(+a[k]); return out; }
  function engNum(fn, i, dflt) {
    try { var E = Eng(); if (E && E[fn]) { var v = E[fn](i); if (typeof v === 'number' && isFinite(v)) return v; } } catch (e) { /* fall through */ }
    return dflt;
  }
  function mortVal(i) { return engNum('mortgageValue', i, Math.floor(priceOf(i) / 2)); }
  function unmortCost(i) { return engNum('unmortgageCost', i, Math.round(mortVal(i) * 1.1)); }
  function buildCostOf(i) { return engNum('buildCost', i, houseCostOf(grpOf(i))); }
  function anyHouses(state, g) { var m = members(g); for (var k = 0; k < m.length; k++) if (housesOf(state, m[k]) > 0) return true; return false; }

  // ---------------------------------------------------------------- per-game memory
  // Keyed by a game key derived from the seats; a game whose seq runs backwards is a new game.
  var GAMES = (typeof Map === 'function') ? new Map() : null;
  function gameKey(state) {
    var s = '', ps = state.players || [];
    for (var k = 0; k < ps.length; k++) { var p = ps[k]; s += p.id + ':' + p.name + ':' + p.token + ';'; }
    var o = state.options || {};
    return s + '$' + (o.startCash || '') + '/' + (o.roundLimit || 0) + '/' + (o.freeParking ? 1 : 0);
  }
  function memoFor(state, pid) {
    if (!GAMES) return null;
    var key = gameKey(state), seq = +state.seq || 0, rec = GAMES.get(key);
    if (!rec || seq + 50 < rec.seq) {
      if (!rec && GAMES.size >= 32) GAMES.delete(GAMES.keys().next().value);
      rec = { seq: seq, bots: {}, tried: new Map() };
      GAMES.set(key, rec);
    }
    if (seq > rec.seq) rec.seq = seq;
    var b = rec.bots[pid];
    if (!b) b = rec.bots[pid] = { turns: 0, lastPropose: -1000, endTurnSeq: -1 };
    return { rec: rec, bot: b };
  }

  // ---------------------------------------------------------------- game-length awareness
  function endInfo(state) {
    var o = state.options || {}, roundsLeft = Infinity, minsLeft = Infinity;
    if (o.roundLimit > 0 && typeof state.round === 'number') roundsLeft = Math.max(1, o.roundLimit - state.round + 1);
    if (o.endsAt) minsLeft = (o.endsAt - Date.now()) / 60000;
    var horizon = Math.min(roundsLeft, minsLeft / 1.5);
    return { roundsLeft: roundsLeft, minsLeft: minsLeft, horizon: horizon, near: roundsLeft <= 3 || minsLeft <= 4 };
  }

  // ---------------------------------------------------------------- decision context
  function makeCtx(state, pid, legal) {
    var D = Dat(), c = { s: state, pid: pid, me: findPlayer(state, pid), legal: legal || [], owner: {}, rentC: {}, resv: {} };
    var ps = state.players || [], act = 0, k, unowned = 0;
    for (k = 0; k < ps.length; k++) if (!ps[k].bankrupt) act++;
    c.nActive = act;
    c.nOpp = Math.max(1, act - 1);
    for (k = 0; k < D.OWNABLE.length; k++) {
      var i = D.OWNABLE[k], pr = propOf(state, i), o = (pr && pr.owner) ? pr.owner : null;
      c.owner[i] = o;
      if (!o) unowned++;
    }
    c.unowned = unowned;
    c.end = endInfo(state);
    c.H = clamp(c.end.horizon, 1, 20);           // rounds of future rent we care about
    c.hf = clamp(c.end.horizon / 15, 0.1, 1);    // weight of long-term (set) value
    return c;
  }

  function rentNow(c, i) {
    if (c.rentC[i] !== undefined) return c.rentC[i];
    var r = 0;
    try { r = +Eng().rentFor(c.s, i, 7) || 0; } catch (e) { r = 0; }
    c.rentC[i] = r;
    return r;
  }

  // Cash reserve for `pid`: scaled to the dearest rents its opponents can charge now.
  function reserveFor(c, pid) {
    if (c.resv[pid] !== undefined) return c.resv[pid];
    var D = Dat(), r1 = 0, r2 = 0;
    for (var k = 0; k < D.OWNABLE.length; k++) {
      var i = D.OWNABLE[k], o = c.owner[i];
      if (!o || o === pid) continue;
      var r = rentNow(c, i);
      if (r > r1) { r2 = r1; r1 = r; } else if (r > r2) r2 = r;
    }
    var v = Math.round(clamp(80 + 0.5 * r1 + 0.25 * r2, 80, 700));
    c.resv[pid] = v;
    if (pid === c.pid) c.maxThreat = r1;
    return v;
  }
  function reserve(c) { return reserveFor(c, c.pid); }
  function maxThreat(c) { reserve(c); return c.maxThreat || 0; }

  function ownsAll(c, g, pid) { var m = members(g); for (var k = 0; k < m.length; k++) if (c.owner[m[k]] !== pid) return false; return true; }
  function myMonos(c) {
    if (c.monos) return c.monos;
    var out = {}, G = Dat().GROUPS;
    for (var g in G) if (isStreetGroup(g) && ownsAll(c, g, c.pid)) out[g] = true;
    c.monos = out;
    return out;
  }

  // Unmortgaged lots outside my completed sets that could be mortgaged right now, cheapest
  // (lowest expected rent per dollar raised) first. exG = a group to leave alone.
  function junkList(c, exG) {
    var key = 'junk_' + (exG || '');
    if (c[key]) return c[key];
    var D = Dat(), E = Eng(), out = [], monos = myMonos(c), k;
    for (k = 0; k < D.OWNABLE.length; k++) {
      var i = D.OWNABLE[k];
      if (c.owner[i] !== c.pid) continue;
      var g = grpOf(i);
      if (g === exG || monos[g] || isMort(c.s, i)) continue;
      if (!okOf(E.canMortgage(c.s, c.pid, i))) continue;
      var m = mortVal(i);
      out.push({ idx: i, mv: m, score: rentNow(c, i) * LAND[i] / Math.max(1, m) });
    }
    out.sort(function (a, b) { return (a.score - b.score) || (a.mv - b.mv); });
    var tot = 0;
    for (k = 0; k < out.length; k++) tot += out[k].mv;
    out.total = tot;
    c[key] = out;
    return out;
  }

  // Copy of the state in which pid is very rich: lets canBuild tell "not allowed" from "can't afford".
  function richState(c) {
    if (c.rich) return c.rich;
    var s = c.s, r = {}, k;
    for (k in s) if (Object.prototype.hasOwnProperty.call(s, k)) r[k] = s[k];
    r.players = (s.players || []).map(function (p) {
      if (p.id !== c.pid) return p;
      var q = {};
      for (var j in p) if (Object.prototype.hasOwnProperty.call(p, j)) q[j] = p[j];
      q.cash = 1e9;
      return q;
    });
    c.rich = r;
    return r;
  }

  // Buildable lots on my completed sets: [{idx, h, tier (0 = toward 3 houses), cost, roi, now}]
  function buildOptions(c) {
    if (c.builds) return c.builds;
    var E = Eng(), out = [], monos = myMonos(c);
    for (var g in monos) {
      var m = members(g);
      for (var k = 0; k < m.length; k++) {
        var i = m[k], h = housesOf(c.s, i);
        if (h >= 5) continue;
        var now = okOf(E.canBuild(c.s, c.pid, i));
        if (!now && !okOf(E.canBuild(richState(c), c.pid, i))) continue;
        var rent = sp(i).rent, cur = h === 0 ? rent[0] * 2 : rent[h], cost = buildCostOf(i);
        out.push({ idx: i, h: h, g: g, cost: cost, now: now, tier: h < 3 ? 0 : 1,
                   roi: (rent[h + 1] - cur) * LAND[i] / 100 / Math.max(1, cost) });
      }
    }
    out.sort(function (a, b) { return (a.tier - b.tier) || (b.roi - a.roi) || (a.h - b.h); });
    c.builds = out;
    return out;
  }

  // Mortgaged lots inside my completed sets, best set first.
  function monoMortgaged(c) {
    var out = [], monos = myMonos(c);
    for (var g in monos) {
      var m = members(g);
      for (var k = 0; k < m.length; k++) if (isMort(c.s, m[k])) out.push(m[k]);
    }
    out.sort(function (a, b) { return (GQ[grpOf(b)] - GQ[grpOf(a)]) || (unmortCost(a) - unmortCost(b)); });
    return out;
  }

  // ---------------------------------------------------------------- property valuation
  // How much pid would pay for lot idx (used for buying and bidding).
  function acquireInfo(c, idx) {
    var g = grpOf(idx), m = members(g), mine = 0, free = 0, opp = {}, nOppOwners = 0, maxOpp = 0, k, o;
    for (k = 0; k < m.length; k++) {
      var j = m[k];
      if (j === idx) continue;
      o = c.owner[j];
      if (o === c.pid) mine++;
      else if (!o) free++;
      else opp[o] = (opp[o] || 0) + 1;
    }
    for (o in opp) { nOppOwners++; if (opp[o] > maxOpp) maxOpp = opp[o]; }
    var p = priceOf(idx), mult = BUYPREF[g] || 1, completes = false, blocks = false;
    if (isStreetGroup(g)) {
      completes = mine === m.length - 1;
      blocks = maxOpp === m.length - 1;
      if (completes) mult *= 1.5 + 0.4 * GQ[g];
      else if (blocks) mult *= 1.35;
      else if (mine > 0 && nOppOwners === 0) mult *= 1.1;
      else if (nOppOwners >= 2 || (mine > 0 && nOppOwners > 0)) mult *= 0.92;
    } else if (g === 'rail') {
      mult *= 1 + 0.12 * mine;
      if (maxOpp >= 3) blocks = true;
      if (maxOpp >= 2) mult *= 1.08;
    } else if (g === 'util') {
      if (mine) mult *= 1.25;
    }
    if (c.end.near) mult = Math.min(mult, 1);
    else if (c.hf < 1) mult = 1 + (mult - 1) * c.hf;
    return { value: p * mult, completes: completes, blocks: blocks, strategic: completes || blocks, g: g };
  }

  // Position value of pid's holdings under a hypothetical ownership (used for trades).
  function holdingsValue(c, pid, ownerOf, cash) {
    var G = Dat().GROUPS, s = c.s, v = cash, hf = c.hf;
    for (var g in G) {
      var m = G[g].members, cnt = 0, free = 0, anyMort = false, base = 0, sum = 0, hs = 0;
      for (var k = 0; k < m.length; k++) {
        var i = m[k], o = ownerOf(i), p = priceOf(i);
        sum += p;
        if (o === pid) {
          cnt++;
          var mo = isMort(s, i);
          if (mo) anyMort = true;
          base += mo ? p * 0.5 : p;
          hs += housesOf(s, i);
        } else if (!o) free++;
      }
      if (!cnt) continue;
      v += base;
      if (isStreetGroup(g)) {
        if (cnt === m.length) {
          var need = Math.max(0, m.length * 3 - hs) * houseCostOf(g) * 0.5;
          var dev = need <= 0 ? 1 : 0.5 + 0.5 * Math.min(1, Math.max(0, cash) / need);
          v += sum * GQ[g] * hf * dev * (anyMort ? 0.8 : 1);
        } else if (cnt === m.length - 1) {
          v += sum * (free ? 0.2 : 0.12) * hf;
        }
      } else if (g === 'rail') {
        v += RAIL_BONUS[cnt] * (0.4 + 0.6 * hf);
      } else if (g === 'util' && cnt === 2) {
        v += 40 * hf;
      }
    }
    return v;
  }

  // ---------------------------------------------------------------- trades
  function sideOf(offer, pid) {
    if (offer.to === pid) return { recv: offer.give || {}, give: offer.get || {}, other: offer.from };
    if (offer.from === pid) return { recv: offer.get || {}, give: offer.give || {}, other: offer.to };
    return null;
  }

  function completions(c, pid, after) {
    var out = [], G = Dat().GROUPS;
    for (var g in G) {
      if (!isStreetGroup(g) || ownsAll(c, g, pid)) continue;
      var m = G[g].members, all = true;
      for (var k = 0; k < m.length; k++) if (after(m[k]) !== pid) { all = false; break; }
      if (all) out.push(g);
    }
    return out;
  }

  // Value change of an offer for pid and for its counterpart.
  function tradeEval(c, offer, pid) {
    var sd = sideOf(offer, pid);
    if (!sd) return null;
    var s = c.s, me = findPlayer(s, pid), th = findPlayer(s, sd.other);
    if (!me || !th) return null;
    var rp = toIdxList(sd.recv.props), gp = toIdxList(sd.give.props), moved = {}, k;
    for (k = 0; k < rp.length; k++) moved[rp[k]] = pid;
    for (k = 0; k < gp.length; k++) moved[gp[k]] = sd.other;
    var before = function (i) { return c.owner[i]; };
    var after = function (i) { return Object.prototype.hasOwnProperty.call(moved, i) ? moved[i] : c.owner[i]; };
    var feeMe = 0, feeTh = 0, size = 0;
    for (k = 0; k < rp.length; k++) { size += priceOf(rp[k]); if (isMort(s, rp[k])) feeMe += Math.round(mortVal(rp[k]) * 0.1); }
    for (k = 0; k < gp.length; k++) { size += priceOf(gp[k]); if (isMort(s, gp[k])) feeTh += Math.round(mortVal(gp[k]) * 0.1); }
    var rc = Math.max(0, +sd.recv.cash || 0), gc = Math.max(0, +sd.give.cash || 0);
    size += rc + gc;
    var cashMe = me.cash + rc - gc - feeMe, cashTh = th.cash + gc - rc - feeTh;
    var jr = +sd.recv.jailCards || 0, jg = +sd.give.jailCards || 0;
    var gMe = holdingsValue(c, pid, after, cashMe) - holdingsValue(c, pid, before, me.cash) + (jr - jg) * JAIL_CARD_VALUE;
    var gTh = holdingsValue(c, sd.other, after, cashTh) - holdingsValue(c, sd.other, before, th.cash) + (jg - jr) * JAIL_CARD_VALUE;
    return { gainMe: gMe, gainThem: gTh, completesMe: completions(c, pid, after), completesThem: completions(c, sd.other, after),
             cashMe: cashMe, cashThem: cashTh, paysCash: gc > 0, size: size };
  }

  // The acceptance rule pid applies to an evaluated offer.
  function acceptable(c, ev, pid) {
    if (!ev || ev.cashMe < 0) return false;
    if (ev.completesThem.length && !ev.completesMe.length) return false;     // never hand over a set
    var margin = 20 + 0.08 * ev.size;
    if (ev.gainMe < margin) return false;                                     // must clearly gain
    if (ev.completesThem.length && ev.gainMe < ev.gainThem + margin) return false;
    if (!ev.completesThem.length && ev.gainMe < ev.gainThem + (c.nActive <= 2 ? margin : 0)) return false;
    if (ev.paysCash && ev.cashMe < Math.min(reserveFor(c, pid) * 0.5, 150)) return false;
    return true;
  }

  // Structural validity of an offer (ownership, buildings, cash, cards) without relying on phase.
  function offerSane(state, offer) {
    var from = findPlayer(state, offer.from), to = findPlayer(state, offer.to);
    if (!from || !to || from.bankrupt || to.bankrupt || from.id === to.id) return false;
    var sides = [[offer.give || {}, from], [offer.get || {}, to]];
    for (var q = 0; q < 2; q++) {
      var side = sides[q][0], who = sides[q][1], props = toIdxList(side.props);
      if ((+side.cash || 0) < 0 || (+side.cash || 0) > who.cash) return false;
      if ((+side.jailCards || 0) > ((who.jailCards || []).length)) return false;
      for (var k = 0; k < props.length; k++) {
        var pr = propOf(state, props[k]);
        if (!pr || pr.owner !== who.id) return false;
        if (anyHouses(state, grpOf(props[k]))) return false;
      }
    }
    return true;
  }

  function reviewTrade(state, offer, pid) {
    try {
      if (!state || !offer || offer.to !== pid || offer.from === pid) return false;
      if (!offerSane(state, offer)) return false;
      var c = makeCtx(state, pid, []);
      return acceptable(c, tradeEval(c, offer, pid), pid);
    } catch (e) {
      return false;
    }
  }

  // Price a package (give -> get) so the counterpart should accept; null if not worth it.
  function priceOffer(c, o, op, give, get, g) {
    var sig = o + '|' + give.slice().sort(num).join(',') + '>' + get.slice().sort(num).join(',');
    if (c.memo && c.memo.rec.tried.has(sig)) return null;
    var R = reserve(c), me = c.me;
    var maxPay = Math.floor((me.cash - Math.max(R * 0.6, 60)) / 10);
    var maxAsk = Math.floor(op.cash * 0.6 / 10);
    if (maxPay < -maxAsk) return null;
    var minGain = Math.max(60, 0.25 * groupSum(g) * GQ[g] * c.hf);
    // C = cash I pay (negative: cash I ask for), searched in $10 steps. My gain falls and theirs
    // rises as C grows.
    var mk = function (tens) {
      var C = tens * 10;
      return { from: c.pid, to: o, give: { cash: C > 0 ? C : 0, props: give.slice(), jailCards: 0 },
               get: { cash: C < 0 ? -C : 0, props: get.slice(), jailCards: 0 } };
    };
    var lo = -maxAsk, hi = maxPay, mid;
    var humanSwap = !op.isBot && tradeEval(c, mk(0), o).completesMe.length > 0;
    if (humanSwap) {
      // A human completes a set too: never cheaply — offer the most generous price at which I still
      // come out clearly ahead, and only if there is something in it for them.
      var mineOk = function (tens) {
        var off = mk(tens), a = tradeEval(c, off, c.pid), b = tradeEval(c, off, o);
        return !!(a && b) && a.gainMe >= b.gainMe + 20 + 0.08 * a.size;
      };
      if (!mineOk(lo)) return null;
      while (lo < hi) { mid = Math.ceil((lo + hi) / 2); if (mineOk(mid)) lo = mid; else hi = mid - 1; }
      if (tradeEval(c, mk(lo), o).gainMe < 30) return null;
    } else {
      // Cheapest price the counterpart should accept: a bot by its own rule, a human when it gets a
      // fair share of the surplus.
      var theyOk = function (tens) {
        var off = mk(tens), evR = tradeEval(c, off, o);
        if (!evR) return false;
        if (op.isBot) return acceptable(c, evR, o);
        return evR.gainMe >= Math.max(30, 0.3 * tradeEval(c, off, c.pid).gainMe);
      };
      if (!theyOk(hi)) return null;
      while (lo < hi) { mid = Math.floor((lo + hi) / 2); if (theyOk(mid)) hi = mid; else lo = mid + 1; }
    }
    var offer = mk(lo), evP = tradeEval(c, offer, c.pid);
    if (!evP || evP.gainMe < minGain || evP.cashMe < Math.min(R * 0.5, 150)) return null;
    if (!offerSane(c.s, offer)) return null;
    return { to: o, give: offer.give, get: offer.get, gain: evP.gainMe, sig: sig };
  }

  // Nothing left to buy, nobody holds a colour set, and the game has dragged on: a stalemate.
  function stalled(c) {
    if (c.unowned > 3) return false;
    var rounds = typeof c.s.round === 'number' ? c.s.round : (c.memo ? c.memo.bot.turns : 0);
    if (rounds < 25) return false;
    var G = Dat().GROUPS, ps = c.s.players || [];
    for (var g in G) {
      if (!isStreetGroup(g)) continue;
      for (var k = 0; k < ps.length; k++) if (!ps[k].bankrupt && ownsAll(c, g, ps[k].id)) return false;
    }
    return true;
  }

  // Look for one offer that completes a set for me. Target set g: I own part of it and a single
  // opponent o owns the rest. Packages: cash only (humans), or my share of a set h that o would
  // then complete (a swap; required by the bots' own acceptance rule).
  function findProposal(c) {
    var s = c.s, G = Dat().GROUPS, best = null, k, ow;
    for (var g in G) {
      if (!isStreetGroup(g)) continue;
      var m = G[g].members, want = [], mineCnt = 0, o = null, okG = true;
      for (k = 0; k < m.length && okG; k++) {
        ow = c.owner[m[k]];
        if (ow === c.pid) mineCnt++;
        else if (!ow || (o && ow !== o)) okG = false;
        else { o = ow; want.push(m[k]); }
      }
      if (!okG || !o || !mineCnt || anyHouses(s, g)) continue;
      var op = findPlayer(s, o);
      if (!op || op.bankrupt) continue;
      // Head-to-head, a deal another bot accepts is one we should not make — unless the game is stuck.
      if (op.isBot && c.nActive <= 2 && !stalled(c)) continue;
      var packs = [];
      if (!op.isBot) packs.push([]);              // bots never sell a set-completing lot for cash alone
      for (var h in G) {
        if (h === g || !isStreetGroup(h)) continue;
        var hm = G[h].members, theirs = 0, mine = [], foreign = false;
        for (k = 0; k < hm.length; k++) {
          ow = c.owner[hm[k]];
          if (ow === o) theirs++;
          else if (ow === c.pid) mine.push(hm[k]);
          else foreign = true;
        }
        if (!foreign && theirs && mine.length && !anyHouses(s, h)) packs.push(mine);
      }
      for (k = 0; k < packs.length; k++) {
        var off = priceOffer(c, o, op, packs[k], want, g);
        if (off && (!best || off.gain > best.gain)) best = off;
      }
    }
    return best;
  }

  function maybePropose(c) {
    if (!has(c, 'proposeTrade') || c.s.trade || c.end.near || !c.memo) return null;
    if (c.memo.bot.turns - c.memo.bot.lastPropose < PROPOSE_EVERY) return null;
    var off = findProposal(c);
    if (!off) return null;
    c.proposalSig = off.sig;
    return { type: 'proposeTrade', to: off.to, give: off.give, get: off.get };
  }

  // ---------------------------------------------------------------- phase decisions
  function decideBuy(c) {
    var pend = c.s.pending;
    if (!pend) return { type: 'auction' };
    var idx = pend.idx, p = priceOf(idx), cash = c.me.cash, R = reserve(c), info = acquireInfo(c, idx), near = c.end.near;
    var junk = near ? null : junkList(c, info.g), jv = junk ? junk.total : 0;
    if (cash >= p) {
      var after = cash - p;
      if (after >= R) return { type: 'buy' };
      if (near) return after >= R * 0.6 ? { type: 'buy' } : { type: 'auction' };
      if (info.strategic && after + 0.8 * jv >= R * 0.3) return { type: 'buy' };
      if (after >= 40 && after + 0.8 * jv >= R && info.value >= p * 0.95) return { type: 'buy' };
      return { type: 'auction' };
    }
    // Can't pay outright: mortgage spare lots for a strategic purchase.
    if (!near && info.strategic && junk.length && cash + jv >= p && cash - p + 0.8 * jv >= R * 0.3) {
      return { type: 'mortgage', idx: junk[0].idx };
    }
    return { type: 'auction' };
  }

  function decideAuction(c) {
    var a = c.s.auction;
    if (!a) return { type: 'pass' };
    var idx = a.idx, p = priceOf(idx), cash = c.me.cash, high = a.high || 0;
    if (a.highBidder === c.pid) return { type: 'pass' };
    var info = acquireInfo(c, idx), R = reserve(c);
    var floorCash = info.strategic ? R * 0.35 : R * 0.75;
    var limit = c.end.near ? p - 1 : info.value;          // near a limit any price below list raises net worth
    var maxBid = Math.floor(Math.min(limit, cash - floorCash));
    if (maxBid <= high) return { type: 'pass' };
    var rivals = 0, bs = a.bidders || [];
    for (var k = 0; k < bs.length; k++) if (bs[k] !== c.pid) rivals++;
    var amt;
    if (rivals === 0) amt = high + 1;
    else if (high === 0) amt = Math.max(1, Math.round(p * 0.4 / 5) * 5);
    else amt = high + Math.max(5, Math.round(p * 0.08 / 5) * 5);
    amt = Math.min(Math.floor(amt), maxBid);
    if (amt <= high) return { type: 'pass' };
    return { type: 'bid', amount: amt };
  }

  // Ways to raise cash in debt: [{a, raise, loss}]
  function raiseOptions(c) {
    var s = c.s, E = Eng(), out = [], monos = myMonos(c), near = c.end.near, props;
    try { props = E.propsOf(s, c.pid) || []; } catch (e) { props = []; }
    for (var k = 0; k < props.length; k++) {
      var i = +props[k], pr = propOf(s, i);
      if (!pr) continue;
      var L = c.nOpp * c.H * LAND[i] / 100, h = pr.houses || 0;
      if (h > 0) {
        if (okOf(E.canSell(s, c.pid, i))) {
          var rent = sp(i).rent, below = h - 1 === 0 ? rent[0] * 2 : rent[h - 1];
          var raise = Math.floor(buildCostOf(i) / 2);
          out.push({ a: { type: 'sell', idx: i }, raise: raise, loss: L * (rent[h] - below) + raise });
        }
      } else if (!pr.mortgaged && okOf(E.canMortgage(s, c.pid, i))) {
        var m = mortVal(i), g = grpOf(i);
        var loss = L * rentNow(c, i) + (near ? 0 : 0.1 * m) + ((monos[g] && !near) ? 0.3 * m : 0);
        out.push({ a: { type: 'mortgage', idx: i }, raise: m, loss: loss });
      }
    }
    return out;
  }

  function pickRaise(opts, need) {
    if (!opts.length) return null;
    var cover = null, k;
    for (k = 0; k < opts.length; k++) if (opts[k].raise >= need && (!cover || opts[k].loss < cover.loss)) cover = opts[k];
    var sorted = opts.slice().sort(function (a, b) { return a.loss / Math.max(1, a.raise) - b.loss / Math.max(1, b.raise); });
    var acc = 0, accLoss = 0;
    for (k = 0; k < sorted.length; k++) { acc += sorted[k].raise; accLoss += sorted[k].loss; if (acc >= need) break; }
    if (cover && (cover.loss <= accLoss || acc < need)) return cover.a;
    return sorted[0].a;
  }

  function decideDebt(c) {
    var d = c.s.debt, cash = c.me.cash;
    if (!d) return null;
    if (cash >= d.amount) return { type: 'payDebt' };
    var lv;
    try { lv = Eng().liquidValue(c.s, c.pid); } catch (e) { lv = Infinity; }
    if (typeof lv === 'number' && lv < d.amount) return { type: 'bankrupt' };
    return pickRaise(raiseOptions(c), d.amount - cash) || { type: 'bankrupt' };
  }

  // Building, unmortgaging and the mortgaging that funds them (preRoll / postRoll).
  function decideManage(c) {
    var E = Eng(), cash = c.me.cash, R = reserve(c), near = c.end.near;
    var junk = junkList(c, null), jv = near ? 0 : 0.8 * junk.total;
    var spare = function (cost) { return cash - cost + jv; };            // cash left counting cheap mortgages
    var fundable = function (cost) { return !near && junk.length && cash + junk.total >= cost + 25 && spare(cost) >= R; };

    // 1. Lift mortgages inside my completed sets (lets me build there).
    var mm = near ? [] : monoMortgaged(c);
    if (mm.length) {
      var x = mm[0], uc = unmortCost(x);
      if (cash >= uc + 25 && spare(uc) >= R) {
        if (okOf(E.canUnmortgage(c.s, c.pid, x))) return { type: 'unmortgage', idx: x };
      } else if (cash < uc + 25 && fundable(uc)) {
        return { type: 'mortgage', idx: junk[0].idx };
      }
    }

    // 2. Houses toward 3 on every completed set (best return first), then 4 / hotels when rich.
    var opts = buildOptions(c), firstT0 = null, k;
    for (k = 0; k < opts.length; k++) {
      var b = opts[k];
      if (b.tier === 0) {
        if (!firstT0) firstT0 = b;
        if (b.now && cash >= b.cost + 25 && spare(b.cost) >= (near ? R * 1.2 : R)) return { type: 'build', idx: b.idx };
      } else if (b.now && cash - b.cost >= R * (near ? 1.6 : 1.3) + 100) {
        return { type: 'build', idx: b.idx };
      }
    }
    if (firstT0 && cash < firstT0.cost + 25 && fundable(firstT0.cost)) return { type: 'mortgage', idx: junk[0].idx };

    // 3. Lift other mortgages when comfortably rich (never while sets still need houses).
    if (!near && !firstT0 && !mm.length) {
      var best = null, bestV = -1;
      for (var q = 0; q < Dat().OWNABLE.length; q++) {
        var i = Dat().OWNABLE[q];
        if (c.owner[i] !== c.pid || !isMort(c.s, i)) continue;
        var g = grpOf(i), v = priceOf(i) * (g === 'rail' ? 1.3 : g === 'util' ? 0.6 : 1);
        if (v > bestV) { bestV = v; best = i; }
      }
      if (best !== null) {
        var cost = unmortCost(best);
        if (cash - cost >= R * 1.5 + 150 && okOf(E.canUnmortgage(c.s, c.pid, best))) return { type: 'unmortgage', idx: best };
      }
    }
    return null;
  }

  function landCost(c, pos) {
    var space = sp(pos), o;
    if (space.type === 'tax') return space.amount || 0;
    if (space.type === 'parking') return -(((c.s.options || {}).freeParking && c.s.pot) || 0);
    if (space.type === 'street' || space.type === 'rail' || space.type === 'util') {
      o = c.owner[pos];
      if (!o) return -15;                 // a chance to buy
      if (o === c.pid) return 0;
      return rentNow(c, pos);
    }
    return 0;
  }

  function wantsToLeaveJail(c) {
    if (c.end.near) return false;
    if (c.unowned >= 7) return true;
    var exp = 0;
    for (var d = 2; d <= 12; d++) exp += P2D6[d] * landCost(c, 10 + d);
    return exp < 30 && maxThreat(c) < 400;
  }

  function jailAction(c) {
    var me = c.me, hasCard = (me.jailCards || []).length > 0;
    if (wantsToLeaveJail(c)) {
      if (hasCard && has(c, 'useJailCard')) return { type: 'useJailCard' };
      if (me.cash >= 50 + Math.min(reserve(c), 150) && has(c, 'payJail')) return { type: 'payJail' };
    }
    if (has(c, 'roll')) return { type: 'roll' };
    if (hasCard && has(c, 'useJailCard')) return { type: 'useJailCard' };
    if (has(c, 'payJail')) return { type: 'payJail' };
    return { type: 'roll' };
  }

  function think(c) {
    var s = c.s;
    if (s.trade) {
      if (s.trade.to === c.pid) return { type: 'respondTrade', accept: reviewTrade(s, s.trade, c.pid) };
      if (s.trade.from === c.pid) return { type: 'cancelTrade' };
      return null;
    }
    var m;
    switch (s.phase) {
      case 'auction': return decideAuction(c);
      case 'debt': return decideDebt(c);
      case 'buy': return decideBuy(c);
      case 'preRoll':
        m = maybePropose(c) || decideManage(c);
        if (m) return m;
        return c.me.inJail ? jailAction(c) : { type: 'roll' };
      case 'postRoll':
        m = decideManage(c);
        if (m) return m;
        return s.canRollAgain ? { type: 'roll' } : { type: 'endTurn' };
    }
    return null;
  }

  // ---------------------------------------------------------------- safety net
  function hostView(state) { return typeof state.rng === 'number' && !!state.decks; }

  function works(state, pid, a, legal) {
    if (!a || typeof a.type !== 'string') return false;
    var E = Eng();
    if (hostView(state)) {
      try { var r = E.applyAction(state, pid, a); return !!(r && r.ok); } catch (e) { return false; }
    }
    // Remote view (no rng/decks): cannot simulate dice, so check legality structurally.
    if (legal.indexOf(a.type) < 0) return false;
    try {
      var me = findPlayer(state, pid);
      switch (a.type) {
        case 'build': return okOf(E.canBuild(state, pid, a.idx));
        case 'sell': return okOf(E.canSell(state, pid, a.idx));
        case 'mortgage': return okOf(E.canMortgage(state, pid, a.idx));
        case 'unmortgage': return okOf(E.canUnmortgage(state, pid, a.idx));
        case 'bid': return !!state.auction && !!me && a.amount === Math.floor(a.amount) && a.amount > (state.auction.high || 0) && a.amount <= me.cash;
        case 'payDebt': return !!state.debt && !!me && me.cash >= state.debt.amount;
        case 'proposeTrade': return okOf(E.validateTrade(state, { from: pid, to: a.to, give: a.give, get: a.get }));
        default: return true;
      }
    } catch (e) { return false; }
  }

  function fallbacks(state, pid) {
    var out = [], t = state.trade, k;
    if (t && t.to === pid) out.push({ type: 'respondTrade', accept: false });
    if (t && t.from === pid) out.push({ type: 'cancelTrade' });
    switch (state.phase) {
      case 'auction': out.push({ type: 'pass' }); break;
      case 'debt': out.push({ type: 'payDebt' }); break;
      case 'buy': out.push({ type: 'auction' }, { type: 'buy' }); break;
      case 'preRoll': out.push({ type: 'roll' }, { type: 'useJailCard' }, { type: 'payJail' }); break;
      case 'postRoll': out.push({ type: 'roll' }, { type: 'endTurn' }); break;
    }
    out.push({ type: 'endTurn' }, { type: 'roll' }, { type: 'pass' }, { type: 'auction' }, { type: 'payDebt' },
             { type: 'respondTrade', accept: false }, { type: 'cancelTrade' }, { type: 'useJailCard' }, { type: 'payJail' }, { type: 'buy' });
    if (state.phase === 'debt') {
      var props = [];
      try { props = Eng().propsOf(state, pid) || []; } catch (e) { props = []; }
      for (k = 0; k < props.length; k++) out.push({ type: 'sell', idx: +props[k] });
      for (k = 0; k < props.length; k++) out.push({ type: 'mortgage', idx: +props[k] });
      out.push({ type: 'bankrupt' });
    }
    return out;
  }

  function ensureSafe(state, pid, action, legal) {
    if (works(state, pid, action, legal)) return action;
    var fb = fallbacks(state, pid);
    for (var k = 0; k < fb.length; k++) if (works(state, pid, fb[k], legal)) return fb[k];
    return null;
  }

  // ---------------------------------------------------------------- public API
  function decide(state, pid) {
    var E = Eng();
    if (!state || !E || state.phase === 'gameOver') return null;
    var who;
    try { who = E.whoMustAct(state); } catch (e) { return null; }
    if (!who || who !== pid) return null;
    var legal = [];
    try { legal = E.legal(state, pid) || []; } catch (e) { legal = []; }
    var c = null, action = null;
    try {
      c = makeCtx(state, pid, legal);
      if (!c.me) return null;
      c.memo = memoFor(state, pid);
      action = think(c);
    } catch (e) {
      action = null;
    }
    var chosen = ensureSafe(state, pid, action, legal);
    if (chosen && c && c.memo) {
      var b = c.memo.bot;
      if (chosen.type === 'endTurn' && b.endTurnSeq !== state.seq) { b.turns++; b.endTurnSeq = state.seq; }
      if (chosen === action && chosen.type === 'proposeTrade' && c.proposalSig) {
        c.memo.rec.tried.set(c.proposalSig, true);
        b.lastPropose = b.turns;
      }
    }
    return chosen;
  }

  CHI.AI = {
    decide: decide,
    reviewTrade: reviewTrade,
    // exposed for tests / debugging only
    _internals: {
      reserve: function (state, pid) { return reserveFor(makeCtx(state, pid, []), pid); },
      acquireInfo: function (state, pid, idx) { return acquireInfo(makeCtx(state, pid, []), idx); },
      tradeEval: function (state, offer, pid) { var c = makeCtx(state, pid, []); return tradeEval(c, offer, pid); },
      endInfo: endInfo,
      resetMemory: function () { if (GAMES) GAMES.clear(); }
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.AI;
})(typeof window !== 'undefined' ? window : globalThis);
