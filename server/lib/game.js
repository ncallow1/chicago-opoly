'use strict';
/* Game glue for the server: loads the shared browser modules (js/data.js, js/engine.js, js/ai.js) into
 * globalThis.CHI, applies actions with the app-level house rules (time limit after endTurn), and picks the
 * one action a computer seat / an idle, away or departed human seat takes when the server steps the game.
 * The never-stall fallback list mirrors js/app.js so a seat can never freeze the table.
 * Every engine action gets a fresh crypto seed (state.rng) first: the engine's 32-bit PRNG must never run on
 * long enough for anyone to reconstruct it from public dice rolls. */
const crypto = require('crypto');

let CHI = null, loadError = null;
function load() {
  if (CHI || loadError) return CHI;
  try {
    require('../../js/data.js');
    require('../../js/engine.js');
    require('../../js/ai.js');
    CHI = globalThis.CHI;
    if (!CHI || !CHI.Engine || !CHI.DATA) throw new Error('CHI modules did not register');
  } catch (e) {
    loadError = e; CHI = null;
    console.error('[wct] failed to load the game modules:', e && e.message);
  }
  return CHI;
}
function E() { const c = load(); if (!c) throw new Error('The game engine is unavailable'); return c.Engine; }
function AI() { const c = load(); return c ? c.AI : null; }
function data() { const c = load(); if (!c) throw new Error('The game data is unavailable'); return c.DATA; }
function ready() { return !!load(); }

const MAX_SEATS = 6;
// Default pacing (ms). A service may override any of these (server/dev.js --idle-ms etc. for tests).
const TIMING = Object.freeze({
  botMs: 650,       // between computer moves while a human is still playing
  fastMs: 250,      // once only computer players are left
  idleMs: 60000,    // idle human seat (still polling): auto-play one action after 60 s without any applied action
  leftMs: 3000,     // a seat whose player pressed Leave, or is away: auto-play after 3 s
  awayMs: 30000,    // a seated human whose browser has not polled for this long counts as away
  stuckMs: 5000     // back-off when no legal move could be found (should never happen)
});
function timingOf(t) { return t || TIMING; }
const TURN_ACT_CAP = 150;          // AI decisions per turn before only fallbacks are used (anti-loop)
const PROPOSE_EVERY = 8;           // own turns between computer trade proposals (server-side guard)
const BOT_NAMES = ['Halsted', 'Ashland', 'Kedzie', 'Pulaski', 'Damen', 'Racine', 'Wacker', 'Clark'];

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function playerIndex(st, pid) {
  const ps = (st && st.players) || [];
  for (let i = 0; i < ps.length; i++) if (ps[i] && ps[i].id === pid) return i;
  return -1;
}
function legalOf(st, pid) { try { return E().legal(st, pid) || []; } catch (e) { return []; } }
function whoMustAct(st) { try { return E().whoMustAct(st); } catch (e) { return null; } }
function onlyBotsLeft(st) { return st.players.every(function (p) { return p.bankrupt || p.isBot; }); }

// The engine state as clients see it: no PRNG state, no deck order.
function publicState(st) {
  if (!st) return null;
  const out = {};
  for (const k in st) if (Object.prototype.hasOwnProperty.call(st, k) && k !== 'rng' && k !== 'decks') out[k] = st[k];
  return out;
}

function createGame(seats, rules, now, seed) {
  const r = { freeParking: !!rules.freeParking, roundLimit: rules.roundLimit | 0, timeLimitMin: rules.timeLimitMin | 0 };
  r.endsAt = r.timeLimitMin > 0 ? now + r.timeLimitMin * 60000 : null;
  return E().createGame({
    players: seats.map(function (s) { return { name: s.name, color: s.color, token: s.token, isBot: !!s.bot }; }),
    seed: seed >>> 0,
    rules: r
  });
}

function freshRng() { return crypto.randomBytes(4).readUInt32LE(0); }
function reseeded(st) {
  const c = {};
  for (const k in st) if (Object.prototype.hasOwnProperty.call(st, k)) c[k] = st[k];
  c.rng = freshRng();
  return c;
}
// Engine apply (freshly seeded) + the time-limit house rule (checked after every successful endTurn, like js/app.js).
function applyRules(st, pid, action, now) {
  let res;
  try { res = E().applyAction(reseeded(st), pid, action); } catch (e) { res = { ok: false, error: 'The rules engine hit an error' }; }
  if (!res || !res.ok || !res.state) return { ok: false, error: (res && res.error) || 'That move is not allowed right now' };
  let next = res.state, events = (next.events || []).slice();
  if (action.type === 'endTurn' && next.phase !== 'gameOver' && next.options && typeof next.options.endsAt === 'number' &&
      now >= next.options.endsAt) {
    let cp = null;
    try { cp = E().currentPlayer(next); } catch (e) { cp = null; }
    let r2 = null;
    try { r2 = E().applyAction(reseeded(next), cp ? cp.id : pid, { type: 'endGame', reason: 'time' }); } catch (e) { r2 = null; }
    if (r2 && r2.ok && r2.state) { next = r2.state; events = events.concat(next.events || []); }
  }
  return { ok: true, state: next, events: events };
}

