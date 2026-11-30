'use strict';
/* Room service: everything the HTTP API does, independent of HTTP. Server-authoritative: the engine and the
 * computer players run here; browsers send intents and poll for views.
 *
 * Keys (all "wct:"-prefixed; every write sets TTL = 24 h, so an abandoned game vanishes 24 h after its last write):
 *   wct:room:<CODE>   room record JSON (seats, members, rules, full engine state incl. rng/decks, history, chat)
 *   wct:seq:<CODE>    small meta JSON for the cheap poll path: {s: room seq, b: next automatic step / check at (ms) | 0,
 *                     h: host cid, m: [member cids], l: [cids marked left], kk: [removed cids], o: listed lobby,
 *                     g: started, x: closed}
 *   wct:seen:<CODE>   sorted set cid -> last poll time (presence: connected dots, away rule, member cap)
 *   wct:lock:<CODE>   mutation lock (SET NX PX 4000)
 *   wct:open          sorted set code -> last time its host was seen in an open lobby
 *   wct:ad:<CODE>     lobby advert {code, hostName, seats, max}
 *   wct:say:<CODE>, wct:sayu:<CODE>:<cid>   chat budget (per room 4 lines/s, per member 1 line / 1.5 s; ms TTLs)
 *   wct:rl:<kind>:<h> rate-limit counters (create / join per hashed client IP, 10 min windows)
 *
 * Polls are authenticated by a poll token = HMAC-SHA256(server key, code|cid), handed out by create/join and checked
 * before any Redis call (so made-up requests cost nothing). Writes need the member's secret (stored as sha256).
 * Presence: a seated human whose browser has not polled for 30 s counts as away: their decisions are played by the
 * careful stand-in after 3 s (like Leave) until they poll again, and an away host hands the host role to a present
 * seated human. Spectators not seen for 30 s are dropped on the next write (their client rejoins transparently).
 */
const crypto = require('crypto');
const V = require('./validate');
const G = require('./game');

const TTL = 24 * 3600;
const LOCK_MS = 4000;
const LOCK_WAIT_MS = 2000;
const HISTORY_KEEP = 30;
const CHAT_KEEP = 30;
const KICKED_KEEP = 30;
const MAX_MEMBERS = 30;                              // seated members + spectators seen in the last 30 s
const SEEN_FRESH_MS = 15000;                         // "connected" dot
const PRESENCE_LOOKBACK_MS = 10 * 60000;
const OPEN_FRESH_MS = 20000;
const SAY_GAP_MS = 1500;                             // per member
const SAY_ROOM_LIMIT = 4, SAY_ROOM_WINDOW_MS = 1000; // per room
const RECENT_KEEP = 12;                              // applied intent nonces remembered per member
const NONCE_RE = /^[A-Za-z0-9_-]{6,32}$/;
const REJOIN_GRACE_MS = 4000;                        // a "left" member's polls reclaim the seat only after this
const OPEN_PRUNE_EVERY = 20;                         // prune stale open-lobby entries on ~1 in 20 listings
const RATE = { create: [12, 600], join: [60, 600] }; // [max requests, window seconds] per client IP
const VERSION = '1.1.0';

const K = {
  room: function (c) { return 'wct:room:' + c; },
  meta: function (c) { return 'wct:seq:' + c; },
  seen: function (c) { return 'wct:seen:' + c; },
  lock: function (c) { return 'wct:lock:' + c; },
  ad: function (c) { return 'wct:ad:' + c; },
  sayRoom: function (c) { return 'wct:say:' + c; },
  sayMember: function (c, cid) { return 'wct:sayu:' + c + ':' + cid; },
  open: 'wct:open',
  rl: function (kind, id) { return 'wct:rl:' + kind + ':' + id; }
};

