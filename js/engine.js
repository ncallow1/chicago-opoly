/* Chicago-opoly — rules engine (CHI.Engine).
 *
 * Pure functions over plain-JSON game states (shape: CONTRACT.md). applyAction() validates the action
 * against the INPUT state (read-only), then deep-clones it (cloneJSON: same result as
 * JSON.parse(JSON.stringify(state)), just faster) and applies the rules to the clone.
 * The input is never mutated. All randomness (dice, deck shuffles) comes from a mulberry32 PRNG whose
 * uint32 state lives in state.rng, so a game is fully reproducible from its seed + action list.
 * Every action is validated defensively (they arrive from untrusted network peers): a wrong player,
 * phase or parameter gives { ok:false, error:'<one clear sentence>' }; applyAction never throws.
 * Node / CommonJS: require('./engine.js') returns CHI.Engine (and loads ./data.js itself if needed);
 * no dependencies, so it runs unchanged in a server function.
 * Remote views: states without rng/decks (the net codec drops them) work with every read-only helper,
 * and read-only helpers never throw (malformed input -> neutral answer: [], null, 0, {ok:false}).
 * applyAction on such a view re-seeds rng randomly and rebuilds the decks (held jail cards excluded).
 *
 * EXTRA HELPERS (read-only, in addition to the contract):
 *   CHI.Engine.ACTIONS                      -> array of every action type string
 *   CHI.Engine.manageable(state, pid)       -> { build:[idx], sell:[idx], mortgage:[idx], unmortgage:[idx] }
 *                                              the properties on which that action would succeed right now
 *   CHI.Engine.tradeFees(state, offer)      -> { from: $, to: $ } — 10% interest each side would pay the bank on
 *                                              accepting, for the mortgaged properties it receives
 *   CHI.Engine.sellPreview(state, pid, idx) -> { ok:false, reason } | { ok:true, refund, changes:[{idx, houses}] }
 *                                              exactly what `sell` would do (handles the hotel/house-shortage rule)
 *   CHI.Engine.groupOf(idx)                 -> colour-group key in CHI.DATA.GROUPS, or null
 *   Extra event field: a `pay` event whose money went INTO the Free Parking pot carries `toPot: true`
 *   (the jackpot payout is `pot: true`, as in the contract). `gameOver` events carry
 *   `reason: 'bankruptcy'|'manual'|'time'|'rounds'`.
 *
 * RULE CHOICES (where the contract left room):
 *   - Selling a hotel when the bank has fewer than 4 houses: the hotel goes back to the bank and the
 *     colour set is broken down to the best EVEN configuration the bank's houses can support (other
 *     lots of the set are sold down too when needed); every building level removed refunds half its
 *     build cost. So selling is never refused for lack of houses.
 *   - Transit/utility counts include the owner's mortgaged lines (a mortgaged one collects nothing
 *     itself but still counts), consistent with "double rent even if another lot of the set is mortgaged".
 *   - Mortgaged property received through BANKRUPTCY carries no 10% fee (the fee applies to trades only).
 *   - A trade must contain at least one item; one-sided gifts/requests are allowed.
 *   - endGame is an admin action: accepted from ANY pid in any phase except gameOver (also while a trade
 *     is pending), so legal() lists 'endGame' for every pid. Computer players should ignore it.
 *   - rentFor() of a utility without diceTotal uses the last roll (state.dice), or 7 if there is none.
 *   - Third failed jail roll: jailTurns stays at 2 while the fine is raised in the debt phase; after the
 *     fine is paid the player leaves jail and moves by that roll (no extra roll).
 *   - Round limit: the game ends when the turn WOULD pass into round N+1 — normally on endTurn, and
 *     also if the last seat of the round goes bankrupt; state.round then stays at N.
 *   - Winner by net worth (endGame / round limit): highest net worth, ties -> most cash, then seat order.
 *   - useJailCard takes an optional `deck: 'chance'|'chest'` (default: the first card held).
 *   - Whole-number params (bid amount, idx, trade cash) also accept plain digit strings ("25"); a trade's
 *     property lists are de-duplicated and sorted. Unknown extra action fields are ignored.
 *   - A trade whose 10% interest a side could not pay is refused already when proposed (validateTrade),
 *     and again on accept (the contract's rule), so a pending offer is always acceptable.
 *   - The "nearest utility" re-roll replaces state.dice but never counts as doubles.
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};
  var D = CHI.DATA;
  if (!D && typeof module !== 'undefined' && module.exports && typeof require === 'function') {
    // Node / CommonJS (tests, server functions): load the board data next to this file if the caller didn't.
    try { var dataMod = require('./data.js'); D = CHI.DATA || dataMod; } catch (e) { /* reported below */ }
  }
  if (!D) throw new Error('engine.js needs js/data.js loaded first (CHI.DATA is missing).');

  // ------------------------------------------------------------------ static tables
  var SPACES = D.SPACES, GROUPS = D.GROUPS, RULES = D.RULES, CARDS = D.CARDS;
  var NSP = SPACES.length;
  var OWNABLE = D.OWNABLE.slice().sort(function (a, b) { return a - b; });
  var IS_OWNABLE = {};
  OWNABLE.forEach(function (i) { IS_OWNABLE[i] = true; });
  var DECKS = ['chance', 'chest'];
  var CARD_BY_ID = {}, CARD_DECK = {}, JAIL_FREE_ID = {};
  DECKS.forEach(function (deck) {
    CARDS[deck].forEach(function (c) {
      CARD_BY_ID[c.id] = c;
      CARD_DECK[c.id] = deck;
      if (c.fx && c.fx.type === 'jailFree') JAIL_FREE_ID[deck] = c.id;
    });
  });
  var DECK_LABEL = D.DECK_NAMES || { chance: 'Chance', chest: 'Community' };
  var GO_SALARY = RULES.goSalary, JAIL_FINE = RULES.jailFine, JAIL_IDX = RULES.jailIndex;
  var MAX_JAIL = RULES.maxJailTurns, INTEREST = RULES.mortgageInterest;
  var MAX_LOG = 80;
  var ACTIONS = ['roll', 'buy', 'auction', 'bid', 'pass', 'endTurn', 'payJail', 'useJailCard',
    'build', 'sell', 'mortgage', 'unmortgage', 'proposeTrade', 'respondTrade', 'cancelTrade',
    'payDebt', 'bankrupt', 'endGame', 'breakBill', 'tidyBills'];
  var END_REASONS = { manual: 1, time: 1, rounds: 1 };
  var MANAGE_PHASES = {
    build:      { preRoll: 1, postRoll: 1, buy: 1 },
    unmortgage: { preRoll: 1, postRoll: 1, buy: 1 },
    sell:       { preRoll: 1, postRoll: 1, buy: 1, debt: 1 },
    mortgage:   { preRoll: 1, postRoll: 1, buy: 1, debt: 1 }
  };
  var hasOwn = Object.prototype.hasOwnProperty;
  var DENOMS = (Array.isArray(RULES.bills) && RULES.bills.length) ? RULES.bills.slice() : [1, 5, 10, 20, 50, 100, 500];
  var NB = DENOMS.length;
  // what one bill of each size is broken into at the bank (same order as DENOMS)
  var BREAKS = { 5: [5, 0, 0, 0, 0, 0, 0], 10: [0, 2, 0, 0, 0, 0, 0], 20: [0, 0, 2, 0, 0, 0, 0],
    50: [0, 0, 1, 2, 0, 0, 0], 100: [0, 0, 0, 0, 2, 0, 0], 500: [0, 0, 0, 0, 0, 5, 0] };

  // ------------------------------------------------------------------ small utils
  function money(n) {
    var s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (n < 0 ? '-$' : '$') + s;
  }
  function listText(parts) {
    if (parts.length <= 1) return parts.join('');
    return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  // Whole number from a number or a plain digit string; null otherwise.
  function toInt(x) {
    var n = null;
    if (typeof x === 'number') n = x;
    else if (typeof x === 'string' && /^\s*-?\d{1,12}\s*$/.test(x)) n = parseInt(x, 10);
    if (n === null || !isFinite(n) || Math.floor(n) !== n || Math.abs(n) > 9007199254740991) return null;
    return n === 0 ? 0 : n; // no -0
  }
  function toIdx(x) {
    var n = toInt(x);
    return (n !== null && IS_OWNABLE[n] === true) ? n : null;
  }
  function isErr(v) { return typeof v === 'string'; }
  // Deep clone with JSON.parse(JSON.stringify(x)) semantics for plain data (own enumerable keys only,
  // undefined/functions dropped from objects and nulled in arrays, non-finite numbers -> null), ~3x faster.
  function cloneJSON(x) {
    if (x === null) return null;
    var t = typeof x;
    if (t === 'number') return isFinite(x) ? x : null;
    if (t === 'string' || t === 'boolean') return x;
    if (t !== 'object') return undefined;
    var v;
    if (Array.isArray(x)) {
      var a = new Array(x.length);
      for (var i = 0; i < x.length; i++) { v = cloneJSON(x[i]); a[i] = v === undefined ? null : v; }
      return a;
    }
    var o = {};
    for (var k in x) {
      if (!hasOwn.call(x, k)) continue;
      v = cloneJSON(x[k]);
      if (v !== undefined) o[k] = v;
    }
    return o;
  }
  function flag(x) { return x === true || x === 1 || x === 'true' || x === '1' || x === 'on'; }
  function cleanName(name, i) {
    var s = (typeof name === 'string' ? name : '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
    return s || ('Player ' + (i + 1));
  }

  // ------------------------------------------------------------------ PRNG (mulberry32, state in S.rng)
  function rand(S) {
    var a = ((S.rng >>> 0) + 0x6D2B79F5) >>> 0;
    S.rng = a;
    var t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function die(S) { return 1 + Math.floor(rand(S) * 6); }
  function shuffle(S, arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(rand(S) * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }
  function randomSeed() { return Math.floor(Math.random() * 4294967296) >>> 0; }

  // ------------------------------------------------------------------ paper money (bills)
  // A wallet is an array of bill counts in DENOMS order ([$1, $5, $10, $20, $50, $100, $500]). The engine keeps
  // every player's wallet adding up to their cash: money paid in arrives as the fewest bills, money paid out
  // without a hand-over (buying, building, fees) is counted out automatically, with change from the bank.
  function billsOk(b) {
    if (!Array.isArray(b) || b.length !== NB) return false;
    for (var k = 0; k < NB; k++) if (typeof b[k] !== 'number' || !(b[k] >= 0) || Math.floor(b[k]) !== b[k] || b[k] > 1e6) return false;
    return true;
  }
  function billsTotal(b) { var t = 0; for (var k = 0; k < NB; k++) t += (b[k] | 0) * DENOMS[k]; return t; }
  function billsFor(amount) {                 // fewest bills for an amount
    var out = [], left = Math.max(0, Math.round(amount) || 0);
    for (var k = NB - 1; k >= 0; k--) { out[k] = Math.floor(left / DENOMS[k]); left -= out[k] * DENOMS[k]; }
    return out;
  }
  function startWallet(cash) {
    var sb = RULES.startBills;
    if (billsOk(sb) && billsTotal(sb) === cash) return sb.slice();
    return billsFor(cash);
  }
  // A player's wallet as it stands (rebuilt from cash when missing or out of step, e.g. an older save).
  function walletOf(p) {
    var cash = cashOf(p);
    if (p && billsOk(p.bills) && billsTotal(p.bills) === cash) return p.bills.slice();
    return startWallet(Math.max(0, cash));
  }
  // Which bills to hand over for `amount` from wallet `have`: as close to exact as the wallet allows, with no
  // bill that isn't needed. null when the wallet holds less than the amount.
  function pickBills(have, amount) {
    if (!billsOk(have) || !(amount > 0)) return null;
    if (billsTotal(have) < amount) return null;
    var give = [], left = amount, k;
    for (k = NB - 1; k >= 0; k--) { give[k] = Math.min(have[k], Math.floor(left / DENOMS[k])); left -= give[k] * DENOMS[k]; }
    if (left > 0) {                          // no exact way: add the smallest bill still in the wallet (it covers the rest)
      for (k = 0; k < NB; k++) if (have[k] - give[k] > 0 && DENOMS[k] >= left) { give[k] += 1; break; }
      for (k = 0; k < NB; k++) {             // then drop the bills that are no longer needed, smallest first
        while (give[k] > 0 && billsTotal(give) - DENOMS[k] >= amount) give[k] -= 1;
      }
    }
    return give;
  }
  // Problem with handing over `give` for `amount` from wallet `have`, or null.
  function handProblem(have, give, amount) {
    if (!billsOk(give)) return 'Hand over bills as a list of counts: $1, $5, $10, $20, $50, $100, $500.';
    for (var k = 0; k < NB; k++) if (give[k] > have[k]) return "You don't have that many $" + DENOMS[k] + ' bills.';
    var t = billsTotal(give);
    if (t < amount) return 'That is only ' + money(t) + ' — you owe ' + money(amount) + '.';
    for (k = 0; k < NB; k++) if (give[k] > 0 && t - DENOMS[k] >= amount) return "You don't need to hand over that $" + DENOMS[k] + ' bill.';
    return null;
  }
  function addBills(a, b) { for (var k = 0; k < NB; k++) a[k] += b[k] | 0; return a; }
  function subBills(a, b) { for (var k = 0; k < NB; k++) a[k] -= b[k] | 0; return a; }
  // Bring every wallet back in line with cash after an action (paid-in money -> fewest bills; paid-out money ->
  // counted out of the wallet, change back from the bank).
  function syncBills(S) {
    S.players.forEach(function (p) {
      var cash = Math.max(0, cashOf(p));
      var b = billsOk(p.bills) ? p.bills.slice() : startWallet(cash);
      var diff = cash - billsTotal(b);
      if (diff > 0) addBills(b, billsFor(diff));
      else if (diff < 0) {
        var give = pickBills(b, -diff);
        if (give) { subBills(b, give); addBills(b, billsFor(billsTotal(give) + diff)); } else b = billsFor(cash);
      }
      p.bills = b;
    });
  }

  // ------------------------------------------------------------------ the dice, with a little skill
  // A roll may carry how hard the dice were thrown (power 0..1) and how much spin they got (spin -1..1). Both are
  // gentle nudges, never certainties: a hard throw leans toward high totals and a soft one toward low totals
  // (at the extremes, about a third of rolls get a second chance that lands closer to the aim), topspin makes
  // doubles a little likelier and backspin a little rarer (up to ~10% of rolls). A mid throw with no spin (or a
  // roll without them) is a plain fair roll and uses the PRNG exactly as before.
  var SKILL_PULL = 0.35, SPIN_PULL = 0.10;
  function skillOf(a) {
    var pw = a && typeof a.power === 'number' && isFinite(a.power) ? Math.max(0, Math.min(1, a.power)) : null;
    var sp = a && typeof a.spin === 'number' && isFinite(a.spin) ? Math.max(-1, Math.min(1, a.spin)) : null;
    if (pw === null && sp === null) return null;
    return { power: pw === null ? 0.5 : (Math.round(pw * 1000) / 1000) || 0, spin: sp === null ? 0 : (Math.round(sp * 1000) / 1000) || 0 };
  }
  function throwDice(S, sk) {
    var a = die(S), b = die(S);
    if (!sk) return [a, b];
    var w = Math.abs(sk.power - 0.5) * 2;
    if (w > 0 && rand(S) < SKILL_PULL * w) {
      var aim = 2 + 10 * sk.power, c = die(S), d = die(S);
      if (Math.abs(c + d - aim) < Math.abs(a + b - aim)) { a = c; b = d; }
    }
    var q = Math.abs(sk.spin);
    if (q > 0 && rand(S) < SPIN_PULL * q) {
      if (sk.spin > 0 && a !== b) b = a;                                 // topspin: the dice tumble together
      else if (sk.spin < 0 && a === b) b = b === 6 ? 5 : b + 1;          // backspin: one die skids on a pip
    }
    return [a, b];
  }

  // ------------------------------------------------------------------ read-only queries
  function findPlayer(s, pid) {
    if (typeof pid !== 'string' || !s || !Array.isArray(s.players)) return null;
    for (var i = 0; i < s.players.length; i++) if (s.players[i] && s.players[i].id === pid) return s.players[i];
    return null;
  }
  // A player's cash as a number (a malformed remote view could lack it).
  function cashOf(p) { return (p && typeof p.cash === 'number' && isFinite(p.cash)) ? p.cash : 0; }
  function seatOf(s, pid) {
    for (var i = 0; i < s.players.length; i++) if (s.players[i].id === pid) return i;
    return -1;
  }
  function curPlayer(s) { return (s && Array.isArray(s.players) && s.players[s.turn]) || null; }
  // Non-bankrupt players other than pid, in seat order starting after pid's seat.
  function activeOthers(s, pid) {
    var n = s.players.length, k = seatOf(s, pid), out = [];
    for (var j = 1; j < n; j++) {
      var q = s.players[((k + j) % n + n) % n];
      if (!q.bankrupt && q.id !== pid) out.push(q);
    }
    return out;
  }
  function groupOf(idx) {
    var i = toInt(idx), sp = i === null ? null : SPACES[i];
    return (sp && sp.group) || null;
  }
  function ownsGroup(state, pid, group) {
    var g = GROUPS[group];
    if (!g || !state || !state.props || !hasOwn.call(GROUPS, group)) return false;
    for (var i = 0; i < g.members.length; i++) {
      var pr = state.props[g.members[i]];
      if (!pr || pr.owner !== pid) return false;
    }
    return true;
  }
  function countOwned(s, pid, group) {
    var n = 0, ms = GROUPS[group].members;
    for (var i = 0; i < ms.length; i++) if (s.props[ms[i]] && s.props[ms[i]].owner === pid) n++;
    return n;
  }
  function setHasBuildings(s, idx) {
    if (SPACES[idx].type !== 'street') return false;
    var ms = GROUPS[SPACES[idx].group].members;
    for (var i = 0; i < ms.length; i++) if (s.props[ms[i]] && s.props[ms[i]].houses > 0) return true;
    return false;
  }
  // Every lot of idx's colour set has a props entry (a malformed remote view may lack some).
  function setComplete(s, idx) {
    var ms = GROUPS[SPACES[idx].group].members;
    for (var i = 0; i < ms.length; i++) if (!s.props[ms[i]]) return false;
    return true;
  }
  function buildCost(idx) {
    var i = toIdx(idx);
    return (i !== null && SPACES[i].type === 'street') ? GROUPS[SPACES[i].group].houseCost : 0;
  }
  function mortgageValue(idx) {
    var i = toIdx(idx);
    return i === null ? 0 : SPACES[i].price / 2;
  }
  function unmortgageCost(idx) {
    var i = toIdx(idx);
    return i === null ? 0 : Math.round(mortgageValue(i) * (1 + INTEREST));
  }
  function tradeFee(idx) { return Math.round(mortgageValue(idx) * INTEREST); }

  function rentFor(state, idx, diceTotal) {
    var i = toIdx(idx);
    if (i === null || !state || !state.props) return 0;
    var pr = state.props[i];
    if (!pr || !pr.owner || pr.mortgaged) return 0;
    var sp = SPACES[i];
    if (sp.type === 'street') {
      if (pr.houses > 0) return sp.rent[Math.min(pr.houses, 5)];
      return ownsGroup(state, pr.owner, sp.group) ? sp.rent[0] * 2 : sp.rent[0];
    }
    var n = countOwned(state, pr.owner, sp.group);
    if (sp.type === 'rail') return D.RAIL_RENT[Math.min(Math.max(n, 1), D.RAIL_RENT.length) - 1];
    var t = (typeof diceTotal === 'number' && isFinite(diceTotal)) ? diceTotal
      : (Array.isArray(state.dice) && state.dice.length === 2 ? state.dice[0] + state.dice[1] : 7);
    return D.UTIL_MULT[Math.min(Math.max(n, 1), D.UTIL_MULT.length) - 1] * t;
  }
  function propsOf(state, pid) {
    var out = [];
    if (!state || !state.props) return out;
    for (var i = 0; i < OWNABLE.length; i++) {
      var pr = state.props[OWNABLE[i]];
      if (pr && pr.owner === pid) out.push(OWNABLE[i]);
    }
    return out;
  }
  function netWorth(state, pid) {
    var p = findPlayer(state, pid);
    if (!p) return 0;
    var w = cashOf(p);
    propsOf(state, pid).forEach(function (i) {
      var pr = state.props[i];
      w += pr.mortgaged ? SPACES[i].price / 2 : SPACES[i].price;
      w += (pr.houses || 0) * buildCost(i);
    });
    return w;
  }
  function liquidValue(state, pid) {
    var p = findPlayer(state, pid);
    if (!p) return 0;
    var v = cashOf(p);
    propsOf(state, pid).forEach(function (i) {
      var pr = state.props[i];
      v += (pr.houses || 0) * buildCost(i) / 2;
      if (!pr.mortgaged) v += mortgageValue(i);
    });
    return v;
  }
  function whoMustAct(s) {
    if (!s || !Array.isArray(s.players) || s.phase === 'gameOver') return null;
    if (s.trade) return s.trade.to || null;
    if (s.phase === 'auction' && s.auction) return (Array.isArray(s.auction.bidders) && s.auction.bidders[s.auction.cur]) || null;
    if (s.phase === 'debt' && s.debt) return s.debt.pid || null;
    var c = curPlayer(s);
    return c ? c.id : null;
  }

  // Hotel-aware plan for selling one building level on idx (validity already checked).
  function sellPlan(s, idx) {
    var sp = SPACES[idx], g = GROUPS[sp.group], ms = g.members, k = ms.indexOf(idx);
    var cur = ms.map(function (m) { return s.props[m].houses | 0; });
    var levels, j;
    if (cur[k] < 5) {
      levels = cur.slice();
      levels[k] = cur[k] - 1;
    } else {
      // Hotel: houses available = bank stock + houses already standing on this set's non-hotel lots.
      var pool = s.bank.houses;
      for (j = 0; j < cur.length; j++) if (cur[j] < 5) pool += cur[j];
      var best = null, bestSum = -1, bestK = -1, L = [];
      (function rec(j) {
        if (j === ms.length) {
          var mx = -1, mn = 99, sum = 0, hs = 0;
          for (var t = 0; t < L.length; t++) {
            if (L[t] > mx) mx = L[t];
            if (L[t] < mn) mn = L[t];
            sum += L[t];
            if (L[t] < 5) hs += L[t];
          }
          if (mx - mn > 1 || hs > pool) return;
          if (sum > bestSum || (sum === bestSum && L[k] > bestK)) { best = L.slice(); bestSum = sum; bestK = L[k]; }
          return;
        }
        var top = (j === k) ? Math.min(cur[j] - 1, 4) : cur[j];
        for (var v = top; v >= 0; v--) { L[j] = v; rec(j + 1); }
      })(0);
      levels = best; // never null: all-zero is always feasible
    }
    var removed = 0, dHouses = 0, dHotels = 0, changes = [];
    for (j = 0; j < ms.length; j++) {
      removed += cur[j] - levels[j];
      if (cur[j] >= 5) dHotels++; else dHouses += cur[j];
      if (levels[j] >= 5) dHotels--; else dHouses -= levels[j];
      if (levels[j] !== cur[j]) changes.push({ idx: ms[j], houses: levels[j] });
    }
    // the lot actually being sold first
    changes.sort(function (a, b) { return (a.idx === idx ? -1 : 0) - (b.idx === idx ? -1 : 0); });
    return { refund: removed * g.houseCost / 2, dHouses: dHouses, dHotels: dHotels, changes: changes, removed: removed };
  }

  // ------------------------------------------------------------------ trades (read-only)
  function normSide(side, label) {
    if (side == null) side = {};
    if (typeof side !== 'object' || Array.isArray(side)) return 'The "' + label + '" side of the offer is malformed.';
    var cash = side.cash == null ? 0 : toInt(side.cash);
    if (cash === null || cash < 0) return 'Cash in a trade must be a whole, non-negative number of dollars.';
    var list = side.props == null ? [] : side.props;
    if (!Array.isArray(list) || list.length > 40) return 'Properties in a trade must be a list of board spaces.';
    var props = [], seen = {};
    for (var i = 0; i < list.length; i++) {
      var idx = toIdx(list[i]);
      if (idx === null) return 'Only streets, transit lines and utilities can be traded.';
      if (!seen[idx]) { seen[idx] = true; props.push(idx); }
    }
    props.sort(function (a, b) { return a - b; });
    var jc = side.jailCards == null ? 0 : toInt(side.jailCards);
    if (jc === null || jc < 0 || jc > 2) return 'The number of Get Out of Jail Free cards must be 0, 1 or 2.';
    return { cash: cash, props: props, jailCards: jc };
  }
  function normalizeOffer(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return 'The trade offer is malformed.';
    if (typeof o.to !== 'string' || !o.to) return 'Choose a player to trade with.';
    var give = normSide(o.give, 'give');
    if (isErr(give)) return give;
    var get = normSide(o.get, 'get');
    if (isErr(get)) return get;
    return { from: typeof o.from === 'string' ? o.from : null, to: o.to, give: give, get: get };
  }
  function feesFor(s, o) {
    var f = 0, t = 0;
    o.get.props.forEach(function (i) { if (s.props[i] && s.props[i].mortgaged) f += tradeFee(i); });
    o.give.props.forEach(function (i) { if (s.props[i] && s.props[i].mortgaged) t += tradeFee(i); });
    return { from: f, to: t };
  }
  // Content check of a normalized offer: error sentence, or null when valid.
  function tradeProblem(s, o) {
    var from = findPlayer(s, o.from), to = findPlayer(s, o.to);
    if (!from || from.bankrupt) return 'The offering player is not active in this game.';
    if (!to) return 'That player is not in this game.';
    if (to.id === from.id) return "You can't trade with yourself.";
    if (to.bankrupt) return to.name + ' is bankrupt and can no longer trade.';
    var g = o.give, t = o.get, i, idx;
    if (!g.cash && !t.cash && !g.props.length && !t.props.length && !g.jailCards && !t.jailCards) {
      return 'The offer is empty — add cash, properties or cards.';
    }
    var sides = [[g.props, from], [t.props, to]];
    for (var k = 0; k < 2; k++) {
      for (i = 0; i < sides[k][0].length; i++) {
        idx = sides[k][0][i];
        if (!s.props[idx] || s.props[idx].owner !== sides[k][1].id) return sides[k][1].name + " doesn't own " + SPACES[idx].name + '.';
        if (setHasBuildings(s, idx)) return 'Sell the buildings in ' + GROUPS[SPACES[idx].group].name + ' before trading ' + SPACES[idx].name + '.';
      }
    }
    var fc = cashOf(from), tc = cashOf(to);
    if (g.cash > fc) return from.name + ' has only ' + money(fc) + ' to offer.';
    if (t.cash > tc) return to.name + " doesn't have that much cash.";
    if (g.jailCards > (from.jailCards || []).length) return from.name + " doesn't have " + plural(g.jailCards, 'Get Out of Jail Free card') + '.';
    if (t.jailCards > (to.jailCards || []).length) return to.name + " doesn't have " + plural(t.jailCards, 'Get Out of Jail Free card') + '.';
    var fees = feesFor(s, o);
    if (fc - g.cash + t.cash < fees.from) return from.name + " couldn't afford the " + money(fees.from) + ' interest due on the mortgaged property received.';
    if (tc - t.cash + g.cash < fees.to) return to.name + " couldn't afford the " + money(fees.to) + ' interest due on the mortgaged property received.';
    return null;
  }
  function validateTrade(state, offer) {
    if (!state || !Array.isArray(state.players) || !state.props) return { ok: false, reason: 'The game state is invalid.' };
    var o = normalizeOffer(offer);
    if (isErr(o)) return { ok: false, reason: o };
    var r = tradeProblem(state, o);
    return r ? { ok: false, reason: r } : { ok: true };
  }
  function tradeFees(state, offer) {
    var o = normalizeOffer(offer);
    if (isErr(o) || !state || !state.props) return { from: 0, to: 0 };
    return feesFor(state, o);
  }
  function describeSide(side) {
    var parts = side.props.map(function (i) { return SPACES[i].name; });
    if (side.cash) parts.push(money(side.cash));
    if (side.jailCards) parts.push(plural(side.jailCards, 'Get Out of Jail Free card'));
    return parts.length ? listText(parts) : 'nothing';
  }

  // ------------------------------------------------------------------ validation (read-only)
  function baseCheck(s, pid, type) {
    if (s.phase === 'gameOver') return 'The game is over.';
    if (type === 'endGame') return null;
    var p = findPlayer(s, pid);
    if (!p) return 'That player is not in this game.';
    if (p.bankrupt) return p.name + ' is bankrupt and can no longer act.';
    if (s.trade && type !== 'respondTrade' && type !== 'cancelTrade') {
      var to = findPlayer(s, s.trade.to);
      return 'A trade offer is waiting for ' + (to ? to.name : 'a player') + "'s answer.";
    }
    return null;
  }
  function notCurrent(s, pid) {
    var c = curPlayer(s);
    if (!c || c.id !== pid) return "It's not your turn" + (c ? " — it's " + c.name + "'s turn." : '.');
    return null;
  }
  function phaseBlock(s) {
    if (s.phase === 'buy' && s.pending) return 'First decide whether to buy ' + SPACES[s.pending.idx].name + ' or send it to auction.';
    if (s.phase === 'auction') return 'An auction is in progress.';
    if (s.phase === 'debt' && s.debt) {
      var d = findPlayer(s, s.debt.pid);
      return 'Waiting for ' + (d ? d.name : 'a player') + ' to settle a debt.';
    }
    return "You can't do that right now.";
  }
  function manageTarget(s, pid, a, type) {
    if (!MANAGE_PHASES[type][s.phase]) {
      if (s.phase === 'auction') return 'Wait until the auction is over.';
      if (s.phase === 'debt') return type === 'build' ? "You can't build while a debt is being settled."
        : "You can't pay off a mortgage while a debt is being settled.";
      return "You can't do that right now.";
    }
    var idx = toIdx(a.idx);
    if (idx === null) return 'Choose a street, transit line or utility on the board.';
    var pr = s.props[idx];
    if (!pr || pr.owner !== pid) return "You don't own " + SPACES[idx].name + '.';
    if (!setComplete(s, idx)) return 'The game state is invalid.';
    return idx;
  }

  var V = {};
  V.roll = function (s, pid, a) {
    var e = notCurrent(s, pid); if (e) return e;
    var ok = { skill: skillOf(a) };
    if (s.phase === 'preRoll') return ok;
    if (s.phase === 'postRoll') return s.canRollAgain ? ok : 'You already rolled this turn — end your turn.';
    return phaseBlock(s);
  };
  V.buy = function (s, pid) {
    var e = notCurrent(s, pid); if (e) return e;
    if (s.phase !== 'buy' || !s.pending) return 'There is nothing to buy right now.';
    var sp = SPACES[s.pending.idx], p = findPlayer(s, pid);
    if (cashOf(p) < sp.price) return sp.name + ' costs ' + money(sp.price) + ' but you have only ' + money(cashOf(p)) + '. Raise cash or send it to auction.';
    return {};
  };
  V.auction = function (s, pid) {
    var e = notCurrent(s, pid); if (e) return e;
    if (s.phase !== 'buy' || !s.pending) return 'There is nothing to auction right now.';
    return {};
  };
  V.bid = function (s, pid, a) {
    var A = s.auction;
    if (s.phase !== 'auction' || !A) return 'There is no auction right now.';
    if (A.bidders[A.cur] !== pid) return "It's not your turn to bid.";
    var amt = toInt(a.amount);
    if (amt === null) return 'Bids must be a whole number of dollars.';
    if (amt <= A.high) return 'Your bid must be more than ' + money(A.high) + '.';
    var p = findPlayer(s, pid);
    if (amt > cashOf(p)) return "You can't bid more than the " + money(cashOf(p)) + ' you have.';
    return { amount: amt };
  };
  V.pass = function (s, pid) {
    var A = s.auction;
    if (s.phase !== 'auction' || !A) return 'There is no auction right now.';
    if (A.bidders[A.cur] !== pid) return "It's not your turn to bid.";
    return {};
  };
  V.endTurn = function (s, pid) {
    var e = notCurrent(s, pid); if (e) return e;
    if (s.phase === 'postRoll') return s.canRollAgain ? 'You rolled doubles — roll again before ending your turn.' : {};
    if (s.phase === 'preRoll') return 'Roll the dice before ending your turn.';
    return phaseBlock(s);
  };
  V.payJail = function (s, pid) {
    var e = notCurrent(s, pid); if (e) return e;
    var p = findPlayer(s, pid);
    if (!p.inJail) return "You're not in jail.";
    if (s.phase !== 'preRoll') return 'You can only pay your way out of jail before rolling.';
    if (cashOf(p) < JAIL_FINE) return 'The jail fine is ' + money(JAIL_FINE) + ' but you have only ' + money(cashOf(p)) + '.';
    return {};
  };
  V.useJailCard = function (s, pid, a) {
    var e = notCurrent(s, pid); if (e) return e;
    var p = findPlayer(s, pid);
    if (!p.inJail) return "You're not in jail.";
    if (s.phase !== 'preRoll') return 'You can only use a Get Out of Jail Free card before rolling.';
    if (!Array.isArray(p.jailCards) || !p.jailCards.length) return "You don't have a Get Out of Jail Free card.";
    var deck = a.deck == null ? p.jailCards[0] : a.deck;
    if (deck !== 'chance' && deck !== 'chest') return 'Unknown card deck.';
    if (p.jailCards.indexOf(deck) < 0) return "You don't have a Get Out of Jail Free card from that deck.";
    return { deck: deck };
  };
  V.build = function (s, pid, a) {
    var idx = manageTarget(s, pid, a, 'build');
    if (isErr(idx)) return idx;
    var sp = SPACES[idx], pr = s.props[idx], p = findPlayer(s, pid);
    if (sp.type !== 'street') return 'Only neighborhood streets can have buildings — not ' + sp.name + '.';
    var g = GROUPS[sp.group], ms = g.members, i, min = 99;
    for (i = 0; i < ms.length; i++) if (s.props[ms[i]].owner !== pid) return 'You need all of ' + g.name + ' before you can build there.';
    for (i = 0; i < ms.length; i++) if (s.props[ms[i]].mortgaged) return 'Pay off the mortgages in ' + g.name + ' before building.';
    if (pr.houses >= 5) return sp.name + ' already has a hotel.';
    for (i = 0; i < ms.length; i++) min = Math.min(min, s.props[ms[i]].houses);
    if (pr.houses > min) return 'Build evenly — add houses to the other ' + g.name + ' lots first.';
    if (pr.houses === 4) {
      if (s.bank.hotels < 1) return 'The bank has no hotels left.';
    } else if (s.bank.houses < 1) return 'The bank has no houses left.';
    if (cashOf(p) < g.houseCost) return 'Building on ' + sp.name + ' costs ' + money(g.houseCost) + ' but you have only ' + money(cashOf(p)) + '.';
    return { idx: idx };
  };
  V.sell = function (s, pid, a) {
    var idx = manageTarget(s, pid, a, 'sell');
    if (isErr(idx)) return idx;
    var sp = SPACES[idx], pr = s.props[idx];
    if (sp.type !== 'street' || !(pr.houses > 0)) return 'There are no buildings on ' + sp.name + ' to sell.';
    var ms = GROUPS[sp.group].members, max = 0;
    for (var i = 0; i < ms.length; i++) max = Math.max(max, s.props[ms[i]].houses);
    if (pr.houses < max) return 'Sell evenly — sell from the ' + GROUPS[sp.group].name + ' lots with more buildings first.';
    return { idx: idx };
  };
  V.mortgage = function (s, pid, a) {
    var idx = manageTarget(s, pid, a, 'mortgage');
    if (isErr(idx)) return idx;
    var sp = SPACES[idx];
    if (s.props[idx].mortgaged) return sp.name + ' is already mortgaged.';
    if (setHasBuildings(s, idx)) return 'Sell every building in ' + GROUPS[sp.group].name + ' before mortgaging ' + sp.name + '.';
    return { idx: idx };
  };
  V.unmortgage = function (s, pid, a) {
    var idx = manageTarget(s, pid, a, 'unmortgage');
    if (isErr(idx)) return idx;
    var sp = SPACES[idx], p = findPlayer(s, pid), cost = unmortgageCost(idx);
    if (!s.props[idx].mortgaged) return sp.name + ' is not mortgaged.';
    if (cashOf(p) < cost) return 'Paying off ' + sp.name + ' costs ' + money(cost) + ' but you have only ' + money(cashOf(p)) + '.';
    return { idx: idx };
  };
  V.proposeTrade = function (s, pid, a) {
    var e = notCurrent(s, pid); if (e) return e;
    if (s.phase !== 'preRoll' && s.phase !== 'postRoll') return 'Trades can only be proposed before or after your roll.';
    var o = normalizeOffer({ from: pid, to: a.to, give: a.give, get: a.get });
    if (isErr(o)) return o;
    var r = tradeProblem(s, o);
    if (r) return r;
    return { offer: o };
  };
  V.respondTrade = function (s, pid, a) {
    if (!s.trade) return 'There is no trade offer to answer.';
    if (s.trade.to !== pid) {
      var to = findPlayer(s, s.trade.to);
      return 'Only ' + (to ? to.name : 'the receiving player') + ' can answer this trade offer.';
    }
    if (typeof a.accept !== 'boolean') return 'Answer the trade offer with accept: true or false.';
    if (a.accept) {
      var r = tradeProblem(s, s.trade);
      if (r) return "This trade can't go through: " + r;
    }
    return { accept: a.accept };
  };
  V.cancelTrade = function (s, pid) {
    if (!s.trade) return 'There is no trade offer to withdraw.';
    if (s.trade.from !== pid) return 'Only the player who made the offer can withdraw it.';
    return {};
  };
  V.payDebt = function (s, pid, a) {
    if (s.phase !== 'debt' || !s.debt) return 'There is no debt to pay.';
    if (s.debt.pid !== pid) {
      var d = findPlayer(s, s.debt.pid);
      return 'Only ' + (d ? d.name : 'the debtor') + ' can settle this debt.';
    }
    var p = findPlayer(s, pid);
    if (!(cashOf(p) >= s.debt.amount)) return 'You owe ' + money(s.debt.amount) + ' but have only ' + money(cashOf(p)) + ' — sell buildings or mortgage properties first.';
    var have = walletOf(p), give;
    if (a && a.bills != null) {
      var err = handProblem(have, a.bills, s.debt.amount);
      if (err) return err;
      give = a.bills.slice();
    } else give = pickBills(have, s.debt.amount);
    return { give: give };
  };
  V.bankrupt = function (s, pid) {
    if (s.phase !== 'debt' || !s.debt) return 'You can only declare bankruptcy when you owe money you cannot pay.';
    if (s.debt.pid !== pid) return 'Only the player in debt can declare bankruptcy.';
    if (cashOf(findPlayer(s, pid)) >= s.debt.amount) return 'You have enough cash to pay — hand it over instead.';
    return {};
  };
  // Making change at the bank: break one bill into smaller ones, or swap the whole wallet for the fewest bills.
  // Allowed any time the player is still in the game (not during a pending trade or after the game ends).
  function walletCheck(s, pid) {
    var p = findPlayer(s, pid);
    if (!p) return 'You are not in this game.';
    if (p.bankrupt) return 'You are out of the game.';
    if (s.phase === 'gameOver') return 'The game is over.';
    return null;
  }
  V.breakBill = function (s, pid, a) {
    var e = walletCheck(s, pid); if (e) return e;
    var d = toInt(a && a.denom);
    var k = d === null ? -1 : DENOMS.indexOf(d);
    if (k < 0) return 'Choose a bill to break: $5, $10, $20, $50, $100 or $500.';
    if (!BREAKS[d]) return "A $1 bill can't be broken.";
    if (!(walletOf(findPlayer(s, pid))[k] > 0)) return "You don't have a $" + d + ' bill.';
    return { k: k, denom: d };
  };
  V.tidyBills = function (s, pid) {
    var e = walletCheck(s, pid); if (e) return e;
    var p = findPlayer(s, pid), have = walletOf(p), want = billsFor(cashOf(p));
    for (var k = 0; k < NB; k++) if (have[k] !== want[k]) return {};
    return 'Your bills are already as few as they can be.';
  };
  V.endGame = function (s, pid, a) {
    var r = a.reason == null ? 'manual' : a.reason;
    if (typeof r !== 'string' || !hasOwn.call(END_REASONS, r)) return "Unknown reason for ending the game (use 'manual', 'time' or 'rounds').";
    return { reason: r };
  };

  function validate(state, pid, action) {
    if (!state || typeof state !== 'object' || !Array.isArray(state.players) || !state.props || !state.bank) return 'The game state is invalid.';
    if (!action || typeof action !== 'object' || Array.isArray(action)) return 'An action must be an object such as { type: "roll" }.';
    var type = action.type;
    if (typeof type !== 'string' || !hasOwn.call(V, type)) {
      return 'Unknown action' + (typeof type === 'string' ? ' "' + type.slice(0, 24) + '"' : '') + '.';
    }
    var e = baseCheck(state, pid, type);
    if (e) return e;
    return V[type](state, pid, action);
  }

  // A valid single-item offer for pid (or null). If no single-item offer is valid, no offer is:
  // any valid offer contains cash, a card, an unmortgaged lot, or a mortgaged lot whose receiver can
  // pay the fee — and each of those alone is a valid offer.
  function someTrade(s, pid) {
    var c = curPlayer(s);
    if (!c || c.id !== pid || (s.phase !== 'preRoll' && s.phase !== 'postRoll')) return null;
    var mine = propsOf(s, pid), others = activeOthers(s, pid);
    for (var q = 0; q < others.length; q++) {
      var cands = [{ give: { cash: 1 } }, { get: { cash: 1 } }, { give: { jailCards: 1 } }, { get: { jailCards: 1 } }];
      mine.forEach(function (i) { cands.push({ give: { props: [i] } }); });
      propsOf(s, others[q].id).forEach(function (i) { cands.push({ get: { props: [i] } }); });
      for (var k = 0; k < cands.length; k++) {
        var act = { type: 'proposeTrade', to: others[q].id, give: cands[k].give || {}, get: cands[k].get || {} };
        if (!isErr(V.proposeTrade(s, pid, act))) return act;
      }
    }
    return null;
  }
  function isLegal(s, pid, type) {
    if (baseCheck(s, pid, type)) return false;
    switch (type) {
      case 'bid': return !!s.auction && !isErr(V.bid(s, pid, { amount: (s.auction.high | 0) + 1 }));
      case 'build': case 'sell': case 'mortgage': case 'unmortgage':
        if (!MANAGE_PHASES[type][s.phase]) return false;
        var mine = propsOf(s, pid);   // only an owner can manage a lot
        for (var i = 0; i < mine.length; i++) if (!isErr(V[type](s, pid, { idx: mine[i] }))) return true;
        return false;
      case 'proposeTrade': return someTrade(s, pid) !== null;
      case 'respondTrade': return !isErr(V.respondTrade(s, pid, { accept: false }));
      case 'breakBill':
        for (var b = 1; b < NB; b++) if (!isErr(V.breakBill(s, pid, { denom: DENOMS[b] }))) return true;
        return false;
      default: return !isErr(V[type](s, pid, {}));
    }
  }
  function legal(state, pid) {
    var out = [];
    if (!state || typeof state !== 'object' || !Array.isArray(state.players) || !state.props || !state.bank) return out;
    if (state.phase === 'gameOver') return out;
    for (var i = 0; i < ACTIONS.length; i++) if (isLegal(state, pid, ACTIONS[i])) out.push(ACTIONS[i]);
    return out;
  }
  function canFn(type) {
    return function (state, pid, idx) {
      if (!state || !Array.isArray(state.players) || !state.props || !state.bank) return { ok: false, reason: 'The game state is invalid.' };
      var v = baseCheck(state, pid, type) || V[type](state, pid, { idx: idx });
      return isErr(v) ? { ok: false, reason: v } : { ok: true };
    };
  }
  function manageable(state, pid) {
    var out = { build: [], sell: [], mortgage: [], unmortgage: [] };
    if (!state || !Array.isArray(state.players) || !state.props || !state.bank) return out;
    ['build', 'sell', 'mortgage', 'unmortgage'].forEach(function (t) {
      if (baseCheck(state, pid, t)) return;
      OWNABLE.forEach(function (i) { if (!isErr(V[t](state, pid, { idx: i }))) out[t].push(i); });
    });
    return out;
  }
  function sellPreview(state, pid, idx) {
    var c = canFn('sell')(state, pid, idx);
    if (!c.ok) return c;
    var plan = sellPlan(state, toIdx(idx));
    return { ok: true, refund: plan.refund, changes: plan.changes };
  }

  // ------------------------------------------------------------------ mutation helpers (on the clone S)
  function ev(S, e) { S.events.push(e); }
  function log(S, text) {
    S.log.push({ seq: S.seq, text: text });
    if (S.log.length > MAX_LOG) S.log.splice(0, S.log.length - MAX_LOG);
  }
  // Move money. fromId/toId null = bank. `potable` marks bank-bound money that feeds the Free Parking pot.
  function pay(S, fromId, toId, amount, text, potable) {
    if (!(amount > 0)) return;
    var f = fromId ? findPlayer(S, fromId) : null, t = toId ? findPlayer(S, toId) : null;
    if (f) f.cash -= amount;
    if (t) t.cash += amount;
    var e = { type: 'pay', from: f ? f.id : null, to: t ? t.id : null, amount: amount };
    if (f && !t && potable && S.options.freeParking) {
      S.pot += amount;
      e.toPot = true;
      if (text) text = text.replace(/\.$/, '') + ' (into the Free Parking pot).';
    }
    ev(S, e);
    if (text) log(S, text);
  }
  // Make o.from pay o.amount to o.to (null = bank). If they can't, open the debt phase.
  // Returns true when the flow is suspended (phase 'debt').
  // Every rent, tax, fine and card payment is handed over by the payer (payDebt), so the flow always pauses here;
  // a payer who can't cover it raises cash or goes bankrupt from the same phase.
  function charge(S, o) {
    if (!(o.amount > 0)) return false;
    var p = findPlayer(S, o.from);
    var cr = o.to ? findPlayer(S, o.to) : null;
    var resume = o.resume || { k: 'end' };
    resume.text = o.text || null;
    if (o.pot) resume.pot = true;
    S.phase = 'debt';
    S.pending = null;
    S.debt = { pid: p.id, amount: o.amount, creditor: o.to || null, creditors: [], reason: o.reason, resume: resume };
    log(S, p.name + ' owes ' + money(o.amount) + ' (' + o.reason + ')' + (cr ? ' to ' + cr.name : '') +
      (p.cash >= o.amount ? '.' : ' but has only ' + money(p.cash) + ' — raise cash or declare bankruptcy.'));
    return true;
  }
  function advance(S, p, steps) {
    var from = p.pos, to = (from + steps) % NSP;
    p.pos = to;
    ev(S, { type: 'move', pid: p.id, from: from, to: to, path: 'forward' });
    if (from + steps >= NSP) {
      p.cash += GO_SALARY;
      ev(S, { type: 'passGo', pid: p.id });
      log(S, p.name + (to === 0 ? ' landed on GO' : ' passed GO') + ' and collected ' + money(GO_SALARY) + '.');
    }
  }
  function advanceTo(S, p, target) {
    var steps = (target - p.pos + NSP) % NSP;
    if (steps > 0) advance(S, p, steps);
  }
  function moveBack(S, p, n) {
    var from = p.pos, to = ((from - n) % NSP + NSP) % NSP;
    p.pos = to;
    ev(S, { type: 'move', pid: p.id, from: from, to: to, path: 'back' });
  }
  function nearest(pos, group) {
    for (var k = 1; k <= NSP; k++) {
      var j = (pos + k) % NSP;
      if (SPACES[j].group === group) return j;
    }
    return pos;
  }
  function sendToJail(S, p, why) {
    var from = p.pos;
    p.pos = JAIL_IDX;
    p.inJail = true;
    p.jailTurns = 0;
    S.doublesCount = 0;
    S.canRollAgain = false;
    ev(S, { type: 'move', pid: p.id, from: from, to: JAIL_IDX, path: 'jump' });
    ev(S, { type: 'jail', pid: p.id, in: true });
    log(S, p.name + ' goes to jail' + (why ? ' (' + why + ')' : '') + '.');
  }
  function leaveJail(S, p) {
    p.inJail = false;
    p.jailTurns = 0;
    ev(S, { type: 'jail', pid: p.id, in: false });
  }
  // A deck is usable when its order holds every card of that deck exactly once, except a Get Out of Jail
  // Free card a player is holding. Anything else (no decks in a remote view, a damaged save) is rebuilt.
  function deckOk(d, deck, held) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.order)) return false;
    if (d.order.length !== CARDS[deck].length - (held ? 1 : 0)) return false;
    var seen = {};
    for (var k = 0; k < d.order.length; k++) {
      var id = d.order[k];
      if (typeof id !== 'string' || CARD_DECK[id] !== deck || seen[id] === true || (held && id === JAIL_FREE_ID[deck])) return false;
      seen[id] = true;
    }
    return true;
  }
  function ensureDecks(S) {
    if (!S.decks || typeof S.decks !== 'object' || Array.isArray(S.decks)) S.decks = {};
    DECKS.forEach(function (deck) {
      var d = S.decks[deck];
      var held = S.players.some(function (p) { return (p.jailCards || []).indexOf(deck) >= 0; });
      if (deckOk(d, deck, held)) {
        if (typeof d.i !== 'number' || !(d.i >= 0) || Math.floor(d.i) !== d.i) d.i = 0;
        if (d.i > d.order.length) d.i = d.order.length;
        return;
      }
      var order = CARDS[deck].map(function (c) { return c.id; })
        .filter(function (id) { return !(held && id === JAIL_FREE_ID[deck]); });
      S.decks[deck] = { order: shuffle(S, order), i: 0 };
    });
  }
  // (Decks are valid here: ensureFields() checked them before the action started. Never re-check
  // mid-action — a Get Out of Jail Free card may be on its way between a player and its deck.)
  function returnJailCard(S, deck) {
    S.decks[deck].order.push(JAIL_FREE_ID[deck]);
  }
  function toPostRoll(S) {
    var p = curPlayer(S);
    S.phase = 'postRoll';
    S.pending = null;
    S.auction = null;
    S.debt = null;
    S.canRollAgain = !!(p && !p.bankrupt && !p.inJail && S.doublesCount > 0);
  }
  function finishGame(S, winnerId, reason) {
    S.phase = 'gameOver';
    S.winner = winnerId;
    S.pending = null; S.auction = null; S.debt = null; S.trade = null;
    S.canRollAgain = false;
    var wi = winnerId ? seatOf(S, winnerId) : -1;
    if (wi >= 0) S.turn = wi;
    ev(S, { type: 'gameOver', winner: winnerId, reason: reason });
  }
  function endByNetWorth(S, reason) {
    var best = null, bw = -Infinity, bc = -Infinity;
    S.players.forEach(function (p) {
      if (p.bankrupt) return;
      var w = netWorth(S, p.id);
      if (w > bw || (w === bw && p.cash > bc)) { best = p; bw = w; bc = p.cash; }
    });
    log(S, reason === 'time' ? "Time's up!" : reason === 'rounds' ? 'Round limit reached.' : 'The game was ended early.');
    finishGame(S, best ? best.id : null, reason);
    log(S, best ? best.name + ' wins with a net worth of ' + money(bw) + '!' : 'Nobody wins.');
  }
  function checkGameOver(S) {
    var alive = S.players.filter(function (q) { return !q.bankrupt; });
    if (alive.length > 1) return false;
    var w = alive[0] || null;
    finishGame(S, w ? w.id : null, 'bankruptcy');
    log(S, w ? w.name + ' is the last tycoon standing and wins the game!' : 'Everyone went bankrupt.');
    return true;
  }
  function nextTurn(S) {
    var n = S.players.length, t = S.turn, j = t;
    for (var k = 1; k <= n; k++) {
      var c = (t + k) % n;
      if (!S.players[c].bankrupt) { j = c; break; }
    }
    var wrapped = j <= t;
    if (wrapped) {
      var lim = S.options.roundLimit | 0;
      if (lim > 0 && S.round + 1 > lim) { endByNetWorth(S, 'rounds'); return; }
      S.round += 1;
    }
    S.turn = j;
    S.phase = 'preRoll';
    S.doublesCount = 0;
    S.canRollAgain = false;
    S.pending = null; S.auction = null; S.debt = null;
    log(S, (wrapped ? 'Round ' + S.round + " begins — it's " : "It's ") + S.players[j].name + "'s turn.");
  }

  // Resolve the space p.pos. mode: null | 'rail2x' | 'util10x' (card effects).
  // Returns true when the flow is suspended (phase 'buy' or 'debt'); false when finished.
  function land(S, p, mode) {
    var sp = SPACES[p.pos];
    switch (sp.type) {
      case 'street': case 'rail': case 'util':
        return landOwnable(S, p, p.pos, mode);
      case 'tax':
        return charge(S, { from: p.id, to: null, amount: sp.amount, reason: sp.name, pot: true,
          text: p.name + ' paid the ' + money(sp.amount) + ' ' + sp.name + '.' });
      case 'chance': case 'chest':
        return drawCard(S, p, sp.type);
      case 'gotojail':
        sendToJail(S, p, 'landed on Go To Jail');
        return false;
      case 'parking':
        collectPot(S, p);
        return false;
      default:
        return false;
    }
  }
  function collectPot(S, p) {
    if (!S.options.freeParking) return;
    var amt = S.pot;
    if (!(amt > 0)) { log(S, p.name + ' landed on Free Parking, but the jackpot is empty.'); return; }
    S.pot = 0;
    p.cash += amt;
    ev(S, { type: 'pay', from: null, to: p.id, amount: amt, pot: true });
    log(S, p.name + ' hit the Free Parking jackpot: ' + money(amt) + '!');
  }
  function landOwnable(S, p, idx, mode) {
    var sp = SPACES[idx], pr = S.props[idx];
    if (!pr.owner) {
      S.phase = 'buy';
      S.pending = { idx: idx };
      log(S, p.name + ' landed on ' + sp.name + ' — for sale at ' + money(sp.price) + '.');
      return true;
    }
    if (pr.owner === p.id) return false;
    var owner = findPlayer(S, pr.owner);
    if (pr.mortgaged) { log(S, p.name + ' landed on ' + sp.name + ', which is mortgaged — no rent is due.'); return false; }
    var rent, text;
    if (mode === 'util10x') {
      var a = die(S), b = die(S);
      S.dice = [a, b];
      ev(S, { type: 'dice', pid: p.id, d: [a, b] });
      rent = 10 * (a + b);
      text = p.name + ' rolled ' + a + ' + ' + b + ' and paid ' + money(rent) + ' (10× the roll) to ' + owner.name + ' for ' + sp.name + '.';
    } else {
      rent = rentFor(S, idx, S.dice ? S.dice[0] + S.dice[1] : 7);
      if (mode === 'rail2x') rent *= 2;
      text = p.name + ' paid ' + money(rent) + (mode === 'rail2x' ? ' (double fare)' : ' rent') + ' to ' + owner.name + ' for ' + sp.name + '.';
    }
    return charge(S, { from: p.id, to: owner.id, amount: rent, reason: 'rent for ' + sp.name, text: text });
  }
  function drawCard(S, p, deck) {
    var d = S.decks[deck];
    if (d.i >= d.order.length) {
      shuffle(S, d.order);
      d.i = 0;
      log(S, 'The ' + DECK_LABEL[deck] + ' deck was reshuffled.');
    }
    var id = d.order[d.i], card = CARD_BY_ID[id];
    if (card.fx.type === 'jailFree') d.order.splice(d.i, 1); else d.i += 1;
    S.lastCard = { deck: deck, id: id, pid: p.id, seq: S.seq };
    ev(S, { type: 'card', pid: p.id, deck: deck, id: id });
    log(S, p.name + ' drew a ' + DECK_LABEL[deck] + ' card: "' + card.text + '"');
    return applyCard(S, p, deck, card);
  }
  function applyCard(S, p, deck, card) {
    var fx = card.fx;
    switch (fx.type) {
      case 'advance':
        advanceTo(S, p, fx.to);
        return land(S, p, null);
      case 'nearestRail':
        advanceTo(S, p, nearest(p.pos, 'rail'));
        return land(S, p, 'rail2x');
      case 'nearestUtil':
        advanceTo(S, p, nearest(p.pos, 'util'));
        return land(S, p, 'util10x');
      case 'back':
        moveBack(S, p, fx.n);
        return land(S, p, null);
      case 'jail':
        sendToJail(S, p, 'by a ' + DECK_LABEL[deck] + ' card');
        return false;
      case 'jailFree':
        p.jailCards.push(deck);
        log(S, p.name + ' keeps the Get Out of Jail Free card.');
        return false;
      case 'money':
        if (fx.amount >= 0) { pay(S, null, p.id, fx.amount, p.name + ' collected ' + money(fx.amount) + '.'); return false; }
        return charge(S, { from: p.id, to: null, amount: -fx.amount, reason: 'a ' + DECK_LABEL[deck] + ' card', pot: true,
          text: p.name + ' paid ' + money(-fx.amount) + '.' });
      case 'repairs': {
        var h = 0, H = 0;
        propsOf(S, p.id).forEach(function (i) { var n = S.props[i].houses; if (n >= 5) H++; else h += n; });
        var amt = h * fx.house + H * fx.hotel;
        if (amt <= 0) { log(S, p.name + ' has no buildings, so there is nothing to pay.'); return false; }
        return charge(S, { from: p.id, to: null, amount: amt, reason: 'repairs', pot: true,
          text: p.name + ' paid ' + money(amt) + ' for repairs on ' + plural(h, 'house') + ' and ' + plural(H, 'hotel') + '.' });
      }
      case 'payEach':
        return payEach(S, p, fx.amount);
      case 'collectEach':
        return collectEach(S, p.id, fx.amount, activeOthers(S, p.id).map(function (q) { return q.id; }));
    }
    return false;
  }
  function payEach(S, p, amount) {
    var others = activeOthers(S, p.id);
    if (!others.length || !(amount > 0)) return false;
    var total = amount * others.length;
    S.phase = 'debt';
    S.pending = null;
    S.debt = {
      pid: p.id, amount: total, creditor: 'many',
      creditors: others.map(function (q) { return { pid: q.id, amount: amount }; }),
      reason: money(amount) + ' to each player',
      resume: { k: 'end', text: p.name + ' paid ' + money(amount) + ' to each player.' }
    };
    log(S, p.name + ' owes ' + money(total) + ' (' + money(amount) + ' to each player)' + (p.cash >= total ? '.'
      : ' but has only ' + money(p.cash) + ' — raise cash or declare bankruptcy.'));
    return true;
  }
  // Each pid in queue pays `amount` to toId, in order; may suspend on a debtor.
  function collectEach(S, toId, amount, queue) {
    var to = findPlayer(S, toId);
    while (queue.length) {
      var q = findPlayer(S, queue.shift());
      if (!q || q.bankrupt || q.id === toId) continue;
      if (charge(S, { from: q.id, to: toId, amount: amount, reason: 'a card payment to ' + to.name,
        text: q.name + ' paid ' + money(amount) + ' to ' + to.name + '.',
        resume: { k: 'collect', to: toId, amount: amount, queue: queue.slice() } })) return true;
    }
    return false;
  }
  function releaseAndMove(S, p, steps) {
    leaveJail(S, p);
    advance(S, p, steps);
    if (!land(S, p, null)) toPostRoll(S);
  }
  // Continue the turn after a debt was settled (paid, or a non-current debtor went bankrupt).
  function resume(S, r) {
    r = r || { k: 'end' };
    if (r.k === 'collect') {
      if (!collectEach(S, r.to, r.amount, (r.queue || []).slice())) toPostRoll(S);
      return;
    }
    if (r.k === 'jail') { releaseAndMove(S, curPlayer(S), r.steps); return; }
    toPostRoll(S);
  }
  function liquidate(S, p, cr) {
    var mine = propsOf(S, p.id), proceeds = 0, cash = p.cash;
    mine.forEach(function (i) {
      var pr = S.props[i];
      if (pr.houses > 0) {
        proceeds += pr.houses * buildCost(i) / 2;
        if (pr.houses >= 5) S.bank.hotels += 1; else S.bank.houses += pr.houses;
        pr.houses = 0;
      }
    });
    var names = mine.map(function (i) { return SPACES[i].name; });
    if (cr) {
      if (proceeds > 0) pay(S, null, cr.id, proceeds, null);   // bank buys the buildings back, proceeds to creditor
      if (cash > 0) pay(S, p.id, cr.id, cash, null);
      mine.forEach(function (i) { S.props[i].owner = cr.id; });
      (p.jailCards || []).forEach(function (deck) { cr.jailCards.push(deck); });
      log(S, p.name + ' is bankrupt! ' + cr.name + ' takes ' + money(cash + proceeds) +
        (names.length ? ' and ' + listText(names) : '') + '.');
    } else {
      if (cash > 0) pay(S, p.id, null, cash, null);              // to the bank — never into the pot
      mine.forEach(function (i) { S.props[i].owner = null; S.props[i].mortgaged = false; });
      (p.jailCards || []).forEach(function (deck) { returnJailCard(S, deck); });
      log(S, p.name + ' is bankrupt! ' + (names.length ? listText(names) + ' return' + (names.length === 1 ? 's' : '') + ' to the bank.' : 'Everything goes back to the bank.'));
    }
    p.cash = 0;
    p.jailCards = [];
    p.bankrupt = true;
    p.inJail = false;
    p.jailTurns = 0;
  }

  // ------------------------------------------------------------------ action executors (on the clone S)
  var X = {};
  X.roll = function (S, pid, v) {
    var p = findPlayer(S, pid);
    S.canRollAgain = false;
    var sk = v && v.skill, dd = throwDice(S, sk);
    var a = dd[0], b = dd[1], total = a + b, dbl = a === b;
    S.dice = [a, b];
    var de = { type: 'dice', pid: pid, d: [a, b] };
    if (sk) { de.power = sk.power; de.spin = sk.spin; }
    ev(S, de);
    if (p.inJail) {
      S.doublesCount = 0;
      if (dbl) {
        log(S, p.name + ' rolled ' + a + ' + ' + b + ' — doubles! Out of jail.');
        releaseAndMove(S, p, total);
        return;
      }
      if (p.jailTurns + 1 >= MAX_JAIL) {
        log(S, p.name + ' rolled ' + a + ' + ' + b + ' — no doubles for the third time, so the ' + money(JAIL_FINE) + ' fine is due.');
        if (charge(S, { from: pid, to: null, amount: JAIL_FINE, reason: 'the jail fine', pot: true,
          text: p.name + ' paid the ' + money(JAIL_FINE) + ' jail fine.', resume: { k: 'jail', steps: total } })) return;
        releaseAndMove(S, p, total);
        return;
      }
      p.jailTurns += 1;
      log(S, p.name + ' rolled ' + a + ' + ' + b + ' — no doubles, still in jail (attempt ' + p.jailTurns + ' of ' + MAX_JAIL + ').');
      toPostRoll(S);
      return;
    }
    S.doublesCount = dbl ? (S.doublesCount | 0) + 1 : 0;
    if (S.doublesCount >= 3) {
      log(S, p.name + ' rolled ' + a + ' + ' + b + ' — a third double in a row!');
      sendToJail(S, p, 'three doubles in a row');
      toPostRoll(S);
      return;
    }
    log(S, p.name + ' rolled ' + a + ' + ' + b + (dbl ? ' — doubles!' : '.'));
    advance(S, p, total);
    if (!land(S, p, null)) toPostRoll(S);
  };
  X.buy = function (S, pid) {
    var idx = S.pending.idx, sp = SPACES[idx], p = findPlayer(S, pid);
    p.cash -= sp.price;
    S.props[idx].owner = pid;
    ev(S, { type: 'buy', pid: pid, idx: idx, price: sp.price });
    log(S, p.name + ' bought ' + sp.name + ' for ' + money(sp.price) + '.');
    toPostRoll(S);
  };
  X.auction = function (S, pid) {
    var idx = S.pending.idx, n = S.players.length, bidders = [];
    for (var k = 1; k <= n; k++) {
      var q = S.players[(S.turn + k) % n];
      if (!q.bankrupt) bidders.push(q.id);
    }
    S.pending = null;
    S.phase = 'auction';
    S.auction = { idx: idx, high: 0, highBidder: null, bidders: bidders, cur: 0 };
    log(S, findPlayer(S, pid).name + ' passed on buying ' + SPACES[idx].name + ' — it goes up for auction. ' +
      findPlayer(S, bidders[0]).name + ' bids first.');
  };
  function endAuction(S) {
    var A = S.auction, sp = SPACES[A.idx], w = A.highBidder ? findPlayer(S, A.highBidder) : null;
    if (w) {
      w.cash -= A.high;
      S.props[A.idx].owner = w.id;
      ev(S, { type: 'auctionEnd', idx: A.idx, winner: w.id, price: A.high });
      log(S, w.name + ' won ' + sp.name + ' at auction for ' + money(A.high) + '.');
    } else {
      ev(S, { type: 'auctionEnd', idx: A.idx, winner: null, price: 0 });
      log(S, 'Nobody bid on ' + sp.name + ', so it stays with the bank.');
    }
    S.auction = null;
    toPostRoll(S);
  }
  X.bid = function (S, pid, a) {
    var A = S.auction;
    A.high = a.amount;
    A.highBidder = pid;
    log(S, findPlayer(S, pid).name + ' bid ' + money(a.amount) + ' for ' + SPACES[A.idx].name + '.');
    if (A.bidders.length <= 1) { endAuction(S); return; }
    A.cur = (A.cur + 1) % A.bidders.length;
  };
  X.pass = function (S, pid) {
    var A = S.auction;
    A.bidders.splice(A.cur, 1);
    log(S, findPlayer(S, pid).name + ' dropped out of the bidding.');
    if (A.bidders.length === 0) { endAuction(S); return; }
    if (A.cur >= A.bidders.length) A.cur = 0;
    if (A.bidders.length === 1 && A.highBidder !== null) endAuction(S);
  };
  X.endTurn = function (S) { nextTurn(S); };
  X.payJail = function (S, pid) {
    var p = findPlayer(S, pid);
    pay(S, pid, null, JAIL_FINE, p.name + ' paid the ' + money(JAIL_FINE) + ' fine to get out of jail.', true);
    leaveJail(S, p);
  };
  X.useJailCard = function (S, pid, a) {
    var p = findPlayer(S, pid);
    p.jailCards.splice(p.jailCards.indexOf(a.deck), 1);
    returnJailCard(S, a.deck);
    leaveJail(S, p);
    log(S, p.name + ' used a Get Out of Jail Free card.');
  };
  X.build = function (S, pid, a) {
    var idx = a.idx, pr = S.props[idx], cost = buildCost(idx), p = findPlayer(S, pid);
    p.cash -= cost;
    if (pr.houses === 4) { S.bank.hotels -= 1; S.bank.houses += 4; } else S.bank.houses -= 1;
    pr.houses += 1;
    ev(S, { type: 'build', pid: pid, idx: idx, houses: pr.houses });
    log(S, p.name + ' built ' + (pr.houses === 5 ? 'a hotel' : 'house #' + pr.houses) + ' on ' + SPACES[idx].name + ' for ' + money(cost) + '.');
  };
  X.sell = function (S, pid, a) {
    var idx = a.idx, p = findPlayer(S, pid), wasHotel = S.props[idx].houses >= 5;
    var plan = sellPlan(S, idx);
    plan.changes.forEach(function (c) {
      S.props[c.idx].houses = c.houses;
      ev(S, { type: 'sell', pid: pid, idx: c.idx, houses: c.houses });
    });
    S.bank.houses += plan.dHouses;
    S.bank.hotels += plan.dHotels;
    p.cash += plan.refund;
    if (!wasHotel) log(S, p.name + ' sold a house on ' + SPACES[idx].name + ' for ' + money(plan.refund) + '.');
    else if (plan.removed === 1) log(S, p.name + ' sold the hotel on ' + SPACES[idx].name + ' for ' + money(plan.refund) + '.');
    else {
      log(S, p.name + ' sold the hotel on ' + SPACES[idx].name + '; the bank was short of houses, so ' +
        GROUPS[SPACES[idx].group].name + ' was sold down to ' + plan.changes.map(function (c) {
          return SPACES[c.idx].name + ' ' + (c.houses >= 5 ? 'hotel' : c.houses);
        }).join(', ') + ' for ' + money(plan.refund) + '.');
    }
  };
  X.mortgage = function (S, pid, a) {
    var p = findPlayer(S, pid), mv = mortgageValue(a.idx);
    S.props[a.idx].mortgaged = true;
    p.cash += mv;
    ev(S, { type: 'mortgage', pid: pid, idx: a.idx, on: true });
    log(S, p.name + ' mortgaged ' + SPACES[a.idx].name + ' for ' + money(mv) + '.');
  };
  X.unmortgage = function (S, pid, a) {
    var p = findPlayer(S, pid), cost = unmortgageCost(a.idx);
    S.props[a.idx].mortgaged = false;
    p.cash -= cost;
    ev(S, { type: 'mortgage', pid: pid, idx: a.idx, on: false });
    log(S, p.name + ' paid off the mortgage on ' + SPACES[a.idx].name + ' for ' + money(cost) + '.');
  };
  X.proposeTrade = function (S, pid, a) {
    var o = a.offer, from = findPlayer(S, pid), to = findPlayer(S, o.to);
    S.trade = { id: 't' + S.seq, from: pid, to: o.to, give: o.give, get: o.get };
    ev(S, { type: 'trade', from: pid, to: o.to, result: 'proposed' });
    log(S, from.name + ' offered ' + to.name + ' a trade: ' + describeSide(o.give) + ' for ' + describeSide(o.get) + '.');
  };
  X.respondTrade = function (S, pid, a) {
    var T = S.trade, from = findPlayer(S, T.from), to = findPlayer(S, T.to);
    S.trade = null;
    if (!a.accept) {
      ev(S, { type: 'trade', from: T.from, to: T.to, result: 'rejected' });
      log(S, to.name + ' turned down ' + from.name + "'s trade offer.");
      return;
    }
    var fees = feesFor(S, T), k;
    ev(S, { type: 'trade', from: T.from, to: T.to, result: 'accepted' });
    log(S, to.name + ' accepted ' + from.name + "'s trade.");
    if (T.give.cash) pay(S, from.id, to.id, T.give.cash, null);
    if (T.get.cash) pay(S, to.id, from.id, T.get.cash, null);
    T.give.props.forEach(function (i) { S.props[i].owner = to.id; });
    T.get.props.forEach(function (i) { S.props[i].owner = from.id; });
    for (k = 0; k < T.give.jailCards; k++) to.jailCards.push(from.jailCards.shift());
    for (k = 0; k < T.get.jailCards; k++) from.jailCards.push(to.jailCards.shift());
    if (fees.from) pay(S, from.id, null, fees.from, from.name + ' paid ' + money(fees.from) + ' interest on the mortgaged property received.');
    if (fees.to) pay(S, to.id, null, fees.to, to.name + ' paid ' + money(fees.to) + ' interest on the mortgaged property received.');
  };
  X.cancelTrade = function (S, pid) {
    var T = S.trade;
    S.trade = null;
    ev(S, { type: 'trade', from: T.from, to: T.to, result: 'cancelled' });
    log(S, findPlayer(S, pid).name + ' withdrew the trade offer.');
  };
  X.payDebt = function (S, pid, v) {
    var d = S.debt, r = d.resume || { k: 'end' };
    S.debt = null;
    var p = findPlayer(S, pid), have = walletOf(p), give = v.give, handed = billsTotal(give);
    subBills(have, give);
    var change = billsFor(handed - d.amount);
    addBills(have, change);
    p.bills = have;
    ev(S, { type: 'handover', pid: pid, to: d.creditor == null ? null : d.creditor, amount: d.amount, bills: give, change: change });
    if (d.creditor === 'many') {
      d.creditors.forEach(function (c) {
        var q = findPlayer(S, c.pid);
        pay(S, pid, q && !q.bankrupt ? q.id : null, c.amount, null);
      });
      log(S, r.text || (findPlayer(S, pid).name + ' paid ' + money(d.amount) + '.'));
    } else {
      pay(S, pid, d.creditor, d.amount, r.text || (findPlayer(S, pid).name + ' paid ' + money(d.amount) + '.'), !!r.pot);
    }
    resume(S, r);
  };
  X.bankrupt = function (S, pid) {
    var d = S.debt, p = findPlayer(S, pid);
    var cr = (d.creditor && d.creditor !== 'many') ? findPlayer(S, d.creditor) : null;
    S.debt = null;
    ev(S, { type: 'bankrupt', pid: pid, creditor: d.creditor == null ? null : d.creditor });
    liquidate(S, p, cr);
    if (checkGameOver(S)) return;
    if (curPlayer(S).id === pid) nextTurn(S); else resume(S, d.resume);
  };
  X.endGame = function (S, pid, a) { endByNetWorth(S, a.reason); };
  X.breakBill = function (S, pid, v) {
    var p = findPlayer(S, pid), b = walletOf(p);
    b[v.k] -= 1;
    addBills(b, BREAKS[v.denom]);
    p.bills = b;
    ev(S, { type: 'bills', pid: pid, broke: v.denom });
  };
  X.tidyBills = function (S, pid) {
    var p = findPlayer(S, pid);
    p.bills = billsFor(cashOf(p));
    ev(S, { type: 'bills', pid: pid, tidy: true });
  };

  // Normalise states created by older builds / remote views before mutating.
  function ensureFields(S) {
    if (!Array.isArray(S.log)) S.log = [];
    if (!S.options || typeof S.options !== 'object') S.options = { startCash: RULES.startCash };
    var o = S.options;
    if (typeof o.freeParking !== 'boolean') o.freeParking = flag(o.freeParking);
    if (typeof o.roundLimit !== 'number' || !isFinite(o.roundLimit)) o.roundLimit = 0;
    if (typeof o.timeLimitMin !== 'number' || !isFinite(o.timeLimitMin)) o.timeLimitMin = 0;
    if (o.endsAt === undefined) o.endsAt = null;
    if (typeof S.pot !== 'number' || !isFinite(S.pot)) S.pot = 0;
    if (typeof S.round !== 'number' || !isFinite(S.round)) S.round = 1;
    if (typeof S.rng !== 'number' || !isFinite(S.rng)) S.rng = randomSeed();
    if (typeof S.doublesCount !== 'number') S.doublesCount = 0;
    S.players.forEach(function (p) {
      p.jailCards = (Array.isArray(p.jailCards) ? p.jailCards : []).filter(function (d) { return d === 'chance' || d === 'chest'; });
      p.cash = cashOf(p);
    });
    OWNABLE.forEach(function (i) {
      if (!S.props[i] || typeof S.props[i] !== 'object') S.props[i] = { owner: null, houses: 0, mortgaged: false };
    });
    // Rebuild missing decks BEFORE anything moves a jail card (a remote view has no decks).
    ensureDecks(S);
  }

  function applyAction(state, pid, action) {
    try {
      var v = validate(state, pid, action);
      if (isErr(v)) return { ok: false, error: v };
      var S = cloneJSON(state);
      ensureFields(S);
      S.events = [];
      S.seq = (S.seq | 0) + 1;
      X[action.type](S, pid, v);
      syncBills(S);
      return { ok: true, state: S };
    } catch (err) {
      return { ok: false, error: 'Engine error: ' + ((err && err.message) || String(err)) };
    }
  }

  // ------------------------------------------------------------------ createGame
  function createGame(opts) {
    opts = opts || {};
    var list = opts.players;
    if (!Array.isArray(list) || list.length < RULES.minPlayers || list.length > RULES.maxPlayers) {
      throw new Error('A game needs ' + RULES.minPlayers + ' to ' + RULES.maxPlayers + ' players.');
    }
    var seed = (typeof opts.seed === 'number' && isFinite(opts.seed)) ? (opts.seed >>> 0) : randomSeed();
    var startCash = toInt(opts.startCash);
    if (startCash === null || startCash <= 0 || startCash > 1000000) startCash = RULES.startCash;
    var rules = (opts.rules && typeof opts.rules === 'object') ? opts.rules : {};
    var roundLimit = toInt(rules.roundLimit);
    if (roundLimit === null || roundLimit < 0) roundLimit = 0;
    var timeLimitMin = toInt(rules.timeLimitMin);
    if (timeLimitMin === null || timeLimitMin < 0) timeLimitMin = 0;
    var endsAt = (typeof rules.endsAt === 'number' && isFinite(rules.endsAt)) ? rules.endsAt : null;
    var S = {
      v: 1, seq: 0, rng: seed,
      players: [],
      props: {},
      bank: { houses: RULES.houses, hotels: RULES.hotels },
      turn: 0, phase: 'preRoll', dice: null, doublesCount: 0, canRollAgain: false,
      pending: null, auction: null, debt: null, trade: null,
      decks: {},
      lastCard: null, events: [], log: [], winner: null,
      options: { startCash: startCash, freeParking: flag(rules.freeParking), roundLimit: Math.min(roundLimit, 100000),
        timeLimitMin: Math.min(timeLimitMin, 100000), endsAt: endsAt },
      pot: 0, round: 1
    };
    list.forEach(function (src, i) {
      src = (src && typeof src === 'object') ? src : {};
      S.players.push({
        id: 'p' + (i + 1),
        name: cleanName(src.name, i),
        color: (typeof src.color === 'string' && src.color) ? src.color.slice(0, 32) : D.COLORS[i % D.COLORS.length],
        token: (typeof src.token === 'string' && src.token) ? src.token.slice(0, 32) : D.TOKENS[i % D.TOKENS.length].id,
        isBot: !!src.isBot,
        cash: startCash, pos: 0,
        inJail: false, jailTurns: 0,
        jailCards: [],
        bankrupt: false,
        bills: startWallet(startCash)
      });
    });
    OWNABLE.forEach(function (i) { S.props[i] = { owner: null, houses: 0, mortgaged: false }; });
    DECKS.forEach(function (deck) {
      S.decks[deck] = { order: shuffle(S, CARDS[deck].map(function (c) { return c.id; })), i: 0 };
    });
    log(S, 'Welcome to ' + (D.TITLE || 'the game') + '! ' + S.players[0].name + ' goes first.');
    var o = S.options, hr = [];
    if (o.freeParking) hr.push('Free Parking jackpot');
    if (o.roundLimit) hr.push(o.roundLimit + '-round limit');
    if (o.timeLimitMin) hr.push(o.timeLimitMin + '-minute time limit');
    if (hr.length) log(S, 'House rules: ' + hr.join(', ') + '.');
    return S;
  }

  // ------------------------------------------------------------------ export
  // Read-only helpers never throw: on a malformed state (e.g. a damaged remote view) they return a
  // neutral answer instead. (They only read players/props/bank/phase/turn/auction/debt/trade/dice —
  // never rng or decks — so remote views without those work exactly like the host's full state.)
  function safe(fn, fallback) {
    return function () {
      try { return fn.apply(null, arguments); } catch (e) { return fallback(); }
    };
  }
  function invalid() { return { ok: false, reason: 'The game state is invalid.' }; }
  function zero() { return 0; }
  function none() { return null; }
  function emptyList() { return []; }
  CHI.Engine = {
    DENOMS: DENOMS.slice(),
    billsFor: billsFor,
    billsTotal: billsTotal,
    pickBills: pickBills,
    walletOf: walletOf,
    handProblem: handProblem,
    BREAKS: BREAKS,
    createGame: createGame,
    applyAction: applyAction,
    legal: safe(legal, emptyList),
    whoMustAct: safe(whoMustAct, none),
    currentPlayer: safe(function (state) { return curPlayer(state); }, none),
    player: safe(function (state, pid) { return findPlayer(state, pid); }, none),
    rentFor: safe(rentFor, zero),
    ownsGroup: safe(ownsGroup, function () { return false; }),
    canBuild: safe(canFn('build'), invalid),
    canSell: safe(canFn('sell'), invalid),
    canMortgage: safe(canFn('mortgage'), invalid),
    canUnmortgage: safe(canFn('unmortgage'), invalid),
    buildCost: buildCost,
    mortgageValue: mortgageValue,
    unmortgageCost: unmortgageCost,
    netWorth: safe(netWorth, zero),
    liquidValue: safe(liquidValue, zero),
    propsOf: safe(propsOf, emptyList),
    validateTrade: safe(validateTrade, invalid),
    // EXTRA HELPERS (see header)
    ACTIONS: ACTIONS.slice(),
    manageable: safe(manageable, function () { return { build: [], sell: [], mortgage: [], unmortgage: [] }; }),
    tradeFees: safe(tradeFees, function () { return { from: 0, to: 0 }; }),
    sellPreview: safe(sellPreview, invalid),
    groupOf: groupOf
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.Engine;
})(typeof window !== 'undefined' ? window : globalThis);
