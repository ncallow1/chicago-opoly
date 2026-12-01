/* Chicago-opoly — computer players (CHI.AI). One difficulty level.
 *
 *   CHI.AI.decide(state, pid)             -> one legal action when Engine.whoMustAct(state) === pid, else null
 *   CHI.AI.decideIdle(state, pid)         -> same contract; conservative stand-in for an idle online human
 *   CHI.AI.reviewTrade(state, offer, pid) -> bool: should pid accept this offer?
 *
 * Works on host states and on decoded remote views (no rng/decks), never mutates its input and is a
 * plain script that also loads in Node (require data.js, engine.js, then ai.js). Every action returned
 * has been checked with Engine.applyAction; when the preferred move does not apply, a fixed never-stall
 * list is tried (respondTrade false / cancelTrade, pass, auction, roll, endTurn, payDebt, raising cash,
 * and bankrupt only as the very last resort), so a computer seat can never stall the game.
 *
 * Strategy (decide)
 *   - Cash reserve scaled to the dearest rents opponents can charge right now.
 *   - Buys most lots early; prizes set completions / blocks, orange, red, light blue, transit.
 *     Declines (-> auction) when cash would fall under the reserve, unless the lot is strategic.
 *   - Auctions: bids up to a valuation (~price; more when it completes or blocks a set),
 *     capped by the cash it holds above a reserve floor.
 *   - Debt: raises what is needed choosing the cheapest loss first (mortgage low-earning lots,
 *     then sell houses, then mortgage set lots), then pays. Bankrupt only when even full
 *     liquidation (Engine.liquidValue) cannot cover the debt.
 *   - Builds evenly toward 3 houses on completed sets (best rent-per-dollar first) while above the
 *     reserve, then 4 houses / hotels when comfortably rich; lifts mortgages when rich.
 *   - Jail: leaves early while property is still for sale, stays when the board is dangerous.
 *   - Trades (see the trade model below): accepts only clearly favourable deals; a lot that completes
 *     the partner's colour set goes only at a premium (never head-to-head, and dearer for humans).
 *     Proposes at most one deal per 8 of its own turns — to humans only deals that complete one of its
 *     sets, to computer partners also consolidating ones — and never repeats an offer (module memo).
 *   - House rules: near a round/time limit it stops long-term spending (no unmortgaging, no
 *     mortgaging to invest, no paying out of jail, bids capped at price, no proposals). The Free
 *     Parking pot counts as a bonus square when judging whether to leave jail.
 *
 * Trade model
 *   Each active player's position W = cash + lot values + expected rent flows over a horizon of
 *   min(15, rounds/time left) rounds: a completed colour set (at 3 houses, 75% realism, scaled by how
 *   well its owner can afford to build) moves that much rent per round from every other active player
 *   to its owner; n-1 lots of a set count as an option (15-35% if the last lot is still for sale,
 *   fewer players = more; 12% if an opponent holds it); transit lines and utilities flow by count.
 *   A player judges a trade by
 *     obj = dW(self) - sum over opponents q of w(q) * dW(q)
 *   with w = 1 head-to-head (zero-sum) and 1/(number of opponents) otherwise; a computer player weighs a
 *   human partner at >= 0.75 and a partner who leads the table by 25%+ at +0.3.
 *
 * Idle stand-in (decideIdle): never proposes, always rejects incoming offers, passes in auctions unless
 *   the lot completes a set for pid and the bid stays <= price, buys only if cash stays >= the reserve,
 *   never builds / unmortgages / mortgages except to settle a debt (each idle action is applied ~60 s
 *   apart, so optional moves would only stretch the absent player's turn); jail and debt like decide().
 *
 * Module memory: per game (keyed by the seats) an own-turn counter per computer seat and the
 * signatures of the trade offers already made.
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};
  if ((!CHI.DATA || !CHI.Engine) && typeof module !== 'undefined' && module.exports && typeof require === 'function') {
    // Node / CommonJS (tests, server functions): load the board data and the engine next to this file.
    try { if (!CHI.DATA) require('./data.js'); } catch (e) { /* decide() then returns null */ }
    try { if (!CHI.Engine) require('./engine.js'); } catch (e) { /* decide() then returns null */ }
  }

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
  var P2D6 = [0, 0, 1 / 36, 2 / 36, 3 / 36, 4 / 36, 5 / 36, 6 / 36, 5 / 36, 4 / 36, 3 / 36, 2 / 36, 1 / 36];
  var JAIL_CARD_VALUE = 35;
  var PROPOSE_EVERY = 8;          // own turns between trade proposals
  // Trade model (see header).
  var RHO = 0.75, H_MAX = 15, PHI_HELD = 0.12, HUMAN_W = 0.75, LEADER_W = 0.3;

  // ---------------------------------------------------------------- small helpers
  var hasOwn = Object.prototype.hasOwnProperty;
  function Eng() { return CHI.Engine; }
  function Dat() { return CHI.DATA; }
  function okOf(r) { return r === true || !!(r && r.ok); }
  function clamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }
  function num(a, b) { return a - b; }
  function sp(i) { return Dat().SPACES[i] || {}; }
  function priceOf(i) { return sp(i).price || 0; }
  function grpOf(i) { return sp(i).group; }
  function members(g) { return Dat().GROUPS[g].members; }
  function isStreetGroup(g) { return !!g && g !== 'rail' && g !== 'util' && !!Dat().GROUPS[g]; }
  function houseCostOf(g) { return Dat().GROUPS[g].houseCost || 0; }
  function groupSum(g) { var m = members(g), s = 0; for (var k = 0; k < m.length; k++) s += priceOf(m[k]); return s; }
  function propOf(state, i) { var P = state.props || {}; return P[i] || P[String(i)] || null; }
  function isMort(state, i) { var p = propOf(state, i); return !!(p && p.mortgaged); }
  function housesOf(state, i) { var p = propOf(state, i); return (p && p.houses) || 0; }
  function findPlayer(state, pid) {
    var ps = state.players || [];
    for (var k = 0; k < ps.length; k++) if (ps[k] && ps[k].id === pid) return ps[k];
    return null;
  }
  function has(c, type) { return c.legal.indexOf(type) >= 0; }
  function toIdxList(a) { var out = []; if (!Array.isArray(a)) return out; for (var k = 0; k < a.length; k++) out.push(+a[k]); return out; }
  function intOf(x) { var n = Math.floor(+x || 0); return n > 0 ? n : 0; }
  function engNum(fn, i, dflt) {
    try { var E = Eng(); if (E && E[fn]) { var v = E[fn](i); if (typeof v === 'number' && isFinite(v)) return v; } } catch (e) { /* fall through */ }
    return dflt;
  }
  function mortVal(i) { return engNum('mortgageValue', i, priceOf(i) / 2); }
  function unmortCost(i) { return engNum('unmortgageCost', i, Math.round(mortVal(i) * 1.1)); }
  function tradeFee(i) { return Math.round(mortVal(i) * 0.1); }
  function buildCostOf(i) { return engNum('buildCost', i, houseCostOf(grpOf(i))); }
  function anyHouses(state, g) { var m = members(g); for (var k = 0; k < m.length; k++) if (housesOf(state, m[k]) > 0) return true; return false; }
  function streetRent(i, h) { var r = sp(i).rent; if (!r) return 0; return h <= 0 ? r[0] * 2 : r[Math.min(h, 5)]; }

  // ---------------------------------------------------------------- per-game memory
  // Keyed by the seats and options; a game whose seq runs backwards is treated as a new game.
  var GAMES = (typeof Map === 'function') ? new Map() : null;
  function gameKey(state) {
    var s = '', ps = state.players || [];
    for (var k = 0; k < ps.length; k++) {
      var p = ps[k] || {};
      s += p.id + ':' + p.name + ':' + p.token + ':' + p.color + ':' + (p.isBot ? 1 : 0) + ';';
    }
    var o = state.options || {};
    return s + '$' + (o.startCash || '') + '/' + (o.roundLimit || 0) + '/' + (o.freeParking ? 1 : 0) + '/' + (o.timeLimitMin || 0);
  }
  function memoFor(state, pid) {
    if (!GAMES) return null;
    var key = gameKey(state), seq = +state.seq || 0, rec = GAMES.get(key);
    if (!rec || seq + 50 < rec.seq) {
      if (!rec && GAMES.size >= 64) GAMES.delete(GAMES.keys().next().value);
      rec = { seq: seq, bots: {}, tried: new Map() };
      GAMES.set(key, rec);
    }
    if (seq > rec.seq) rec.seq = seq;
    var b = rec.bots[pid];
    // lastPropose 0: the first proposal comes after 8 own turns (nothing is tradeable before that anyway)
    if (!b) b = rec.bots[pid] = { turns: 0, lastPropose: 0, endTurnSeq: -1, noOfferTurn: -1 };
    return { rec: rec, bot: b };
  }

  // ---------------------------------------------------------------- game-length awareness
  function endInfo(state) {
    var o = state.options || {}, roundsLeft = Infinity, minsLeft = Infinity;
    if (o.roundLimit > 0 && typeof state.round === 'number') roundsLeft = Math.max(1, o.roundLimit - state.round + 1);
    if (typeof o.endsAt === 'number' && isFinite(o.endsAt) && o.endsAt > 0) minsLeft = (o.endsAt - Date.now()) / 60000;
    var horizon = Math.min(roundsLeft, minsLeft / 1.5);
    return { roundsLeft: roundsLeft, minsLeft: minsLeft, horizon: horizon, near: roundsLeft <= 3 || minsLeft <= 4 };
  }

  // ---------------------------------------------------------------- decision context
  function makeCtx(state, pid, legal) {
    var D = Dat(), c = { s: state, pid: pid, me: findPlayer(state, pid), legal: legal || [], owner: {}, rentC: {}, resv: {} };
    var ps = state.players || [], act = 0, k, unowned = 0;
    for (k = 0; k < ps.length; k++) if (ps[k] && !ps[k].bankrupt) act++;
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
    for (var g in G) if (hasOwn.call(G, g) && isStreetGroup(g) && ownsAll(c, g, c.pid)) out[g] = true;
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
    for (k in s) if (hasOwn.call(s, k)) r[k] = s[k];
    r.players = (s.players || []).map(function (p) {
      if (!p || p.id !== c.pid) return p;
      var q = {};
      for (var j in p) if (hasOwn.call(p, j)) q[j] = p[j];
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
      if (!hasOwn.call(monos, g)) continue;
      var m = members(g);
      for (var k = 0; k < m.length; k++) {
        var i = m[k], h = housesOf(c.s, i);
        if (h >= 5) continue;
        var now = okOf(E.canBuild(c.s, c.pid, i));
        if (!now && !okOf(E.canBuild(richState(c), c.pid, i))) continue;
        var cost = buildCostOf(i);
        out.push({ idx: i, h: h, g: g, cost: cost, now: now, tier: h < 3 ? 0 : 1,
                   roi: (streetRent(i, h + 1) - streetRent(i, h)) * LAND[i] / 100 / Math.max(1, cost) });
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
      if (!hasOwn.call(monos, g)) continue;
      var m = members(g);
      for (var k = 0; k < m.length; k++) if (isMort(c.s, m[k])) out.push(m[k]);
    }
    out.sort(function (a, b) { return (GQ[grpOf(b)] - GQ[grpOf(a)]) || (unmortCost(a) - unmortCost(b)); });
    return out;
  }

  // ---------------------------------------------------------------- property valuation
  // How much pid would pay for lot idx (used for buying and bidding).
  function acquireInfo(c, idx) {
    var g = grpOf(idx), m = members(g), mine = 0, opp = {}, nOppOwners = 0, maxOpp = 0, k, o;
    for (k = 0; k < m.length; k++) {
      var j = m[k];
      if (j === idx) continue;
      o = c.owner[j];
      if (o === c.pid) mine++;
      else if (o) opp[o] = (opp[o] || 0) + 1;
    }
    for (o in opp) { if (!hasOwn.call(opp, o)) continue; nOppOwners++; if (opp[o] > maxOpp) maxOpp = opp[o]; }
    var p = priceOf(idx), mult = BUYPREF[g] || 1, completes = mine === m.length - 1, blocks = false;
    if (isStreetGroup(g)) {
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
    var strategic = isStreetGroup(g) ? (completes || blocks) : blocks;
    return { value: p * mult, completes: completes, blocks: blocks, strategic: strategic, g: g };
  }

  // ---------------------------------------------------------------- trade model
  var R3 = null;   // expected rent per opponent-round of a colour set at 3 houses
  function r3(g) {
    if (!R3) {
      var G = Dat().GROUPS, out = {};
      for (var h in G) {
        if (!hasOwn.call(G, h) || !isStreetGroup(h)) continue;
        var m = G[h].members, v = 0;
        for (var k = 0; k < m.length; k++) v += streetRent(m[k], 3) * LAND[m[k]] / 100;
        out[h] = v;
      }
      R3 = out;
    }
    return R3[g] || 0;
  }

  // Per-context trade data: active players, net worths, the table leader, cached group values.
  function tmodel(c) {
    if (c.tm) return c.tm;
    var s = c.s, ps = s.players || [], act = [], info = {}, nw = {}, k, best = -Infinity, second = -Infinity, bestId = null;
    for (k = 0; k < ps.length; k++) if (ps[k] && !ps[k].bankrupt) { act.push(ps[k].id); info[ps[k].id] = ps[k]; }
    for (k = 0; k < act.length; k++) {
      var w;
      try { w = +Eng().netWorth(s, act[k]); } catch (e) { w = NaN; }
      if (!isFinite(w)) w = +info[act[k]].cash || 0;
      nw[act[k]] = w;
      if (w > best) { second = best; best = w; bestId = act[k]; } else if (w > second) second = w;
    }
    c.tm = { act: act, p: info, nw: nw, nOpp: Math.max(1, act.length - 1),
             sc: clamp(c.end.horizon, 1, H_MAX) * RHO,
             phiFree: clamp(0.1 + 0.5 / Math.max(1, act.length), 0.15, 0.35),   // chance to land on / win the last lot
             leader: (act.length > 2 && best > 1.25 * Math.max(second, 1)) ? bestId : null, gv: {} };
    return c.tm;
  }

  // Weight `who` gives to opponent q's gains (cp: q is the trade partner).
  function weight(t, who, q, cp) {
    if (t.act.length <= 2) return 1;
    var w = 1 / t.nOpp;
    if (cp) {
      var a = t.p[who], b = t.p[q];
      if (a && a.isBot && b && !b.isBot) w = Math.max(w, HUMAN_W);
      if (q === t.leader) w = Math.min(1, w + LEADER_W);
    }
    return w;
  }

  // How well the owner can afford to build a fresh set to 3 houses (0.35 .. 1).
  function devFactor(s, g, lots, cash) {
    var need = 3 * members(g).length * houseCostOf(g);
    for (var k = 0; k < lots.length; k++) if (isMort(s, lots[k])) need += unmortCost(lots[k]);
    return 0.35 + 0.65 * clamp((cash - 100) / Math.max(1, need), 0, 1);
  }

  // Contribution of colour group g to every active player's W under ownership own(i) and cash cashOf(pid).
  function groupVals(c, g, own, cashOf) {
    var t = tmodel(c), s = c.s, D = Dat(), m = members(g), out = {}, cnt = {}, lots = {}, free = 0, k, i, o;
    for (k = 0; k < t.act.length; k++) out[t.act[k]] = 0;
    for (k = 0; k < m.length; k++) {
      i = m[k];
      o = own(i);
      if (!o) { free++; continue; }
      if (!hasOwn.call(out, o)) continue;
      cnt[o] = (cnt[o] || 0) + 1;
      (lots[o] || (lots[o] = [])).push(i);
      out[o] += isMort(s, i) ? priceOf(i) / 2 : priceOf(i);
    }
    for (o in cnt) {
      if (!hasOwn.call(cnt, o)) continue;
      var per = 0, n = cnt[o], L = lots[o];
      if (isStreetGroup(g)) {
        if (n === m.length) per = r3(g) * devFactor(s, g, L, cashOf(o));
        else if (n === m.length - 1) per = r3(g) * (free ? t.phiFree : PHI_HELD);
      } else if (g === 'rail') {
        for (k = 0; k < L.length; k++) per += LAND[L[k]] / 100 * D.RAIL_RENT[Math.min(n, D.RAIL_RENT.length) - 1];
      } else if (g === 'util') {
        for (k = 0; k < L.length; k++) per += LAND[L[k]] / 100 * 7 * D.UTIL_MULT[Math.min(n, D.UTIL_MULT.length) - 1];
      }
      if (!(per > 0)) continue;
      per *= t.sc;
      for (k = 0; k < t.act.length; k++) out[t.act[k]] += (t.act[k] === o) ? per * t.nOpp : -per;
    }
    return out;
  }

  function sideOf(offer, pid) {
    if (offer.to === pid) return { other: offer.from };
    if (offer.from === pid) return { other: offer.to };
    return null;
  }

  // Colour sets pid would complete under ownership after(i) that it does not hold now.
  function completions(c, pid, after) {
    var out = [], G = Dat().GROUPS;
    for (var g in G) {
      if (!hasOwn.call(G, g) || !isStreetGroup(g) || ownsAll(c, g, pid)) continue;
      var m = G[g].members, all = true;
      for (var k = 0; k < m.length; k++) if (after(m[k]) !== pid) { all = false; break; }
      if (all) out.push(g);
    }
    return out;
  }

  // Evaluate an offer {from, to, give, get} from pid's side (pid = from or to).
  function tradeEval(c, offer, pid) {
    var sd = offer && sideOf(offer, pid);
    if (!sd) return null;
    var s = c.s, t = tmodel(c), from = offer.from, to = offer.to, pf = t.p[from], pt = t.p[to];
    if (!pf || !pt || from === to) return null;
    var give = offer.give || {}, get = offer.get || {};
    var gp = toIdxList(give.props), tp = toIdxList(get.props), moved = {}, groups = {}, k, i, bv, g;
    var gc = intOf(give.cash), tc = intOf(get.cash), jg = intOf(give.jailCards), jt = intOf(get.jailCards);
    var feeFrom = 0, feeTo = 0, size = gc + tc;
    var baseFrom = tc - gc + (jt - jg) * JAIL_CARD_VALUE, baseTo = gc - tc + (jg - jt) * JAIL_CARD_VALUE;
    for (k = 0; k < gp.length; k++) {
      i = gp[k]; g = grpOf(i);
      if (!g) return null;
      moved[i] = to; groups[g] = 1; size += priceOf(i);
      bv = isMort(s, i) ? priceOf(i) / 2 : priceOf(i);
      baseTo += bv; baseFrom -= bv;
      if (isMort(s, i)) feeTo += tradeFee(i);
    }
    for (k = 0; k < tp.length; k++) {
      i = tp[k]; g = grpOf(i);
      if (!g) return null;
      moved[i] = from; groups[g] = 1; size += priceOf(i);
      bv = isMort(s, i) ? priceOf(i) / 2 : priceOf(i);
      baseFrom += bv; baseTo -= bv;
      if (isMort(s, i)) feeFrom += tradeFee(i);
    }
    baseFrom -= feeFrom; baseTo -= feeTo;
    var cashAfter = {};
    cashAfter[from] = pf.cash - gc + tc - feeFrom;
    cashAfter[to] = pt.cash + gc - tc - feeTo;
    var dW = {};
    for (k = 0; k < t.act.length; k++) dW[t.act[k]] = 0;
    dW[from] += cashAfter[from] - pf.cash + (jt - jg) * JAIL_CARD_VALUE;
    dW[to] += cashAfter[to] - pt.cash + (jg - jt) * JAIL_CARD_VALUE;
    var own0 = function (x) { return c.owner[x] || null; };
    var own1 = function (x) { return hasOwn.call(moved, x) ? moved[x] : (c.owner[x] || null); };
    var cash0 = function (q) { return t.p[q] ? t.p[q].cash : 0; };
    var cash1 = function (q) { return hasOwn.call(cashAfter, q) ? cashAfter[q] : cash0(q); };
    for (g in groups) {
      if (!hasOwn.call(groups, g)) continue;
      var b = t.gv[g] || (t.gv[g] = groupVals(c, g, own0, cash0)), a = groupVals(c, g, own1, cash1);
      for (k = 0; k < t.act.length; k++) { var q = t.act[k]; dW[q] += a[q] - b[q]; }
    }
    var obj = function (who, cp) {
      var v = dW[who] || 0;
      for (var j = 0; j < t.act.length; j++) { var q2 = t.act[j]; if (q2 !== who) v -= weight(t, who, q2, q2 === cp) * dW[q2]; }
      return v;
    };
    var other = sd.other, mine = pid === from;
    return { gainMe: obj(pid, other), gainThem: obj(other, pid), dW: dW,
             completesMe: completions(c, pid, own1), completesThem: completions(c, other, own1),
             cashMe: cashAfter[pid], cashThem: cashAfter[other], paysCash: (mine ? gc : tc) > 0,
             baseMe: mine ? baseFrom : baseTo, size: size };
  }

  // Nothing left to buy and the game has dragged on: after 25 rounds when nobody holds a colour set
  // that matters (the cheap South Side set does not), after 150 rounds in any case — a stalemate.
  function stalled(c) {
    if (c.stall !== undefined) return c.stall;
    var res = false;
    if (c.unowned <= 3) {
      var rounds = typeof c.s.round === 'number' ? c.s.round : (c.memo ? c.memo.bot.turns : 0);
      if (rounds >= 150) res = true;
      else if (rounds >= 25) {
        res = true;
        var G = Dat().GROUPS, ps = c.s.players || [];
        for (var g in G) {
          if (!hasOwn.call(G, g) || !isStreetGroup(g) || GQ[g] < 0.9) continue;
          for (var k = 0; k < ps.length; k++) if (ps[k] && !ps[k].bankrupt && ownsAll(c, g, ps[k].id)) { res = false; break; }
          if (!res) break;
        }
      }
    }
    c.stall = res;
    return res;
  }

  // Handing the partner a colour set without completing one myself: never head-to-head, never cheaply.
  function handOverOk(c, ev) {
    if (!ev.completesThem.length || ev.completesMe.length) return true;
    if (tmodel(c).act.length <= 2 && !stalled(c)) return false;   // head-to-head a colour set decides the game
    var floor = 0;
    for (var k = 0; k < ev.completesThem.length; k++) floor += 0.5 * groupSum(ev.completesThem[k]);
    return ev.baseMe >= floor;
  }

  // The acceptance rule pid applies to an evaluated offer.
  function acceptable(c, ev, pid) {
    if (!ev || !(ev.cashMe >= 0) || !handOverOk(c, ev)) return false;
    var two = tmodel(c).act.length <= 2;
    var both = ev.completesThem.length > 0 && ev.completesMe.length > 0;
    var need = 15 + 0.05 * ev.size;
    if (two && both && stalled(c)) need = -(30 + 0.1 * ev.size);   // break a two-player deadlock
    if (ev.gainMe < need) return false;
    if (ev.paysCash && ev.cashMe < Math.min(reserveFor(c, pid) * 0.5, 150)) return false;
    return true;
  }

  // Structural validity of an offer (ownership, buildings, cash, cards) without relying on phase.
  function offerSane(state, offer) {
    var from = findPlayer(state, offer.from), to = findPlayer(state, offer.to);
    if (!from || !to || from.bankrupt || to.bankrupt || from.id === to.id) return false;
    var sides = [[offer.give || {}, from], [offer.get || {}, to]], items = 0;
    for (var q = 0; q < 2; q++) {
      var side = sides[q][0], who = sides[q][1], props = toIdxList(side.props), cash = +side.cash || 0, jc = +side.jailCards || 0;
      if (cash < 0 || cash !== Math.floor(cash) || cash > who.cash) return false;
      if (jc < 0 || jc > ((who.jailCards || []).length)) return false;
      items += cash + jc + props.length;
      for (var k = 0; k < props.length; k++) {
        var pr = propOf(state, props[k]);
        if (!pr || pr.owner !== who.id || !grpOf(props[k])) return false;
        if (isStreetGroup(grpOf(props[k])) && anyHouses(state, grpOf(props[k]))) return false;
      }
    }
    return items > 0;
  }

  function reviewTrade(state, offer, pid) {
    try {
      if (!state || !offer || offer.to !== pid || offer.from === pid) return false;
      if (!Eng() || !offerSane(state, offer)) return false;
      var c = makeCtx(state, pid, []);
      return acceptable(c, tradeEval(c, offer, pid), pid);
    } catch (e) {
      return false;
    }
  }

  // ---------------------------------------------------------------- proposals
  function sigOf(c, o, give, get) {
    return c.pid + '>' + o + '|' + give.slice().sort(num).join(',') + '/' + get.slice().sort(num).join(',');
  }

  // Price a package (my lots `give` + cash -> their lots `get`) so that the partner should accept;
  // null when no price works for both sides.
  function priceOffer(c, o, op, give, get) {
    var sig = sigOf(c, o, give, get);
    if (c.memo && c.memo.rec.tried.has(sig)) return null;
    var R = reserve(c), me = c.me;
    var maxPay = Math.floor((me.cash - Math.max(R * 0.6, 60)) / 10);       // $10 steps
    var maxAsk = Math.floor(Math.max(0, op.cash - 50) * 0.6 / 10);
    if (maxPay < -maxAsk) return null;
    var mk = function (tens) {
      var C = tens * 10;
      return { from: c.pid, to: o, give: { cash: C > 0 ? C : 0, props: give.slice(), jailCards: 0 },
               get: { cash: C < 0 ? -C : 0, props: get.slice(), jailCards: 0 } };
    };
    var minGain = function (e) { return 40 + 0.05 * e.size; };
    var lo = -maxAsk, hi = maxPay, mid, ev0 = tradeEval(c, mk(0), o);
    if (!ev0) return null;
    if (!op.isBot && ev0.completesMe.length) {
      // A human completes a set too: offer the most generous price at which I still clearly gain.
      var mineOk = function (tens) { var e = tradeEval(c, mk(tens), c.pid); return !!e && e.gainMe >= minGain(e); };
      if (!mineOk(lo)) return null;
      while (lo < hi) { mid = Math.ceil((lo + hi) / 2); if (mineOk(mid)) lo = mid; else hi = mid - 1; }
    } else {
      // Cheapest price the partner should accept: a computer player by its own rule, a human when the
      // deal leaves it a fair share by the same model.
      var theyOk = op.isBot
        ? function (tens) { return acceptable(c, tradeEval(c, mk(tens), o), o); }
        : function (tens) {
          var off = mk(tens), r = tradeEval(c, off, o), m = tradeEval(c, off, c.pid);
          return !!(r && m) && r.cashMe >= 0 && r.gainMe >= Math.max(30, 0.3 * m.gainMe);
        };
      if (!theyOk(hi)) return null;
      while (lo < hi) { mid = Math.floor((lo + hi) / 2); if (theyOk(mid)) hi = mid; else lo = mid + 1; }
    }
    var offer = mk(lo), evP = tradeEval(c, offer, c.pid);
    if (!evP || evP.gainMe < minGain(evP) || evP.cashMe < Math.min(R * 0.5, 150) || !handOverOk(c, evP)) return null;
    if (!offerSane(c.s, offer)) return null;
    return { to: o, give: offer.give, get: offer.get, gain: evP.gainMe, sig: sig };
  }

  // One offer that completes a colour set of mine, or (with a computer partner) brings it to n-1 when the
  // lots I lack are spread over several opponents. Packages: cash only, or cash + my share of a set h
  // that the partner would then complete or bring to n-1.
  function findProposal(c) {
    var s = c.s, G = Dat().GROUPS, t = tmodel(c), best = null, k, ow, g, h;
    var two = t.act.length <= 2;
    for (g in G) {
      if (!hasOwn.call(G, g) || !isStreetGroup(g) || anyHouses(s, g)) continue;
      var m = G[g].members, mine = 0, lack = [], free = 0, byOwner = {}, owners = [];
      for (k = 0; k < m.length; k++) {
        ow = c.owner[m[k]];
        if (ow === c.pid) mine++;
        else if (!ow) free++;
        else { lack.push(m[k]); if (!byOwner[ow]) { byOwner[ow] = []; owners.push(ow); } byOwner[ow].push(m[k]); }
      }
      if (!mine || free || !lack.length) continue;
      var targets = [];
      if (owners.length === 1) targets.push({ o: owners[0], want: lack });
      else if (lack.length === 2) {
        // consolidation (to n-1): only with computer partners — humans get offers that complete a set of mine
        for (k = 0; k < owners.length; k++) if (t.p[owners[k]] && t.p[owners[k]].isBot) targets.push({ o: owners[k], want: byOwner[owners[k]] });
      }
      for (var q = 0; q < targets.length; q++) {
        var o = targets[q].o, op = t.p[o];
        if (!op) continue;
        // Head-to-head a deal the other computer player accepts is one we should not make — unless stuck.
        if (op.isBot && two && !stalled(c)) continue;
        var packs = [[]];
        for (h in G) {
          if (!hasOwn.call(G, h) || h === g || !isStreetGroup(h) || anyHouses(s, h)) continue;
          var hm = G[h].members, theirs = 0, myH = [];
          for (k = 0; k < hm.length; k++) { ow = c.owner[hm[k]]; if (ow === o) theirs++; else if (ow === c.pid) myH.push(hm[k]); }
          if (theirs && myH.length && theirs + myH.length >= hm.length - 1) packs.push(myH);
        }
        for (k = 0; k < packs.length; k++) {
          var off = priceOffer(c, o, op, packs[k], targets[q].want);
          if (off && (!best || off.gain > best.gain)) best = off;
        }
      }
    }
    return best;
  }

  function maybePropose(c) {
    if (!c.memo || c.s.trade || c.end.near || !has(c, 'proposeTrade')) return null;
    var b = c.memo.bot;
    if (b.turns - b.lastPropose < PROPOSE_EVERY || b.noOfferTurn === b.turns) return null;
    var off = findProposal(c);
    if (!off) { b.noOfferTurn = b.turns; return null; }    // look again next turn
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

  function bidStep(a, p, high, pid) {
    var rivals = 0, bs = a.bidders || [];
    for (var k = 0; k < bs.length; k++) if (bs[k] !== pid) rivals++;
    if (rivals === 0) return high + 1;
    if (high === 0) return Math.max(1, Math.round(p * 0.4 / 5) * 5);
    return high + Math.max(5, Math.round(p * 0.08 / 5) * 5);
  }

  function decideAuction(c) {
    var a = c.s.auction;
    if (!a || a.highBidder === c.pid) return { type: 'pass' };
    var idx = a.idx, p = priceOf(idx), cash = c.me.cash, high = a.high || 0;
    var info = acquireInfo(c, idx), R = reserve(c);
    var floorCash = info.strategic ? R * 0.35 : R * 0.75;
    var limit = c.end.near ? p - 1 : info.value;          // near a limit any price below list raises net worth
    var maxBid = Math.floor(Math.min(limit, cash - floorCash));
    if (maxBid <= high) return { type: 'pass' };
    var amt = Math.min(Math.floor(bidStep(a, p, high, c.pid)), maxBid);
    if (amt <= high) return { type: 'pass' };
    return { type: 'bid', amount: amt };
  }

  // Ways to raise cash in debt: [{a, raise, loss}]
  function raiseOptions(c) {
    var s = c.s, E = Eng(), out = [], monos = myMonos(c), near = c.end.near, props;
    try { props = E.propsOf(s, c.pid) || []; } catch (e) { props = []; }
    var LF = c.nOpp * c.H / 100;                 // landings per LAND-% over the horizon
    for (var k = 0; k < props.length; k++) {
      var i = +props[k], pr = propOf(s, i);
      if (!pr) continue;
      var h = pr.houses || 0;
      if (h > 0) {
        if (!okOf(E.canSell(s, c.pid, i))) continue;
        var raise = Math.floor(buildCostOf(i) / 2), changes = null, loss = 0;
        if (typeof E.sellPreview === 'function') {
          try { var pv = E.sellPreview(s, c.pid, i); if (pv && pv.ok) { raise = +pv.refund || raise; changes = pv.changes; } } catch (e) { changes = null; }
        }
        if (!Array.isArray(changes) || !changes.length) changes = [{ idx: i, houses: h - 1 }];
        for (var j = 0; j < changes.length; j++) {
          var ci = +changes[j].idx;
          loss += LF * LAND[ci] * Math.max(0, streetRent(ci, housesOf(s, ci)) - streetRent(ci, changes[j].houses));
        }
        out.push({ a: { type: 'sell', idx: i }, raise: raise, loss: loss + raise });
      } else if (!pr.mortgaged && okOf(E.canMortgage(s, c.pid, i))) {
        var m = mortVal(i), g = grpOf(i);
        out.push({ a: { type: 'mortgage', idx: i }, raise: m,
                   loss: LF * LAND[i] * rentNow(c, i) + (near ? 0 : 0.1 * m) + ((monos[g] && !near) ? 0.3 * m : 0) });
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

  // House shortage (the bank is down to 0-1 houses) and I am rich: push my best colour set (fixed
  // priority by hotel rent, so the choice cannot flip-flop) to hotels — each hotel hands 4 houses back.
  // Build there when possible; otherwise sell one house from a weaker set of mine so that the next call
  // can build on the best one. Only the target is built on while the shortage lasts, so no sell/build loop.
  function hotelValue(g) { var m = members(g), v = 0; for (var k = 0; k < m.length; k++) v += streetRent(m[k], 5) * LAND[m[k]]; return v; }
  function shortagePlan(c) {
    var s = c.s, bank = s.bank || {}, E = Eng(), monos = myMonos(c), sets = [], k, i, g;
    if ((bank.houses | 0) > 1 || (bank.hotels | 0) < 1 || c.end.near) return null;
    if (c.me.cash < Math.max(2000, 3 * reserve(c))) return null;
    for (g in monos) if (hasOwn.call(monos, g)) sets.push(g);
    if (sets.length < 2) return null;
    sets.sort(function (a, b) { return (hotelValue(b) - hotelValue(a)) || (a < b ? -1 : 1); });
    var target = -1;
    for (k = 0; k < sets.length && target < 0; k++) {
      var m = members(sets[k]), done = true, mort = false;
      for (var j = 0; j < m.length; j++) { if (housesOf(s, m[j]) < 5) done = false; if (isMort(s, m[j])) mort = true; }
      if (!done && !mort) target = k;
    }
    if (target < 0) return null;
    var tm = members(sets[target]);
    for (k = 0; k < tm.length; k++) if (okOf(E.canBuild(s, c.pid, tm[k]))) return { type: 'build', idx: tm[k] };
    if ((bank.houses | 0) > 0) return null;      // the target cannot use a house right now (cash / evenness)
    for (k = sets.length - 1; k > target; k--) {
      var dm = members(sets[k]);
      for (i = 0; i < dm.length; i++) {
        var h = housesOf(s, dm[i]);
        if (h > 0 && h < 5 && okOf(E.canSell(s, c.pid, dm[i]))) return { type: 'sell', idx: dm[i] };
      }
    }
    return null;
  }

  // Building, unmortgaging and the mortgaging that funds them (preRoll / postRoll).
  function decideManage(c) {
    var E = Eng(), cash = c.me.cash, R = reserve(c), near = c.end.near;
    var sh = shortagePlan(c);
    if (sh) return sh;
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
      var best = null, bestV = -1, OWN = Dat().OWNABLE;
      for (var q = 0; q < OWN.length; q++) {
        var i = OWN[q];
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

  // ---------------------------------------------------------------- throwing the dice (power + spin)
  // The engine lets a throw lean a little: power 0..1 pulls the total low or high (best of two at the
  // extremes, about a third of the time), spin -1..1 makes doubles a little likelier or rarer. Exact
  // distributions for a soft, plain and hard throw are worked out once; the bot picks the throw whose
  // landing spots cost it least, with a small, state-seeded wobble so it isn't a perfect machine.
  var THROWS = (function () {
    var pulls = [0.12, 0.5, 0.88], out = [];
    pulls.forEach(function (pw) {
      var w = 0.35 * Math.abs(pw - 0.5) * 2, aim = 2 + 10 * pw, dist = [], t, a, b, c2, d;
      for (t = 0; t <= 12; t++) dist[t] = 0;
      for (a = 1; a <= 6; a++) for (b = 1; b <= 6; b++) {
        dist[a + b] += (1 - w) / 36;
        if (!w) continue;
        for (c2 = 1; c2 <= 6; c2++) for (d = 1; d <= 6; d++) {
          var keep = Math.abs(c2 + d - aim) < Math.abs(a + b - aim) ? c2 + d : a + b;
          dist[keep] += w / 1296;
        }
      }
      out.push({ power: pw, dist: dist });
    });
    return out;
  })();
  function spotCost(c, pos) {
    var space = sp(pos % 40);
    if (space.type === 'gotojail') return c.end.near ? 0 : 40;
    return landCost(c, pos % 40);
  }
  function withThrow(c, a) {
    if (!a || a.type !== 'roll') return a;
    var s = c.s, me = c.me, from = me.inJail ? 10 : (me.pos | 0);
    var wob = ((((s.seq | 0) * 2654435761) >>> 0) % 1000) / 1000;       // 0..1, fixed per state
    var best = null;
    THROWS.forEach(function (th) {
      var cost = 0;
      for (var t = 2; t <= 12; t++) cost += th.dist[t] * spotCost(c, from + t);
      if (!best || cost < best.cost - 0.5) best = { power: th.power, cost: cost };
    });
    var power = Math.max(0, Math.min(1, best.power + (wob - 0.5) * 0.16));
    var spin;
    if (me.inJail) spin = 1;                                           // doubles walk out of jail
    else if ((s.doublesCount | 0) >= 2) spin = -1;                     // a third double means jail
    else spin = 0.4 + wob * 0.5;
    return { type: 'roll', power: Math.round(power * 100) / 100, spin: Math.round(spin * 100) / 100 };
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

  function think(c) { return withThrow(c, think0(c)); }
  function think0(c) {
    var s = c.s, m;
    if (s.trade) {
      if (s.trade.to === c.pid) return { type: 'respondTrade', accept: reviewTrade(s, s.trade, c.pid) };
      if (s.trade.from === c.pid) return { type: 'cancelTrade' };
      return null;
    }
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

  // ---------------------------------------------------------------- idle stand-in
  function idleAuction(c) {
    var a = c.s.auction;
    if (!a || a.highBidder === c.pid) return { type: 'pass' };
    var idx = a.idx, g = grpOf(idx), m = g ? members(g) : [], high = a.high || 0, k;
    var completes = m.length > 1;
    for (k = 0; k < m.length; k++) if (m[k] !== idx && c.owner[m[k]] !== c.pid) completes = false;
    if (!completes) return { type: 'pass' };
    var p = priceOf(idx), cap = Math.floor(Math.min(p, c.me.cash - reserve(c) * 0.5));
    if (cap <= high) return { type: 'pass' };
    var amt = Math.min(Math.floor(bidStep(a, p, high, c.pid)), cap);
    return amt > high ? { type: 'bid', amount: amt } : { type: 'pass' };
  }

  function thinkIdle(c) { return withThrow(c, thinkIdle0(c)); }
  function thinkIdle0(c) {
    var s = c.s;
    if (s.trade) {
      if (s.trade.to === c.pid) return { type: 'respondTrade', accept: false };
      if (s.trade.from === c.pid) return { type: 'cancelTrade' };
      return null;
    }
    switch (s.phase) {
      case 'auction': return idleAuction(c);
      case 'debt': return decideDebt(c);
      case 'buy':
        return (s.pending && c.me.cash - priceOf(s.pending.idx) >= reserve(c)) ? { type: 'buy' } : { type: 'auction' };
      case 'preRoll': return c.me.inJail ? jailAction(c) : { type: 'roll' };
      case 'postRoll': return s.canRollAgain ? { type: 'roll' } : { type: 'endTurn' };
    }
    return null;
  }

  // ---------------------------------------------------------------- safety net
  function works(state, pid, a) {
    if (!a || typeof a !== 'object' || typeof a.type !== 'string') return false;
    try { var r = Eng().applyAction(state, pid, a); return !!(r && r.ok); } catch (e) { return false; }
  }

  // Never-stall list, safest first; bankrupt only at the very end.
  function fallbacks(state, pid) {
    var out = [], t = state.trade, k, props = [];
    if (t && t.to === pid) out.push({ type: 'respondTrade', accept: false });
    if (t && t.from === pid) out.push({ type: 'cancelTrade' });
    switch (state.phase) {
      case 'auction': out.push({ type: 'pass' }); break;
      case 'debt': out.push({ type: 'payDebt' }); break;
      case 'buy': out.push({ type: 'auction' }); break;
      case 'preRoll': out.push({ type: 'roll' }, { type: 'useJailCard' }, { type: 'payJail' }); break;
      case 'postRoll': out.push({ type: 'endTurn' }, { type: 'roll' }); break;
    }
    out.push({ type: 'pass' }, { type: 'respondTrade', accept: false }, { type: 'cancelTrade' }, { type: 'endTurn' },
             { type: 'roll' }, { type: 'auction' }, { type: 'payDebt' }, { type: 'useJailCard' }, { type: 'payJail' });
    if (state.phase === 'debt') {
      try { props = Eng().propsOf(state, pid) || []; } catch (e) { props = []; }
      for (k = 0; k < props.length; k++) out.push({ type: 'mortgage', idx: +props[k] });
      for (k = props.length - 1; k >= 0; k--) out.push({ type: 'sell', idx: +props[k] });
      out.push({ type: 'bankrupt' });
    }
    return out;
  }

  function ensureSafe(state, pid, action) {
    if (works(state, pid, action)) return action;
    var fb = fallbacks(state, pid);
    for (var k = 0; k < fb.length; k++) if (works(state, pid, fb[k])) return fb[k];
    return null;
  }

  // Shared front end: null unless pid must act now; otherwise a context (or null on a broken state).
  function setup(state, pid) {
    var E = Eng();
    if (!state || typeof state !== 'object' || !E || !Dat() || state.phase === 'gameOver') return null;
    var who;
    try { who = E.whoMustAct(state); } catch (e) { return null; }
    if (!who || who !== pid) return null;
    var legal = [];
    try { legal = E.legal(state, pid) || []; } catch (e) { legal = []; }
    var c = null;
    try { c = makeCtx(state, pid, legal); } catch (e) { c = null; }
    return { c: c && c.me ? c : null };
  }

  // ---------------------------------------------------------------- public API
  function decide(state, pid) {
    var su = setup(state, pid);
    if (!su) return null;
    var c = su.c, action = null;
    try {
      if (c) {
        c.memo = memoFor(state, pid);
        action = think(c);
      }
    } catch (e) {
      action = null;
    }
    var chosen = ensureSafe(state, pid, action);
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

  function decideIdle(state, pid) {
    var su = setup(state, pid);
    if (!su) return null;
    var action = null;
    try { if (su.c) action = thinkIdle(su.c); } catch (e) { action = null; }
    return ensureSafe(state, pid, action);
  }

  CHI.AI = {
    decide: decide,
    decideIdle: decideIdle,
    reviewTrade: reviewTrade,
    // exposed for tests / debugging only
    _internals: {
      reserve: function (state, pid) { return reserveFor(makeCtx(state, pid, []), pid); },
      acquireInfo: function (state, pid, idx) { return acquireInfo(makeCtx(state, pid, []), idx); },
      tradeEval: function (state, offer, pid) { var c = makeCtx(state, pid, []); return tradeEval(c, offer, pid); },
      findProposal: function (state, pid) {
        var c = makeCtx(state, pid, []);
        if (!c.me) return null;
        var p = findProposal(c);
        return p ? { type: 'proposeTrade', to: p.to, give: p.give, get: p.get } : null;
      },
      endInfo: endInfo,
      resetMemory: function () { if (GAMES) GAMES.clear(); }
    }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.AI;
})(typeof window !== 'undefined' ? window : globalThis);