class ApiError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra || null; }
}
function noop() {}
function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function toInt(v) {
  if (typeof v === 'string' && /^-?\d{1,15}$/.test(v)) v = parseInt(v, 10);
  return (typeof v === 'number' && isFinite(v) && Math.floor(v) === v) ? v : null;
}
function parseJSON(raw) { try { return JSON.parse(raw); } catch (e) { return null; } }
function parseRoom(raw) {
  const r = parseJSON(raw);
  if (!isObj(r) || !Array.isArray(r.seats) || !isObj(r.members)) throw new ApiError(500, 'This game record is damaged.');
  if (!Array.isArray(r.kicked)) r.kicked = [];
  return r;
}
function isOpen(room) { return !room.started && !room.closed && room.seats.length < G.MAX_SEATS; }
function hostSeatOf(room) {
  for (let i = 0; i < room.seats.length; i++) if (room.seats[i].cid && room.seats[i].cid === room.hostCid) return i;
  return null;
}
function hostName(room) { const i = hostSeatOf(room); return i !== null ? room.seats[i].name : (room.seats[0] ? room.seats[0].name : 'Host'); }
function waitHint(at, t) { return at && at > t ? Math.min(at - t, 60000) : null; }
function pushHistory(room, entry) {
  room.history.push(entry);
  if (room.history.length > HISTORY_KEEP) room.history.splice(0, room.history.length - HISTORY_KEEP);
}
function reindexSeats(room, removed) {
  for (const cid in room.members) {
    const m = room.members[cid];
    if (typeof m.seat === 'number') { if (m.seat === removed) m.seat = null; else if (m.seat > removed) m.seat--; }
  }
}
function remember(list, x, keep) { list = Array.isArray(list) ? list.slice() : []; if (list.indexOf(x) < 0) list.push(x); return list.slice(-keep); }
function newMember(secret, name, t) {
  return { th: V.hashSecret(secret), name: name, seat: null, joinedAt: t, lastSeen: t, recent: [], left: false };
}
function seenOp(code, cid, t) { return { op: 'zadd', key: K.seen(code), score: t, member: cid, ex: TTL }; }
function withSelf(presence, cid, t) {
  const p = new Map(presence || []);
  if (cid) p.set(cid, t);
  return p;
}