function raiseCash(st, pid) {
  const En = E(), out = [];
  let mine = [];
  try { mine = En.propsOf(st, pid) || []; } catch (e) { mine = []; }
  mine.forEach(function (idx) { try { const r = En.canSell(st, pid, idx); if (r && r.ok) out.push({ type: 'sell', idx: idx }); } catch (e) { /* ignore */ } });
  mine.forEach(function (idx) { try { const r = En.canMortgage(st, pid, idx); if (r && r.ok) out.push({ type: 'mortgage', idx: idx }); } catch (e) { /* ignore */ } });
  return out;
}
// Same order as js/app.js fallbackActions: decline trade, pass, pay/raise/bankrupt, auction, roll, end turn.
function fallbackActions(st, pid) {
  const L = legalOf(st, pid);
  let out = [];
  if (st.trade) {
    if (st.trade.to === pid) out.push({ type: 'respondTrade', accept: false });
    if (st.trade.from === pid) out.push({ type: 'cancelTrade' });
  }
  if (st.phase === 'auction') out.push({ type: 'pass' });
  if (st.phase === 'debt' && st.debt && st.debt.pid === pid) {
    out.push({ type: 'payDebt' });
    out = out.concat(raiseCash(st, pid));
    out.push({ type: 'bankrupt' });
  }
  if (st.phase === 'buy') out.push({ type: 'auction' });
  if (st.phase === 'preRoll') out.push({ type: 'roll' });
  if (st.phase === 'postRoll') out.push({ type: st.canRollAgain ? 'roll' : 'endTurn' });
  ['roll', 'endTurn', 'pass', 'payJail', 'auction', 'buy'].forEach(function (t) { if (L.indexOf(t) >= 0) out.push({ type: t }); });
  return out;
}

/* ------------------------------------------------------------------ who acts next, and when */
function memberOfSeat(room, i) {
  const s = room.seats[i];
  return s && s.cid ? room.members[s.cid] || null : null;
}
// { kind: 'bot'|'idle'|'left', at, pid, seat } or null when nothing is waiting on an automatic step.
const STUCK_GIVE_UP = 6;           // after this many failed automatic steps in a row, stop trying (host can end the game)
// When did this member's browser last poll? presence = Map(cid -> ms) from wct:seen; a member who never polled
// counts from joining. Without presence data (null) nobody is treated as away.
function lastSeen(room, cid, presence) {
  if (!presence) return Infinity;
  const v = cid ? presence.get(cid) : undefined;
  if (typeof v === 'number') return v;
  const m = cid ? room.members[cid] : null;
  return m && typeof m.joinedAt === 'number' ? m.joinedAt : 0;
}
function isAway(room, cid, presence, t, timing) {
  const m = cid ? room.members[cid] : null;
  return !m || !!m.left || lastSeen(room, cid, presence) + timingOf(timing).awayMs <= t;
}
// The next automatic step: { kind: 'bot'|'idle'|'left'|'away', at, show, pid, seat } or null.
//   at    when a poll should step (for a present human: the earlier of the 60 s idle deadline and the moment they
//         would count as away if they stop polling - the step then re-checks presence before acting)
//   show  the deadline to show players (autoPlayAt): the idle deadline while the player is here, else the quick one
function nextAuto(room, timing, presence, t) {
  const T = timingOf(timing);
  if (!room.started || room.closed || !room.state || room.state.phase === 'gameOver') return null;
  if ((room.stuck | 0) >= STUCK_GIVE_UP) return null;
  const st = room.state, pid = whoMustAct(st);
  if (!pid) return null;
  const i = playerIndex(st, pid);
  if (i < 0) return null;
  const seat = room.seats[i] || {}, p = st.players[i];
  const base = (room.lastActAt || 0) + (room.stuck ? T.stuckMs : 0);
  if (seat.bot || p.isBot) { const at = base + (onlyBotsLeft(st) ? T.fastMs : T.botMs); return { kind: 'bot', at: at, show: null, pid: pid, seat: i }; }
  const m = memberOfSeat(room, i), quick = base + T.leftMs, idle = base + T.idleMs;
  if (!m || m.left) return { kind: 'left', at: quick, show: quick, pid: pid, seat: i };
  const awayFrom = lastSeen(room, seat.cid, presence) + T.awayMs;
  const now = typeof t === 'number' ? t : -Infinity;
  if (awayFrom <= now) { const at = Math.max(quick, awayFrom); return { kind: 'away', at: at, show: at, pid: pid, seat: i }; }
  if (awayFrom < idle) return { kind: 'away', at: Math.max(quick, awayFrom), show: idle, pid: pid, seat: i, check: true };
  return { kind: 'idle', at: idle, show: idle, pid: pid, seat: i };
}
function autoPlayAt(room, timing, presence, t) {
  const n = nextAuto(room, timing, presence, t);
  return n && n.kind !== 'bot' ? n.show : null;
}