function createService(opts) {
  const store = opts.store;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const sleep = opts.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const lockWait = opts.lockWaitMs || LOCK_WAIT_MS;
  const timing = Object.freeze(Object.assign({}, G.TIMING, opts.timing || {}));
  const pollKey = opts.pollKey ? Buffer.from(opts.pollKey) : crypto.randomBytes(32);
  let pingCache = { at: -Infinity, ok: false };

  /* -------------------------------------------------------------- poll tokens */
  function pollToken(code, cid) { return crypto.createHmac('sha256', pollKey).update(code + '|' + cid).digest('base64url'); }
  function tokenOk(code, cid, tok) {
    if (typeof tok !== 'string' || tok.length !== 43 || !cid) return false;
    const a = Buffer.from(tok), b = Buffer.from(pollToken(code, cid));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function needToken(code, cid, tok) {
    if (!tokenOk(code, cid, tok)) throw new ApiError(401, 'This browser is not signed in to that game. Join it again.', { badToken: true });
  }

  /* -------------------------------------------------------------- presence + housekeeping */
  function readPresence(code, t) { return store.zscores(K.seen(code), t - PRESENCE_LOOKBACK_MS); }
  function away(room, cid, presence, t) { return G.isAway(room, cid, presence, t, timing); }
  // Host hand-over (host away >= 30 s, or left) and pruning of spectators not seen for 30 s. Returns true on change.
  function maintain(room, t, presence) {
    if (!presence || room.closed) return false;
    let changed = false;
    if (room.hostCid && away(room, room.hostCid, presence, t) && !(room.state && room.state.phase === 'gameOver')) {
      for (let i = 0; i < room.seats.length; i++) {
        const s = room.seats[i];
        if (s.cid && !s.bot && s.cid !== room.hostCid && !away(room, s.cid, presence, t)) { room.hostCid = s.cid; changed = true; break; }
      }
    }
    for (const cid in room.members) {
      const m = room.members[cid];
      if (m.seat === null && cid !== room.hostCid && G.lastSeen(room, cid, presence) + timing.awayMs <= t) { delete room.members[cid]; changed = true; }
    }
    return changed;
  }
  function memberLoad(room, presence, t) {
    let n = 0;
    for (const cid in room.members) {
      const m = room.members[cid];
      if (typeof m.seat === 'number' || G.lastSeen(room, cid, presence) + timing.awayMs > t) n++;
    }
    return n;
  }
  // When a poll should next run tick(): the next automatic step, or the moment the host would count as away.
  function nextCheck(room, presence, t) {
    const n = G.nextAuto(room, timing, presence, t);
    let b = n ? n.at : 0;
    if (presence && room.hostCid && !room.closed && !(room.state && room.state.phase === 'gameOver')) {
      const hc = away(room, room.hostCid, presence, t) ? t + timing.awayMs : G.lastSeen(room, room.hostCid, presence) + timing.awayMs;
      if (!b || hc < b) b = hc;
    }
    return b;
  }
  function metaOf(room, presence, t) {
    const cids = Object.keys(room.members);
    return { s: room.seq, b: nextCheck(room, presence, t), h: room.hostCid, m: cids,
      l: cids.filter(function (c) { return room.members[c].left; }), kk: room.kicked.slice(-KICKED_KEEP),
      o: isOpen(room) ? 1 : 0, g: room.started ? 1 : 0, x: room.closed ? 1 : 0 };
  }
  // Every write of a room: record + meta (+ open-lobby index bookkeeping), all with fresh 24 h TTLs.
  function writeOps(room, t, presence) {
    room.updatedAt = t;
    const ops = [];
    if (isOpen(room)) {
      ops.push({ op: 'set', key: K.ad(room.code), val: JSON.stringify({ code: room.code, hostName: hostName(room), seats: room.seats.length, max: G.MAX_SEATS }), ex: TTL });
      ops.push({ op: 'zadd', key: K.open, score: t, member: room.code, ex: TTL });
      room.listed = true;
    } else if (room.listed) {
      ops.push({ op: 'del', key: K.ad(room.code) }, { op: 'zrem', key: K.open, member: room.code });
      room.listed = false;
    }
    ops.unshift({ op: 'set', key: K.room(room.code), val: JSON.stringify(room), ex: TTL },
      { op: 'set', key: K.meta(room.code), val: JSON.stringify(metaOf(room, presence, t)), ex: TTL });
    return ops;
  }

  // What one member sees. No secrets and no member ids except the viewer's own.
  function buildView(room, cid, since, t, presence) {
    const m = (cid && room.members[cid]) || null;
    const seat = m && typeof m.seat === 'number' ? m.seat : null;
    const st = room.state;
    const pidAt = function (i) { return st && st.players[i] ? st.players[i].id : null; };
    const rules = { freeParking: !!room.rules.freeParking, roundLimit: room.rules.roundLimit | 0, timeLimitMin: room.rules.timeLimitMin | 0,
      endsAt: st && st.options && typeof st.options.endsAt === 'number' ? st.options.endsAt : null };
    return {
      code: room.code, seq: room.seq, now: t,
      started: !!room.started, closed: !!room.closed, max: G.MAX_SEATS, hostSeat: hostSeatOf(room),
      you: { cid: cid, seat: seat, pid: room.started && seat !== null ? pidAt(seat) : null, isHost: !!cid && cid === room.hostCid,
        spectator: seat === null, kicked: false },
      seats: room.seats.map(function (s, i) {
        const sm = s.cid ? room.members[s.cid] : null, left = !!(sm && sm.left);
        const seen = s.cid ? G.lastSeen(room, s.cid, presence) : 0;
        return { seat: i, pid: pidAt(i), name: s.name, token: s.token, color: s.color, bot: !!s.bot,
          host: !!s.cid && s.cid === room.hostCid, you: !!s.cid && s.cid === cid, left: left,
          away: !s.bot && (left || seen + timing.awayMs <= t),
          connected: s.bot ? true : (!left && seen + SEEN_FRESH_MS > t) };
      }),
      canStart: !room.started && !room.closed && room.seats.length >= 2 && cid === room.hostCid,
      rules: rules,
      state: G.publicState(st),
      history: since >= 0 ? room.history.filter(function (h) { return h.seq > since; }) : [],
      chat: room.chat.map(function (c) { return { n: c.n, pid: c.pid, seat: c.seat, name: c.name, text: c.text, at: c.at }; }),
      autoPlayAt: G.autoPlayAt(room, timing, presence, t)
    };
  }

  async function rateLimit(kind, ip) {
    const lim = RATE[kind];
    if (!lim || !ip || opts.noRateLimit) return;
    const id = crypto.createHash('sha256').update('wct-rl|' + ip).digest('hex').slice(0, 20);
    const n = await store.incr(K.rl(kind, id), lim[1]);
    if (n > lim[0]) throw new ApiError(429, 'Too many requests from this network. Please wait a few minutes.', { retryAfter: lim[1] });
  }

  // Runs fn(room, presence) under the room lock (presence = last polls, read in parallel; the acting member counts
  // as present now). fn returns { write, ok, error, extraOps, ... }. On write: housekeeping, then record + meta +
  // extra ops are committed atomically and only while the lock is still ours (fenced); the lock is then released.
  async function mutate(code, t, self, fn) {
    const presenceP = readPresence(code, t).catch(function (e) { return e; });
    const started = Date.now();
    let lk = null;
    for (let attempt = 0; ; attempt++) {
      lk = await store.lock(K.lock(code), LOCK_MS, K.room(code));
      if (lk) break;
      if (Date.now() - started >= lockWait) { await presenceP; throw new ApiError(503, 'The game is busy. Please retry.', { busy: true }); }
      await sleep(15 + Math.floor(Math.random() * 50) + Math.min(attempt, 6) * 10);
    }
    let done = false;
    try {
      const pr = await presenceP;
      if (pr instanceof Error) throw pr;
      const presence = withSelf(pr, self, t);
      if (!lk.val) throw new ApiError(404, 'That game was not found. It may have ended or expired.', { gone: true });
      const room = parseRoom(lk.val);
      const out = fn(room, presence) || {};
      if (out.write) {
        maintain(room, t, presence);
        done = await store.commit(K.lock(code), lk.token, writeOps(room, t, presence).concat(out.extraOps || []), true);
        if (!done) throw new ApiError(503, 'The game is busy. Please retry.', { busy: true });
      }
      out.room = room; out.presence = presence;
      return out;
    } finally {
      if (!done) await store.unlock(K.lock(code), lk.token).catch(noop);
    }
  }
  function fail(error) { return { write: false, ok: false, error: error }; }
  function auth(room, body) {
    if (!V.validCid(body.cid) || !V.validSecret(body.secret)) throw new ApiError(401, 'Missing or malformed credentials.');
    if (room.kicked.indexOf(body.cid) >= 0) throw new ApiError(403, 'The host removed you from this game.', { kicked: true });
    const m = room.members[body.cid];
    if (!m || !V.secretMatches(body.secret, m.th)) throw new ApiError(403, 'Those credentials do not belong to this game.', { rejoin: true });
    return m;
  }
  function needCode(c) {
    const code = V.normalizeCode(c);
    if (!code) throw new ApiError(400, 'Enter a valid game code, like K7QX.');
    return code;
  }
  function since(v) { const n = toInt(v); return n !== null && n >= -1 ? n : -1; }
  function nonceOf(body) { return typeof body.nonce === 'string' && NONCE_RE.test(body.nonce) ? body.nonce : null; }
  function respond(out, cid, sinceSeq, t) {
    const res = { ok: out.ok !== false, seq: out.room.seq, view: buildView(out.room, cid, sinceSeq, t, out.presence) };
    if (out.ok === false) res.error = out.error;
    if (out.dup) res.dup = true;
    const n = G.nextAuto(out.room, timing, out.presence, t);
    res.wait = waitHint(n ? n.at : 0, t);
    return res;
  }

  /* -------------------------------------------------------------- operations */
  async function health() {
    const engine = G.ready();
    const t = Date.now();
    if (t - pingCache.at > 30000) {
      let ok = false;
      try { ok = await store.ping(); } catch (e) { ok = false; console.error('[wct] store ping failed:', errText(e)); }
      pingCache = { at: t, ok: ok };
    }
    return { ok: true, store: !!(pingCache.ok && engine), version: VERSION };
  }

  // Usually 1 Redis command (no lobbies) or 2 (range + adverts); responses are also CDN-cached for 2 s.
  async function open() {
    const t = now();
    if (opts.alwaysPrune || Math.random() * OPEN_PRUNE_EVERY < 1) await store.zremrangebyscore(K.open, -Infinity, t - OPEN_FRESH_MS);
    const codes = (await store.zrangeByScore(K.open, t - OPEN_FRESH_MS, Infinity)).slice(-40).reverse();
    if (!codes.length) return { ok: true, games: [] };
    const ads = await store.mget(codes.map(K.ad));
    const games = [];
    ads.forEach(function (raw) {
      const a = raw ? parseJSON(raw) : null;
      if (isObj(a) && typeof a.code === 'string' && a.seats < a.max) games.push({ code: a.code, hostName: String(a.hostName || 'Host'), seats: a.seats | 0, max: a.max | 0 });
    });
    return { ok: true, games: games.slice(0, 30) };
  }

  async function create(body, ip) {
    await rateLimit('create', ip);
    const prof = V.sanitizeProfile(body.profile);
    const t = now();
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = V.newCode();
      const lk = await store.lock(K.lock(code), LOCK_MS, K.meta(code));
      if (!lk) continue;
      if (lk.val) { await store.unlock(K.lock(code), lk.token).catch(noop); continue; }   // code in use
      const cid = V.newCid(), secret = V.newSecret();
      const seat = G.humanSeat([], cid, prof);
      const room = {
        v: 1, code: code, createdAt: t, updatedAt: t, hostCid: cid,
        seats: [seat], rules: { freeParking: false, roundLimit: 0, timeLimitMin: 0 },
        started: false, closed: false, state: null, seq: 1, lastActAt: t, stuck: 0,
        history: [], chat: [], chatN: 0, members: {}, kicked: [], listed: false, botMemo: {}, botTurn: null
      };
      const m = room.members[cid] = newMember(secret, seat.name, t);
      m.seat = 0;
      const presence = withSelf(null, cid, t);
      const ok = await store.commit(K.lock(code), lk.token, writeOps(room, t, presence).concat([seenOp(code, cid, t)]), true);
      if (!ok) continue;
      return { ok: true, code: code, cid: cid, secret: secret, pollToken: pollToken(code, cid), seat: 0, seq: room.seq,
        view: buildView(room, cid, -1, t, presence), wait: null };
    }
    throw new ApiError(503, 'Could not open a new game right now. Please try again.');
  }

  async function join(body, ip) {
    const code = needCode(body.code);
    const prof = V.sanitizeProfile(body.profile);
    const reclaim = V.validCid(body.cid) && V.validSecret(body.secret);
    await rateLimit('join', ip);                         // also for reclaims: made-up credentials must not bypass it
    const t = now();
    let cid = null, secret = null;
    const out = await mutate(code, t, reclaim ? body.cid : null, function (room, presence) {
      if (room.closed) throw new ApiError(410, 'The host closed this game.', { closed: true });
      if (reclaim && room.kicked.indexOf(body.cid) >= 0) throw new ApiError(403, 'The host removed you from this game.', { kicked: true });
      let m = reclaim ? room.members[body.cid] : null;
      if (m && V.secretMatches(body.secret, m.th)) {
        cid = body.cid; secret = body.secret;
        m.left = false; m.lastSeen = t;
        if (!room.started && m.seat === null && room.seats.length < G.MAX_SEATS) {
          room.seats.push(G.humanSeat(room.seats, cid, prof));
          m.seat = room.seats.length - 1; m.name = room.seats[m.seat].name;
        }
      } else {
        presence.delete(body.cid);
        const seated = !room.started && room.seats.length < G.MAX_SEATS;
        if (!seated && memberLoad(room, presence, t) >= MAX_MEMBERS) throw new ApiError(403, 'This game has no room for more spectators.', { full: true });
        cid = V.newCid(); secret = V.newSecret();
        m = room.members[cid] = newMember(secret, prof.name, t);
        presence.set(cid, t);
        if (seated) {
          room.seats.push(G.humanSeat(room.seats, cid, prof));
          m.seat = room.seats.length - 1; m.name = room.seats[m.seat].name;
        }
      }
      room.seq++;
      return { write: true, ok: true, extraOps: [seenOp(code, cid, t)] };
    });
    const res = respond(out, cid, -1, t);
    res.code = code; res.cid = cid; res.secret = secret; res.pollToken = pollToken(code, cid); res.seat = res.view.you.seat;
    return res;
  }

  async function lobby(body) {
    const code = needCode(body.code);
    const cmd = body.cmd;
    if (!isObj(cmd) || typeof cmd.type !== 'string') throw new ApiError(400, 'Missing lobby command.');
    const nonce = nonceOf(body);
    const t = now();
    const out = await mutate(code, t, body.cid, function (room) {
      const m = auth(room, body);
      if (nonce && Array.isArray(m.recent) && m.recent.indexOf(nonce) >= 0) return { write: false, ok: true, dup: true };
      if (body.cid !== room.hostCid) return fail('Only the host can change the table.');
      if (room.closed) throw new ApiError(410, 'The host closed this game.', { closed: true });
      if (room.started) return fail('The game has already started.');
      const extra = [seenOp(code, body.cid, t)];
      switch (cmd.type) {
        case 'addBot':
          if (room.seats.length >= G.MAX_SEATS) return fail('The table is full.');
          room.seats.push(G.botSeat(room.seats));
          break;
        case 'removeSeat': {
          const i = toInt(cmd.seat);
          if (i === null || i < 1 || i >= room.seats.length) return fail('There is no such seat.');
          const s = room.seats[i];
          room.seats.splice(i, 1);
          reindexSeats(room, i);
          if (s.cid) {                       // a removed player leaves the room entirely (frees the member slot)
            delete room.members[s.cid];
            room.kicked = remember(room.kicked, s.cid, KICKED_KEEP);
            extra.push({ op: 'zrem', key: K.seen(code), member: s.cid });
          }
          break;
        }
        case 'rules':
          room.rules = V.sanitizeRules(cmd.rules);
          break;
        case 'start': {
          if (room.seats.length < 2) return fail('You need at least 2 players.');
          let st;
          try { st = G.createGame(room.seats, room.rules, t, G.freshRng()); }
          catch (e) { console.error('[wct] createGame failed:', errText(e)); return fail('Could not start the game.'); }
          room.state = st; room.started = true; room.startedAt = t; room.lastActAt = t; room.stuck = 0; room.history = [];
          break;
        }
        default:
          return fail('Unknown lobby command.');
      }
      if (nonce) m.recent = remember(m.recent, nonce, RECENT_KEEP);
      room.seq++;
      return { write: true, ok: true, extraOps: extra };
    });
    return respond(out, body.cid, -1, t);
  }

  async function act(body) {
    const code = needCode(body.code);
    const action = V.sanitizeAction(body.action);
    // nonce: random per intent, reused on retries -> applied at most once (also across two tabs of one seat)
    const nonce = nonceOf(body);
    const sinceSeq = since(body.since);
    const t = now();
    const out = await mutate(code, t, body.cid, function (room) {
      const m = auth(room, body);
      if (!room.started || !room.state) return fail('The game has not started yet.');
      if (nonce && Array.isArray(m.recent) && m.recent.indexOf(nonce) >= 0) return { write: false, ok: true, dup: true };
      if (m.seat === null || !room.seats[m.seat]) return fail("You're watching this game.");
      if (!action) return fail('That action was not understood.');
      if (action.type === 'endGame' && body.cid !== room.hostCid) return fail('Only the host can end the game.');
      if (room.seats[m.seat].bot) return fail('That seat is played by the computer.');
      const pid = room.state.players[m.seat].id;
      const r = G.applyRules(room.state, pid, action, t);
      if (!r.ok) return fail(r.error);
      room.state = r.state; room.seq++; room.lastActAt = t; room.stuck = 0;
      pushHistory(room, { seq: room.seq, s: r.state.seq, by: pid, events: r.events });
      m.left = false; m.lastSeen = t;
      if (nonce) m.recent = remember(m.recent, nonce, RECENT_KEEP);
      return { write: true, ok: true, extraOps: [seenOp(code, body.cid, t)] };
    });
    return respond(out, body.cid, sinceSeq, t);
  }

  // Chat: the poll token is checked first (no Redis), then a one-command budget gate; only accepted lines take the
  // room lock and rewrite the room (at most 4 per second per room, one per 1.5 s per member).
  async function say(body, token) {
    const code = needCode(body.code);
    const text = V.cleanText(body.text, V.SAY_MAX);
    if (!text) throw new ApiError(400, 'Type a message first.');
    if (!V.validCid(body.cid)) throw new ApiError(401, 'Missing or malformed credentials.');
    needToken(code, body.cid, token);
    const sinceSeq = since(body.since);
    const g = await store.gate(K.sayMember(code, body.cid), SAY_GAP_MS, K.sayRoom(code), SAY_ROOM_LIMIT, SAY_ROOM_WINDOW_MS);
    if (g === 1) return { ok: false, error: 'Slow down a little.' };
    if (g === 2) return { ok: false, error: 'The table is chatting too fast. Try again in a moment.' };
    const t = now();
    const out = await mutate(code, t, body.cid, function (room) {
      const m = auth(room, body);
      const seat = typeof m.seat === 'number' ? m.seat : null;
      const pid = seat !== null && room.state && room.state.players[seat] ? room.state.players[seat].id : null;
      room.chatN = (room.chatN | 0) + 1;
      room.chat.push({ n: room.chatN, cid: body.cid, pid: pid, seat: seat, name: seat !== null && room.seats[seat] ? room.seats[seat].name : m.name, text: text, at: t });
      if (room.chat.length > CHAT_KEEP) room.chat.splice(0, room.chat.length - CHAT_KEEP);
      room.seq++;
      return { write: true, ok: true, extraOps: [seenOp(code, body.cid, t)] };
    });
    return respond(out, body.cid, sinceSeq, t);
  }

  async function leave(body) {
    const code = needCode(body.code);
    const t = now();
    const out = await mutate(code, t, null, function (room) {
      const m = auth(room, body);
      const cid = body.cid;
      if (!room.started) {
        if (cid === room.hostCid) room.closed = true;
        else {
          if (typeof m.seat === 'number') { room.seats.splice(m.seat, 1); reindexSeats(room, m.seat); }
          delete room.members[cid];
        }
      } else if (m.seat === null) {
        delete room.members[cid];            // a spectator just goes
      } else {
        m.left = true; m.leftAt = t;         // a player keeps the seat (to come back); the stand-in plays it meanwhile
        if (cid === room.hostCid) {
          for (let i = 0; i < room.seats.length; i++) {
            const s = room.seats[i], sm = s.cid ? room.members[s.cid] : null;
            if (s.cid && s.cid !== cid && sm && !sm.left && !s.bot) { room.hostCid = s.cid; break; }
          }
        }
      }
      room.seq++;
      return { write: true, ok: true, extraOps: [{ op: 'zrem', key: K.seen(code), member: cid }] };
    });
    return { ok: true, seq: out.room.seq, closed: !!out.room.closed };
  }

  // GET poll. The token is checked before any Redis call. Cheap path: one small GET when nothing changed and no
  // automatic step or presence check is due.
  async function poll(q, token) {
    const code = needCode(q.code);
    const cid = V.validCid(q.cid) ? q.cid : null;
    if (!cid) throw new ApiError(400, 'Missing player id.');
    needToken(code, cid, token);
    const sinceSeq = since(q.since);
    const t = now();
    const metaRaw = await store.get(K.meta(code));
    const meta = metaRaw ? parseJSON(metaRaw) : null;
    if (!isObj(meta)) throw new ApiError(404, 'That game was not found. It may have ended or expired.', { gone: true });
    if (meta.x) throw new ApiError(410, 'The host closed this game.', { closed: true });
    if (Array.isArray(meta.kk) && meta.kk.indexOf(cid) >= 0) throw new ApiError(403, 'The host removed you from this game.', { kicked: true });
    if (!Array.isArray(meta.m) || meta.m.indexOf(cid) < 0) throw new ApiError(403, 'Join the game first.', { rejoin: true });
    let touchP = null;
    if (q.seen === '1') {
      const ops = [seenOp(code, cid, t)];
      if (meta.o && meta.h === cid) ops.push({ op: 'zadd', key: K.open, score: t, member: code, ex: TTL });
      touchP = store.batch(ops).catch(function (e) { console.error('[wct] presence write failed:', errText(e)); });
    }
    let out = null;
    if (Array.isArray(meta.l) && meta.l.indexOf(cid) >= 0) out = await rejoinByPoll(code, cid, t);
    if (!out && meta.b && t >= meta.b) out = await tick(code, cid, t, meta.b);
    if (!out && sinceSeq === meta.s && q.full !== '1') {
      await touchP;
      return { ok: true, seq: meta.s, unchanged: true, wait: waitHint(meta.b, t) };
    }
    if (!out) {
      const both = await Promise.all([store.get(K.room(code)), readPresence(code, t)]);
      if (!both[0]) throw new ApiError(404, 'That game was not found. It may have ended or expired.', { gone: true });
      out = { room: parseRoom(both[0]), presence: withSelf(both[1], cid, t) };
    }
    if (out.room.kicked.indexOf(cid) >= 0) throw new ApiError(403, 'The host removed you from this game.', { kicked: true });
    if (!out.room.members[cid]) throw new ApiError(403, 'Join the game first.', { rejoin: true });
    if (out.room.closed) throw new ApiError(410, 'The host closed this game.', { closed: true });
    await touchP;
    return respond({ ok: true, room: out.room, presence: out.presence }, cid, sinceSeq, t);
  }

  // A member marked "left" (pressed Leave) is polling again: give the seat back (not for a poll already under way).
  async function rejoinByPoll(code, cid, t) {
    try {
      const out = await mutate(code, t, cid, function (room) {
        const m = room.members[cid];
        if (!m || !m.left || t - (m.leftAt || 0) < REJOIN_GRACE_MS) return { write: false };
        m.left = false; m.lastSeen = t; room.seq++;
        return { write: true, extraOps: [seenOp(code, cid, t)] };
      });
      return out.write ? out : null;
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) return null;     // busy: the next poll retries
      throw e;
    }
  }

  // At most one automatic step per call (computer seat; idle human after 60 s; away or departed human after 3 s),
  // plus housekeeping (host hand-over, spectator pruning) and a fresh "next check" time. Single lock attempt: if
  // another request holds the lock, it sees the step through.
  async function tick(code, self, t, metaB) {
    const both = await Promise.all([store.lock(K.lock(code), LOCK_MS, K.room(code)), readPresence(code, t).catch(function (e) { return e; })]);
    const lk = both[0];
    if (!lk) return null;
    let done = false;
    try {
      if (both[1] instanceof Error) throw both[1];
      if (!lk.val) return null;
      const presence = withSelf(both[1], self, t);
      const room = parseRoom(lk.val);
      let changed = maintain(room, t, presence);
      const nxt = G.nextAuto(room, timing, presence, t);
      if (nxt && t >= nxt.at) {
        const r = G.autoStep(room, t, timing, presence);
        if (r.ok) {
          room.state = r.state; room.seq++; room.lastActAt = t; room.stuck = 0;
          const h = { seq: room.seq, s: r.state.seq, by: r.pid, events: r.events };
          if (r.kind !== 'bot') h.auto = r.kind;
          pushHistory(room, h);
        } else {
          room.stuck = (room.stuck | 0) + 1; room.lastActAt = t;
          console.warn('[wct] no legal automatic move in ' + code + ' for ' + r.pid);
        }
        changed = true;
      }
      if (!changed && nextCheck(room, presence, t) === metaB) return { room: room, presence: presence };
      done = await store.commit(K.lock(code), lk.token, writeOps(room, t, presence), true);
      return done ? { room: room, presence: presence } : null;
    } finally {
      if (!done) await store.unlock(K.lock(code), lk.token).catch(noop);
    }
  }

  return { health: health, open: open, create: create, join: join, lobby: lobby, act: act, say: say, leave: leave, poll: poll,
    store: store, timing: timing, pollToken: pollToken };
}

// Error text safe for logs: no request bodies (Upstash errors echo the command), bounded length.
function errText(e) {
  const s = String((e && e.message) || e || 'error');
  return s.split(', command was:')[0].slice(0, 200);
}

module.exports = { createService: createService, ApiError: ApiError, K: K, TTL: TTL, VERSION: VERSION, errText: errText };