/* ------------------------------------------------------------------ one automatic step */
function tradeSig(a) { return JSON.stringify([a.to, a.give, a.get]); }
function botMemo(room, pid) {
  room.botMemo = isObj(room.botMemo) ? room.botMemo : {};
  let m = room.botMemo[pid];
  if (!isObj(m)) m = room.botMemo[pid] = { t: 0, lp: -1000, tried: [] };
  return m;
}
// Picks and applies ONE action for the seat whose decision the game waits on. Mutates room.botTurn/botMemo.
// Returns { ok, state, events, action, pid, kind } or { ok:false }.
function autoStep(room, now, timing, presence) {
  const nxt = nextAuto(room, timing, presence, now);
  if (!nxt) return { ok: false, error: 'Nothing to do' };
  const st = room.state, pid = nxt.pid, kind = nxt.kind, A = AI();
  const tkey = st.turn + '/' + (st.round || 0);
  if (!isObj(room.botTurn) || room.botTurn.key !== tkey) room.botTurn = { key: tkey, acts: 0 };
  room.botTurn.acts++;
  let choice = null;
  try {
    if (kind === 'bot') { if (room.botTurn.acts <= TURN_ACT_CAP && A && typeof A.decide === 'function') choice = A.decide(st, pid); }
    else if (A && typeof A.decideIdle === 'function') choice = A.decideIdle(st, pid);
  } catch (e) {
    console.error('[wct] AI threw:', e && e.message);
    choice = null;
  }
  const tries = [];
  if (isObj(choice) && typeof choice.type === 'string') {
    if (choice.type === 'proposeTrade') {
      // Only computer seats may propose, at most once per PROPOSE_EVERY own turns, never the same offer twice.
      const m = botMemo(room, pid), sig = tradeSig(choice);
      if (kind === 'bot' && m.t - m.lp >= PROPOSE_EVERY && m.tried.indexOf(sig) < 0) tries.push(choice);
    } else if (choice.type !== 'endGame') tries.push(choice);
  }
  const fb = fallbackActions(st, pid);
  for (let i = 0; i < tries.length + fb.length; i++) {
    const a = i < tries.length ? tries[i] : fb[i - tries.length];
    const r = applyRules(st, pid, a, now);
    if (!r.ok) continue;
    if (kind === 'bot') {
      const m = botMemo(room, pid);
      if (a.type === 'endTurn') m.t++;
      if (a.type === 'proposeTrade') { m.tried.push(tradeSig(a)); if (m.tried.length > 40) m.tried.shift(); m.lp = m.t; }
    }
    return { ok: true, state: r.state, events: r.events, action: a, pid: pid, kind: kind };
  }
  return { ok: false, error: 'No legal move found for ' + pid, pid: pid, kind: kind };
}

/* ------------------------------------------------------------------ seats */
function pickFrom(pool, pref, used) {
  if (pref && pool.indexOf(pref) >= 0 && used.indexOf(pref) < 0) return pref;
  for (let i = 0; i < pool.length; i++) if (used.indexOf(pool[i]) < 0) return pool[i];
  return pref || pool[0];
}
function pickColor(seats, pref) { return pickFrom(data().COLORS.map(function (c) { return c.toLowerCase(); }), pref, seats.map(function (s) { return s.color; })); }
function pickToken(seats, pref) { return pickFrom(data().TOKENS.map(function (t) { return t.id; }), pref, seats.map(function (s) { return s.token; })); }
function uniqueName(seats, nm) {
  const names = seats.map(function (s) { return s.name.toLowerCase(); });
  if (names.indexOf(nm.toLowerCase()) < 0) return nm;
  for (let k = 2; k < 10; k++) { const c = nm.slice(0, 12).trim() + ' ' + k; if (names.indexOf(c.toLowerCase()) < 0) return c; }
  return nm;
}
function botSeat(seats) {
  const names = seats.map(function (s) { return s.name; });
  let nm = null;
  for (let i = 0; i < BOT_NAMES.length; i++) if (names.indexOf(BOT_NAMES[i]) < 0) { nm = BOT_NAMES[i]; break; }
  return { cid: null, name: nm || ('Bot ' + (seats.length + 1)), token: pickToken(seats, null), color: pickColor(seats, null), bot: true };
}
function humanSeat(seats, cid, prof) {
  return { cid: cid, name: uniqueName(seats, prof.name), token: pickToken(seats, prof.token), color: pickColor(seats, prof.color), bot: false };
}

module.exports = {
  load: load, ready: ready, data: data, engine: E, ai: AI,
  MAX_SEATS: MAX_SEATS, TIMING: TIMING,
  publicState: publicState, createGame: createGame, applyRules: applyRules, fallbackActions: fallbackActions,
  whoMustAct: whoMustAct, playerIndex: playerIndex, nextAuto: nextAuto, autoPlayAt: autoPlayAt, autoStep: autoStep,
  isAway: isAway, lastSeen: lastSeen, freshRng: freshRng,
  botSeat: botSeat, humanSeat: humanSeat
};
