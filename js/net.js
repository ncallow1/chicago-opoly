/* js/net.js — CHI.Net: shared online helpers (state codec + input sanitizers). No game rules live here.
 *
 * Online play ships only on the public site, through CHI.NetHttp (js/net-http.js: server-authoritative over HTTP).
 * The earlier claude.ai `room` transport is retired: CHI.Net.available() resolves false, host()/join() reject with
 * code 'unavailable' and watchOpenGames(cb) reports [] once, so nothing here ever opens a connection.
 *
 * Still provided (used by js/app.js, available to js/net-http.js):
 *   sanitizeAction(a)   fresh, schema-checked copy of an action that came from another browser, or null
 *   sanitizeProfile(p)  { name <= 14 chars (cleaned), color '#rrggbb' from CHI.DATA.COLORS-ish, token id }
 *   sanitizeRules(r)    { freeParking, roundLimit 0..500, timeLimitMin 0..1440, endsAt: null }
 *   normalizeCode(s)    'k7-qx' -> 'K7QX' (4-5 chars of ABCDEFGHJKLMNPQRSTUVWXYZ23456789) or null
 *   cleanName / cleanText  strip control + bidi characters, collapse whitespace, clamp code points
 *   clientId()          per-tab random id 'c' + 10 base36 (sessionStorage), identifier-safe
 *   encodeState(state, {maxBytes?, logLines?}) / decodeState(x)
 *       compact JSON-able encoding of a game state. Dropped: rng, decks. Log: newest <= 10 lines (fewer when
 *       over maxBytes, each <= 240 chars). Player/pid references become seat indexes; colour/token table indexes;
 *       the 28 ownable lots one 28-char string; events compact rows (incl. pay.toPot / gameOver.reason).
 *       Off-schema fields fall back to short JSON strings so round trips stay exact; pot, round and options are
 *       carried; every string <= 1000 bytes. Over budget it drops, in order: oldest log lines, top-level extras,
 *       debt.resume (engine-private), then events. decodeState never throws (null on malformed input) and its
 *       result works with the UI and the Engine read-only helpers.
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  /* ------------------------------------------------------------------ constants */
  var CODE_RE = /^[A-HJ-NP-Z2-9]{4,5}$/;
  var ROOM_PREFIX = 'chi-';
  var BUDGET = 3600;            // target size of the merged host presence (hard limit 4096)
  var STR_MAX = 1000;           // bytes per string (platform limit 1 KiB)
  var NAME_MAX = 14;
  var SAY_MAX = 80;
  var LOG_LINES = 10;
  var LOG_TEXT_MAX = 240;
  var MAX_SEATS = 6;
  var A91 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+,-./:;<=>?@[]^_`{|}~';
  var PHASES = ['preRoll', 'buy', 'auction', 'debt', 'postRoll', 'gameOver'];
  var DECKS = ['chance', 'chest'];
  // cids become keys of the host's `ak` map, and presence keys must be plain identifiers: letters/digits/_ only
  var CID_RE = /^[A-Za-z_][A-Za-z0-9_]{3,31}$/;
  var COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  var TOKEN_RE = /^[A-Za-z0-9_-]{1,24}$/;
  var PID_RE = /^[A-Za-z0-9_-]{1,12}$/;
  var SAFE_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,31}$/;
  // control chars, zero-width/bidi controls, line/paragraph separators, BOM, interlinear annotation marks
  var CTRL_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;
  var LONE_SURR_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

  /* ------------------------------------------------------------------ small helpers */
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function isInt(x, lo, hi) {
    return typeof x === 'number' && isFinite(x) && Math.floor(x) === x &&
      (lo == null || x >= lo) && (hi == null || x <= hi);
  }
  function isNum(x) { return typeof x === 'number' && isFinite(x); }
  function badKey(k) { return k === '__proto__' || k === 'constructor' || k === 'prototype'; }
  function need(c) { if (!c) throw new Error('bad'); }
  function toIntLoose(v) { return (typeof v === 'string' && /^-?\d{1,9}$/.test(v)) ? parseInt(v, 10) : v; }

  function utf8Len(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        var d = s.charCodeAt(i + 1);
        if (d >= 0xDC00 && d <= 0xDFFF) { n += 4; i++; } else n += 3;
      } else n += 3;
    }
    return n;
  }
  function jsonBytes(v) { var s = JSON.stringify(v); return s === undefined ? 0 : utf8Len(s); }
  function safeJSON(v) { try { var s = JSON.stringify(v); return typeof s === 'string' ? s : null; } catch (e) { return null; } }
  function parseJSON(s) { if (typeof s !== 'string' || s.length > 4000) return undefined; try { return JSON.parse(s); } catch (e) { return undefined; } }

  // Plain-data copy of untrusted JSON: objects/arrays/primitives only, safe keys, bounded depth.
  function plain(v, depth) {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v === 'string') return stripCtl(v, 400);
    if (depth > 6) return null;
    if (Array.isArray(v)) { var a = []; for (var i = 0; i < v.length && i < 64; i++) a.push(plain(v[i], depth + 1)); return a; }
    if (isObj(v)) {
      var o = {};
      for (var k in v) if (own(v, k) && SAFE_KEY_RE.test(k) && !badKey(k)) o[k] = plain(v[k], depth + 1);
      return o;
    }
    return null;
  }
  function plainObj(json) { var v = parseJSON(json); return isObj(v) ? plain(v, 0) : null; }

  // Removes control/bidi characters and lone surrogates; clamps to max code points. No whitespace collapsing.
  function stripCtl(s, max) {
    if (typeof s !== 'string') s = s == null ? '' : String(s);
    s = s.replace(CTRL_RE, '').replace(LONE_SURR_RE, '$1');
    if (s.length > max) { var cps = Array.from(s); if (cps.length > max) s = cps.slice(0, max).join(''); }
    return s;
  }
  // User-typed text (names, chat): stripCtl + collapse whitespace + trim.
  function cleanText(s, max) {
    if (typeof s !== 'string') s = s == null ? '' : String(s);
    s = s.replace(CTRL_RE, ' ').replace(LONE_SURR_RE, '$1').replace(/\s+/g, ' ').trim();
    var cps = Array.from(s);
    if (cps.length > max) s = cps.slice(0, max).join('').trim();
    return s;
  }
  function cleanName(s) { return cleanText(s, NAME_MAX); }

  function D() { return CHI.DATA || {}; }
  function OWN() { return D().OWNABLE || []; }
  function COLORS() { return D().COLORS || ['#e4002b']; }
  function TOKENS() { return D().TOKENS || [{ id: 'hotdog' }]; }
  function tokenIdx(t) { var T = TOKENS(); for (var i = 0; i < T.length; i++) if (T[i].id === t) return i; return -1; }
  function validCid(c) { return typeof c === 'string' && CID_RE.test(c); }
  function validColor(c) { return typeof c === 'string' && COLOR_RE.test(c); }
  function validToken(t) { return tokenIdx(t) >= 0; }

  function rand32() {
    try {
      var c = root.crypto;
      if (c && typeof c.getRandomValues === 'function') { var a = new Uint32Array(1); c.getRandomValues(a); return a[0] >>> 0; }
    } catch (e) { /* fall through */ }
    return (Math.random() * 4294967296) >>> 0;
  }
  function randomId(n) { var s = ''; while (s.length < n) s += rand32().toString(36); return s.slice(0, n); }
  function normalizeCode(s) {
    if (typeof s !== 'string') return null;
    s = s.toUpperCase().replace(/[\s\-_.]/g, '');
    if (s.indexOf(ROOM_PREFIX.toUpperCase().replace('-', '')) === 0 && s.length > 5) s = s.slice(3);
    return CODE_RE.test(s) ? s : null;
  }

  function mkErr(code, msg) { var e = new Error(msg); e.code = code; return e; }

  /* ------------------------------------------------------------------ storage */
  function store(kind) { try { return root[kind] || null; } catch (e) { return null; } }
  function sGet(kind, key) { try { var s = store(kind); var v = s && s.getItem(key); return v == null ? null : JSON.parse(v); } catch (e) { return null; } }
  function sSet(kind, key, val) { try { var s = store(kind); if (!s) return false; s.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; } }

  var tabCid = null;
  function clientId() {
    if (tabCid) return tabCid;
    var c = sGet('sessionStorage', 'wct.cid');
    if (!validCid(c)) { c = 'c' + randomId(10); sSet('sessionStorage', 'wct.cid', c); }
    tabCid = c;
    return c;
  }

  /* ------------------------------------------------------------------ sanitizers (shared with app.js) */
  function sanitizeProfile(p) {
    p = isObj(p) ? p : {};
    var T = TOKENS();
    return {
      name: cleanName(p.name) || 'Player',
      color: validColor(p.color) ? p.color : COLORS()[0],
      token: validToken(p.token) ? p.token : T[0].id
    };
  }
  function sanitizeRules(r) {
    r = isObj(r) ? r : {};
    var rl = toIntLoose(r.roundLimit), tl = toIntLoose(r.timeLimitMin);
    return {
      freeParking: r.freeParking === true || r.freeParking === 'true' || r.freeParking === 1,
      roundLimit: isInt(rl, 0, 500) ? rl : 0,
      timeLimitMin: isInt(tl, 0, 1440) ? tl : 0,
      endsAt: null
    };
  }
  function cleanOffer(o) {
    if (o == null) o = {};
    if (!isObj(o)) return null;
    var cash = o.cash == null ? 0 : toIntLoose(o.cash), jc = o.jailCards == null ? 0 : toIntLoose(o.jailCards);
    var props = o.props == null ? [] : o.props;
    if (!isInt(cash, 0, 1e7) || !isInt(jc, 0, 4) || !Array.isArray(props) || props.length > 28) return null;
    var seen = {}, list = [];
    for (var i = 0; i < props.length; i++) {
      var v = toIntLoose(props[i]);
      if (!isInt(v, 0, 39) || seen[v]) return null;
      seen[v] = 1; list.push(v);
    }
    return { cash: cash, props: list, jailCards: jc };
  }
  var ACTION_PARAMS = {
    roll: { power: 'unit', spin: 'signed' }, buy: {}, auction: {}, pass: {}, endTurn: {}, payJail: {}, useJailCard: {},
    cancelTrade: {}, payDebt: { bills: 'bills' }, bankrupt: {},
    breakBill: { denom: 'money' }, tidyBills: {},
    bid: { amount: 'money' },
    build: { idx: 'idx' }, sell: { idx: 'idx' }, mortgage: { idx: 'idx' }, unmortgage: { idx: 'idx' },
    proposeTrade: { to: 'pid', give: 'offer', get: 'offer' },
    respondTrade: { accept: 'bool' },
    endGame: { reason: 'reason' }
  };
  // Returns a fresh, schema-checked copy of an action received from another browser, or null.
  function sanitizeAction(a) {
    if (!isObj(a) || typeof a.type !== 'string') return null;
    var t = a.type, out = { type: t }, k, v;
    if (!own(ACTION_PARAMS, t)) {
      if (!/^[A-Za-z]{1,24}$/.test(t)) return null;
      for (k in a) {
        if (!own(a, k) || k === 'type' || !SAFE_KEY_RE.test(k) || badKey(k)) continue;
        v = a[k];
        if (typeof v === 'boolean' || isInt(v, -1e9, 1e9) || (typeof v === 'string' && v.length <= 40)) out[k] = typeof v === 'string' ? stripCtl(v, 40) : v;
      }
      return out;
    }
    var spec = ACTION_PARAMS[t];
    for (k in spec) {
      v = a[k];
      switch (spec[k]) {
        case 'money': v = toIntLoose(v); if (!isInt(v, 0, 1e7)) return null; out[k] = v; break;
        case 'idx': v = toIntLoose(v); if (!isInt(v, 0, 39)) return null; out[k] = v; break;
        case 'pid': if (typeof v !== 'string' || !PID_RE.test(v)) return null; out[k] = v; break;
        case 'bool': if (typeof v !== 'boolean') return null; out[k] = v; break;
      case 'unit': if (typeof v === 'number' && isFinite(v)) out[k] = Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)); break;   // optional
      case 'signed': if (typeof v === 'number' && isFinite(v)) out[k] = Math.max(-1, Math.min(1, Math.round(v * 1000) / 1000)) || 0; break;
      case 'bills':                                                                                   // optional: 7 bill counts
        if (v === undefined || v === null) break;
        if (!Array.isArray(v) || v.length !== 7) return null;
        for (var bi = 0; bi < 7; bi++) if (!isInt(v[bi], 0, 100000)) return null;
        out[k] = v.slice(); break;
        case 'offer': v = cleanOffer(v); if (!v) return null; out[k] = v; break;
        case 'reason': if (v !== undefined && v !== null) { if (typeof v !== 'string' || !/^[a-z]{1,12}$/.test(v)) return null; out[k] = v; } break;
      }
    }
    return out;
  }

  /* ================================================================== STATE CODEC */
  var P_KEYS = ['id', 'name', 'color', 'token', 'isBot', 'cash', 'pos', 'inJail', 'jailTurns', 'jailCards', 'bankrupt'];
  var S_KEYS = ['v', 'seq', 'rng', 'players', 'props', 'bank', 'turn', 'phase', 'dice', 'doublesCount', 'canRollAgain',
    'pending', 'auction', 'debt', 'trade', 'decks', 'lastCard', 'events', 'log', 'winner', 'options', 'pot', 'round'];
  var OPT_KEYS = ['startCash', 'freeParking', 'roundLimit', 'timeLimitMin', 'endsAt'];

  function keysOnly(o, keys) { for (var k in o) if (own(o, k) && keys.indexOf(k) < 0) return false; return true; }
  function extrasOf(o, keys) {
    var ex = null;
    for (var k in o) if (own(o, k) && keys.indexOf(k) < 0 && o[k] !== undefined) { ex = ex || {}; ex[k] = o[k]; }
    return ex;
  }
  function jsonField(v, maxBytes) { var s = safeJSON(v); return (s !== null && utf8Len(s) <= (maxBytes || STR_MAX)) ? s : null; }
  function mergeExtras(target, json, known) {
    var o = plainObj(json); if (!o) return;
    for (var k in o) if (own(o, k) && (known.indexOf(k) < 0 || k === 'jailCards')) target[k] = o[k];
  }
  function clipStr(s, maxBytes) {
    s = String(s);
    if (utf8Len(s) <= maxBytes) return s;
    var cps = Array.from(s);
    while (cps.length && utf8Len(cps.join('')) > maxBytes - 3) cps.pop();
    return cps.join('') + '…';
  }
  function idxStr(list) {          // board indexes 0..39 -> short string
    if (!Array.isArray(list)) return null;
    var s = '';
    for (var i = 0; i < list.length; i++) { if (!isInt(list[i], 0, 39)) return null; s += A91.charAt(list[i]); }
    return s;
  }
  function strIdx(s) {
    need(typeof s === 'string' && s.length <= 40);
    var out = [];
    for (var i = 0; i < s.length; i++) { var c = A91.indexOf(s.charAt(i)); need(c >= 0 && c <= 39); out.push(c); }
    return out;
  }

  // ---- events: compact rows. Field kinds: P pid, Q pid|null, I int, B bool, D dice pair, S short string,
  //      K deck, C creditor (pid|null|'many'),
  //      F optional `true` flags packed into one trailing bitmask (omitted when 0; spec[2] lists the flag names),
  //      R optional trailing short string (omitted when absent). F / R must be the last field of a row.
  var EV = {
    dice: ['d', ['pid', 'P'], ['d', 'D']],
    move: ['m', ['pid', 'P'], ['from', 'I'], ['to', 'I'], ['path', 'S']],
    card: ['c', ['pid', 'P'], ['deck', 'K'], ['id', 'S']],
    pay: ['p', ['from', 'Q'], ['to', 'Q'], ['amount', 'I'], ['', 'F', ['pot', 'toPot']]],
    buy: ['y', ['pid', 'P'], ['idx', 'I'], ['price', 'I']],
    build: ['u', ['pid', 'P'], ['idx', 'I'], ['houses', 'I']],
    sell: ['s', ['pid', 'P'], ['idx', 'I'], ['houses', 'I']],
    mortgage: ['g', ['pid', 'P'], ['idx', 'I'], ['on', 'B']],
    jail: ['j', ['pid', 'P'], ['in', 'B']],
    passGo: ['o', ['pid', 'P']],
    auctionEnd: ['a', ['idx', 'I'], ['winner', 'Q'], ['price', 'I']],
    trade: ['t', ['from', 'P'], ['to', 'P'], ['result', 'S']],
    bankrupt: ['k', ['pid', 'P'], ['creditor', 'C']],
    gameOver: ['w', ['winner', 'Q'], ['reason', 'R']]
  };
  var EV_BY_CODE = {};
  Object.keys(EV).forEach(function (t) { EV_BY_CODE[EV[t][0]] = t; });

  function encEvent(ev, ix) {
    if (!isObj(ev) || typeof ev.type !== 'string') return null;
    var spec = own(EV, ev.type) ? EV[ev.type] : null;
    if (spec) {
      var row = [spec[0]], keys = ['type'], ok = true, i, v;
      for (var f = 1; f < spec.length && ok; f++) {
        var name = spec[f][0], kind = spec[f][1];
        v = ev[name];
        if (kind !== 'F') keys.push(name);
        switch (kind) {
          case 'P': i = ix(v); if (i < 0) ok = false; else row.push(i); break;
          case 'Q': if (v === null) row.push(-1); else { i = ix(v); if (i < 0) ok = false; else row.push(i); } break;
          case 'I': if (isInt(v, -1e9, 1e9)) row.push(v); else ok = false; break;
          case 'B': if (typeof v === 'boolean') row.push(v ? 1 : 0); else ok = false; break;
          case 'D': if (Array.isArray(v) && v.length === 2 && isInt(v[0], 0, 99) && isInt(v[1], 0, 99)) row.push(v[0], v[1]); else ok = false; break;
          case 'S': if (typeof v === 'string' && v.length <= 40 && stripCtl(v, 40) === v) row.push(v); else ok = false; break;
          case 'K': i = DECKS.indexOf(v); if (i >= 0) row.push(i); else if (typeof v === 'string' && v.length <= 20 && stripCtl(v, 20) === v) row.push(v); else ok = false; break;
          case 'C': if (v === null) row.push(-1); else if (v === 'many') row.push(-2); else { i = ix(v); if (i < 0) ok = false; else row.push(i); } break;
          case 'F':
            var bits = 0;
            spec[f][2].forEach(function (fl, b) {
              keys.push(fl);
              if (ev[fl] === true) bits |= (1 << b);
              else if (own(ev, fl) && ev[fl] !== undefined) ok = false;     // a non-`true` flag value: keep it exact via JSON
            });
            if (bits) row.push(bits);
            break;
          case 'R':
            if (own(ev, name) && v !== undefined) {
              if (typeof v === 'string' && v.length <= 40 && stripCtl(v, 40) === v) row.push(v); else ok = false;
            }
            break;
        }
      }
      if (ok && keysOnly(ev, keys)) return row;
    }
    var js = jsonField(ev, 600);
    return js ? ['x', js] : null;
  }
  function decEvent(row, players) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') return null;
    if (row[0] === 'x') { var o = plainObj(row[1]); return (o && typeof o.type === 'string') ? o : null; }
    var type = own(EV_BY_CODE, row[0]) ? EV_BY_CODE[row[0]] : null;
    if (!type) return null;
    var spec = EV[type], ev = { type: type }, c = 1, n = players.length, v, w;
    for (var f = 1; f < spec.length; f++) {
      var name = spec[f][0];
      switch (spec[f][1]) {
        case 'P': v = row[c++]; if (!isInt(v, 0, n - 1)) return null; ev[name] = players[v].id; break;
        case 'Q': v = row[c++]; if (v === -1) ev[name] = null; else if (isInt(v, 0, n - 1)) ev[name] = players[v].id; else return null; break;
        case 'I': v = row[c++]; if (!isInt(v, -1e9, 1e9)) return null; ev[name] = v; break;
        case 'B': v = row[c++]; if (v !== 0 && v !== 1) return null; ev[name] = v === 1; break;
        case 'D': v = row[c++]; w = row[c++]; if (!isInt(v, 0, 99) || !isInt(w, 0, 99)) return null; ev[name] = [v, w]; break;
        case 'S': v = row[c++]; if (typeof v !== 'string' || v.length > 40) return null; ev[name] = stripCtl(v, 40); break;
        case 'K': v = row[c++]; if (isInt(v, 0, DECKS.length - 1)) ev[name] = DECKS[v]; else if (typeof v === 'string' && v.length <= 20) ev[name] = stripCtl(v, 20); else return null; break;
        case 'C': v = row[c++]; if (v === -1) ev[name] = null; else if (v === -2) ev[name] = 'many'; else if (isInt(v, 0, n - 1)) ev[name] = players[v].id; else return null; break;
        case 'F':
          if (c < row.length) {
            v = row[c++];
            var fl = spec[f][2];
            if (!isInt(v, 1, (1 << fl.length) - 1)) return null;
            fl.forEach(function (nm, b) { if (v & (1 << b)) ev[nm] = true; });
          }
          break;
        case 'R':
          if (c < row.length) { v = row[c++]; if (typeof v !== 'string' || v.length > 40) return null; ev[name] = stripCtl(v, 40); }
          break;
      }
    }
    return ev;
  }

  // optional value markers used inside compact rows: absent -> 0, null -> -1
  function optOut(o, k, enc) { if (!own(o, k) || o[k] === undefined) return 0; if (o[k] === null) return -1; return enc(o[k]); }
  function optIn(target, k, v, dec) { if (v === 0 || v === undefined) return; if (v === -1) { target[k] = null; return; } target[k] = dec(v); }

  /**
   * encodeState(state, opts?) -> compact JSON-able object.
   * opts.maxBytes (default 2900) bounds JSON size of the result; opts.logLines (default 10).
   */
  function encodeState(state, opts) {
    opts = opts || {};
    var maxBytes = isInt(opts.maxBytes, 64) ? opts.maxBytes : 2900;
    var logN = isInt(opts.logLines, 0, 80) ? opts.logLines : LOG_LINES;
    var players = Array.isArray(state.players) ? state.players : [];
    var ids = players.map(function (p) { return p && p.id; });
    var ix = function (pid) { return (typeof pid === 'string') ? ids.indexOf(pid) : -1; };
    var g = {}, i, k, v, js;

    if (state.v !== undefined) g.v = state.v;
    g.q = state.seq;

    // players
    var rows = [], stdIds = true;
    for (i = 0; i < players.length; i++) {
      var p = players[i] || {};
      if (p.id !== 'p' + (i + 1)) stdIds = false;
      var ci = COLORS().indexOf(p.color), ti = tokenIdx(p.token);
      var jc = '', jcOk = Array.isArray(p.jailCards);
      if (jcOk) for (k = 0; k < p.jailCards.length; k++) { var di = DECKS.indexOf(p.jailCards[k]); if (di < 0) { jcOk = false; break; } jc += di; }
      var name = typeof p.name === 'string' ? clipStr(p.name, 200) : String(p.name);
      var row = [name, ci >= 0 ? ci : p.color, ti >= 0 ? ti : p.token,
        (p.isBot ? 1 : 0) | (p.inJail ? 2 : 0) | (p.bankrupt ? 4 : 0), p.cash, p.pos, p.jailTurns || 0, jcOk ? jc : ''];
      var ex = extrasOf(p, P_KEYS);
      if (!jcOk) { ex = ex || {}; ex.jailCards = p.jailCards; }
      if (ex && (js = jsonField(ex, 400))) row.push(js);
      rows.push(row);
    }
    g.p = rows;
    if (!stdIds) g.id = ids;

    // properties: one char per ownable lot
    var s = '', ox = null, O = OWN();
    for (k = 0; k < O.length; k++) {
      var pr = state.props ? state.props[String(O[k])] : null, code = 0;
      var oi = (pr && pr.owner != null) ? ix(pr.owner) : -1;
      if (isObj(pr) && keysOnly(pr, ['owner', 'houses', 'mortgaged']) && (pr.owner === null || (oi >= 0 && oi <= 5)) &&
          isInt(pr.houses, 0, 5) && typeof pr.mortgaged === 'boolean') {
        code = (oi + 1) + 7 * (pr.houses + 6 * (pr.mortgaged ? 1 : 0));
      } else if (pr != null && (js = jsonField(pr, 300))) { (ox = ox || []).push([O[k], js]); }
      s += A91.charAt(code);
    }
    g.o = s;
    if (ox) g.ox = ox;

    // bank
    var b = state.bank;
    if (isObj(b) && keysOnly(b, ['houses', 'hotels']) && isInt(b.houses) && isInt(b.hotels)) g.b = [b.houses, b.hotels];
    else if (b !== undefined) g.bJ = jsonField(b, 300);

    g.t = state.turn;
    var phx = PHASES.indexOf(state.phase);
    g.h = phx >= 0 ? phx : state.phase;
    if (Array.isArray(state.dice) && state.dice.length === 2 && isInt(state.dice[0]) && isInt(state.dice[1])) g.d = [state.dice[0], state.dice[1]];
    else if (state.dice != null) g.dJ = jsonField(state.dice, 200);
    if (state.doublesCount) g.dc = state.doublesCount;
    if (state.canRollAgain) g.cr = 1;

    // pending { idx }
    v = state.pending;
    if (v != null) {
      if (isObj(v) && keysOnly(v, ['idx']) && isInt(v.idx, 0, 39)) g.pe = v.idx; else g.peJ = jsonField(v, 400);
    }
    // auction { idx, high, highBidder, bidders, cur }
    v = state.auction;
    if (v != null) {
      var bs = '', bOk = isObj(v) && Array.isArray(v.bidders) && v.bidders.length <= 9;
      if (bOk) for (k = 0; k < v.bidders.length; k++) { var bi = ix(v.bidders[k]); if (bi < 0 || bi > 9) { bOk = false; break; } bs += bi; }
      var hb = -1;
      if (bOk && v.highBidder !== null) { hb = ix(v.highBidder); if (hb < 0) bOk = false; }
      if (bOk && keysOnly(v, ['idx', 'high', 'highBidder', 'bidders', 'cur']) && own(v, 'highBidder') && isInt(v.idx, 0, 39) &&
          isInt(v.high, 0) && isInt(v.cur, 0)) g.au = [v.idx, v.high, hb, bs, v.cur];
      else g.auJ = jsonField(v, 600);
    }
    // debt { pid, amount, creditor, creditors?, reason?, resume? }
    v = state.debt;
    if (v != null) {
      var dOk = isObj(v) && keysOnly(v, ['pid', 'amount', 'creditor', 'creditors', 'reason', 'resume']) && ix(v.pid) >= 0 &&
        isInt(v.amount) && own(v, 'creditor') && (typeof v.reason === 'string' || v.reason == null);
      var cc = -9;
      if (dOk) {
        if (v.creditor === null) cc = -1;
        else if (v.creditor === 'many') cc = -2;
        else { cc = ix(v.creditor); if (cc < 0) dOk = false; }
      }
      var crs = 0;
      if (dOk && own(v, 'creditors') && v.creditors !== undefined) {
        if (v.creditors === null) crs = -1;
        else if (Array.isArray(v.creditors)) {
          crs = [];
          for (k = 0; k < v.creditors.length; k++) {
            var ce = v.creditors[k];
            if (!isObj(ce) || !keysOnly(ce, ['pid', 'amount']) || ix(ce.pid) < 0 || !isInt(ce.amount)) { dOk = false; break; }
            crs.push([ix(ce.pid), ce.amount]);
          }
        } else dOk = false;
      }
      var reason = dOk ? optOut(v, 'reason', function (r) { return typeof r === 'string' ? clipStr(r, 600) : String(r); }) : 0;
      var resume = dOk ? optOut(v, 'resume', function (r) { return jsonField(r, 700) || -2; }) : 0;
      if (dOk) g.de = [ix(v.pid), v.amount, cc, crs, reason, resume];
      else g.deJ = jsonField(v, STR_MAX);
    }
    // trade { id, from, to, give:{cash,props,jailCards}, get:{...} }
    v = state.trade;
    if (v != null) {
      var tOk = isObj(v) && keysOnly(v, ['id', 'from', 'to', 'give', 'get']) && ix(v.from) >= 0 && ix(v.to) >= 0 &&
        (isInt(v.id) || (typeof v.id === 'string' && v.id.length <= 40 && stripCtl(v.id, 40) === v.id));
      var sides = [];
      [v && v.give, v && v.get].forEach(function (o) {
        if (!tOk) return;
        var ps = isObj(o) ? idxStr(o.props) : null;
        if (!isObj(o) || !keysOnly(o, ['cash', 'props', 'jailCards']) || !isInt(o.cash) || ps === null || !isInt(o.jailCards)) { tOk = false; return; }
        sides.push(o.cash, ps, o.jailCards);
      });
      if (tOk) g.tr = [v.id, ix(v.from), ix(v.to)].concat(sides);
      else g.trJ = jsonField(v, STR_MAX);
    }
    // lastCard { deck, id, pid, seq }
    v = state.lastCard;
    if (v != null) {
      if (isObj(v) && keysOnly(v, ['deck', 'id', 'pid', 'seq']) && typeof v.id === 'string' && v.id.length <= 12 &&
          stripCtl(v.id, 12) === v.id && ix(v.pid) >= 0 && isInt(v.seq) && DECKS.indexOf(v.deck) >= 0) {
        g.lc = [DECKS.indexOf(v.deck), v.id, ix(v.pid), v.seq];
      } else g.lcJ = jsonField(v, 400);
    }
    // winner
    if (state.winner != null) { if (ix(state.winner) >= 0) g.w = ix(state.winner); else g.wJ = jsonField(state.winner, 100); }
    // options (house rules)
    v = state.options;
    if (v !== undefined) {
      if (isObj(v) && keysOnly(v, OPT_KEYS) && OPT_KEYS.every(function (kk) { return own(v, kk); }) && isInt(v.startCash) &&
          typeof v.freeParking === 'boolean' && isInt(v.roundLimit) && isInt(v.timeLimitMin) && (v.endsAt === null || isNum(v.endsAt))) {
        g.op = [v.startCash, v.freeParking ? 1 : 0, v.roundLimit, v.timeLimitMin, v.endsAt];
      } else if (isObj(v) && keysOnly(v, ['startCash']) && isInt(v.startCash)) {
        g.op = [v.startCash];
      } else g.opJ = jsonField(v, 600);
    }
    if (isNum(state.pot)) g.pt = state.pot;
    if (isNum(state.round)) g.rd = state.round;
    // unknown top-level fields
    var tex = extrasOf(state, S_KEYS);
    if (tex && (js = jsonField(tex, STR_MAX))) g.x = js;

    // budget-driven parts
    g.ev = [];
    if (Array.isArray(state.events)) for (k = 0; k < state.events.length && k < 40; k++) { var er = encEvent(state.events[k], ix); if (er) g.ev.push(er); }
    g.lg = [];
    if (Array.isArray(state.log)) {
      for (k = Math.max(0, state.log.length - logN); k < state.log.length; k++) {
        var le = state.log[k];
        if (!isObj(le)) continue;
        var text = typeof le.text === 'string' ? le.text : String(le.text);
        if (text.length > LOG_TEXT_MAX) text = Array.from(text).slice(0, LOG_TEXT_MAX - 1).join('') + '…';
        var lrow = [isInt(le.seq) ? le.seq : 0, text];
        var lex = extrasOf(le, ['seq', 'text']);
        if (lex && (js = jsonField(lex, 300))) lrow.push(js);
        g.lg.push(lrow);
      }
    }
    var size = jsonBytes(g);
    while (size > maxBytes && g.lg.length) { size -= jsonBytes(g.lg.shift()) + 1; }
    if (size > maxBytes && g.x) { delete g.x; size = jsonBytes(g); }
    if (size > maxBytes && g.de && g.de[5] !== 0) { g.de[5] = 0; size = jsonBytes(g); }
    while (size > maxBytes && g.ev.length) { g.ev.pop(); size = jsonBytes(g); }
    if (!g.ev.length) delete g.ev;
    if (!g.lg.length) delete g.lg;
    return g;
  }

  /** decodeState(x) -> state object (no rng/decks, log trimmed) or null when x is malformed. Never throws. */
  function decodeState(g) {
    try { return decodeUnsafe(g); } catch (e) { return null; }
  }
  function decodeUnsafe(g) {
    need(isObj(g) && Array.isArray(g.p) && g.p.length >= 1 && g.p.length <= 8);
    var ids = null, i, k, v;
    if (g.id !== undefined) {
      need(Array.isArray(g.id) && g.id.length === g.p.length);
      ids = g.id.map(function (x) { need(typeof x === 'string' && PID_RE.test(x)); return x; });
      need(ids.filter(function (x, j) { return ids.indexOf(x) === j; }).length === ids.length);
    }
    var C = COLORS(), T = TOKENS();
    var players = g.p.map(function (r, j) {
      need(Array.isArray(r) && r.length >= 8);
      var col = typeof r[1] === 'number' ? C[r[1]] : r[1];
      need(validColor(col));
      var tok = typeof r[2] === 'number' ? (T[r[2]] && T[r[2]].id) : r[2];
      need(typeof tok === 'string' && TOKEN_RE.test(tok));
      need(typeof r[0] === 'string' && isInt(r[3], 0, 7) && isInt(r[4], -1e9, 1e9) && isInt(r[5], 0, 39) && isInt(r[6], 0, 9) &&
        typeof r[7] === 'string' && /^[01]{0,6}$/.test(r[7]));
      var pl = {
        id: ids ? ids[j] : 'p' + (j + 1),
        name: stripCtl(r[0], 32) || ('Player ' + (j + 1)),
        color: col, token: tok,
        isBot: !!(r[3] & 1),
        cash: r[4], pos: r[5],
        inJail: !!(r[3] & 2), jailTurns: r[6],
        jailCards: r[7].split('').map(function (c) { return DECKS[+c]; }),
        bankrupt: !!(r[3] & 4)
      };
      if (typeof r[8] === 'string') mergeExtras(pl, r[8], P_KEYS);
      return pl;
    });
    var n = players.length;
    var pidAt = function (x) { need(isInt(x, 0, n - 1)); return players[x].id; };
    var st = {};
    if (g.v !== undefined) { need(isInt(g.v, 0, 1e6)); st.v = g.v; }
    need(isInt(g.q, 0)); st.seq = g.q;
    st.players = players;

    var O = OWN();
    need(typeof g.o === 'string' && g.o.length === O.length);
    st.props = {};
    for (k = 0; k < O.length; k++) {
      var c = A91.indexOf(g.o.charAt(k));
      need(c >= 0 && c < 84);
      var oi = c % 7, rest = (c - oi) / 7;
      need(oi <= n);
      st.props[String(O[k])] = { owner: oi ? players[oi - 1].id : null, houses: rest % 6, mortgaged: rest >= 6 };
    }
    if (Array.isArray(g.ox)) g.ox.forEach(function (e) {
      if (Array.isArray(e) && O.indexOf(e[0]) >= 0) { var po = plainObj(e[1]); if (po) st.props[String(e[0])] = po; }
    });

    if (Array.isArray(g.b)) { need(isInt(g.b[0], 0, 99) && isInt(g.b[1], 0, 99)); st.bank = { houses: g.b[0], hotels: g.b[1] }; }
    else if (g.bJ) st.bank = plainObj(g.bJ) || { houses: 0, hotels: 0 };
    need(isInt(g.t, 0, n - 1)); st.turn = g.t;
    if (typeof g.h === 'number') { need(isInt(g.h, 0, PHASES.length - 1)); st.phase = PHASES[g.h]; }
    else { need(typeof g.h === 'string' && /^[A-Za-z]{1,20}$/.test(g.h)); st.phase = g.h; }
    if (Array.isArray(g.d)) { need(isInt(g.d[0], 0, 99) && isInt(g.d[1], 0, 99)); st.dice = [g.d[0], g.d[1]]; }
    else { v = g.dJ ? parseJSON(g.dJ) : null; st.dice = v === undefined ? null : plain(v, 0); }
    st.doublesCount = isInt(g.dc, 0, 9) ? g.dc : 0;
    st.canRollAgain = g.cr === 1;

    if (g.pe !== undefined) { need(isInt(g.pe, 0, 39)); st.pending = { idx: g.pe }; }
    else st.pending = g.peJ ? plainObj(g.peJ) : null;

    if (Array.isArray(g.au)) {
      var a = g.au;
      need(isInt(a[0], 0, 39) && isInt(a[1], 0) && (a[2] === -1 || isInt(a[2], 0, n - 1)) && typeof a[3] === 'string' && /^[0-9]{0,9}$/.test(a[3]) && isInt(a[4], 0));
      st.auction = { idx: a[0], high: a[1], highBidder: a[2] === -1 ? null : players[a[2]].id,
        bidders: a[3].split('').map(function (d) { return pidAt(+d); }), cur: a[4] };
    } else st.auction = g.auJ ? plainObj(g.auJ) : null;

    if (Array.isArray(g.de)) {
      var d = g.de;
      need(d.length >= 4 && isInt(d[1]) && (d[2] === -1 || d[2] === -2 || isInt(d[2], 0, n - 1)));
      st.debt = { pid: pidAt(d[0]), amount: d[1], creditor: d[2] === -1 ? null : d[2] === -2 ? 'many' : players[d[2]].id };
      optIn(st.debt, 'creditors', d[3], function (list) {
        need(Array.isArray(list));
        return list.map(function (e) { need(Array.isArray(e) && isInt(e[1])); return { pid: pidAt(e[0]), amount: e[1] }; });
      });
      optIn(st.debt, 'reason', d[4], function (r) { need(typeof r === 'string'); return stripCtl(r, 300); });
      if (d[5] !== -2) optIn(st.debt, 'resume', d[5], function (r) { v = parseJSON(r); need(v !== undefined); return plain(v, 0); });
    } else st.debt = g.deJ ? plainObj(g.deJ) : null;

    if (Array.isArray(g.tr)) {
      var t = g.tr;
      need(t.length === 9 && (isInt(t[0]) || (typeof t[0] === 'string' && t[0].length <= 40)) && isInt(t[3]) && isInt(t[5]) && isInt(t[6]) && isInt(t[8]));
      st.trade = { id: typeof t[0] === 'string' ? stripCtl(t[0], 40) : t[0], from: pidAt(t[1]), to: pidAt(t[2]),
        give: { cash: t[3], props: strIdx(t[4]), jailCards: t[5] },
        get: { cash: t[6], props: strIdx(t[7]), jailCards: t[8] } };
    } else st.trade = g.trJ ? plainObj(g.trJ) : null;

    if (Array.isArray(g.lc)) {
      var l = g.lc;
      need(isInt(l[0], 0, DECKS.length - 1) && typeof l[1] === 'string' && l[1].length <= 12 && isInt(l[3]));
      st.lastCard = { deck: DECKS[l[0]], id: stripCtl(l[1], 12), pid: pidAt(l[2]), seq: l[3] };
    } else st.lastCard = g.lcJ ? plainObj(g.lcJ) : null;

    st.events = [];
    if (Array.isArray(g.ev)) for (k = 0; k < g.ev.length && k < 40; k++) { var e = decEvent(g.ev[k], players); if (e) st.events.push(e); }
    st.log = [];
    if (Array.isArray(g.lg)) for (k = 0; k < g.lg.length && k < 80; k++) {
      var lr = g.lg[k];
      if (!Array.isArray(lr) || !isInt(lr[0]) || typeof lr[1] !== 'string') continue;
      var ent = { seq: lr[0], text: stripCtl(lr[1], LOG_TEXT_MAX + 10) };
      if (typeof lr[2] === 'string') mergeExtras(ent, lr[2], ['seq', 'text']);
      st.log.push(ent);
    }
    if (g.w !== undefined) st.winner = pidAt(g.w);
    else if (g.wJ) { v = parseJSON(g.wJ); st.winner = typeof v === 'string' ? stripCtl(v, 12) : null; }
    else st.winner = null;

    if (Array.isArray(g.op)) {
      var op = g.op;
      need(isInt(op[0], 0, 1e7));
      if (op.length >= 5) {
        need((op[1] === 0 || op[1] === 1) && isInt(op[2], 0, 10000) && isInt(op[3], 0, 100000) && (op[4] === null || isNum(op[4])));
        st.options = { startCash: op[0], freeParking: op[1] === 1, roundLimit: op[2], timeLimitMin: op[3], endsAt: op[4] };
      } else st.options = { startCash: op[0] };
    } else if (g.opJ) st.options = plainObj(g.opJ) || {};
    if (g.pt !== undefined) { need(isNum(g.pt)); st.pot = g.pt; }
    if (g.rd !== undefined) { need(isNum(g.rd)); st.round = g.rd; }
    if (typeof g.x === 'string') {
      var xo = plainObj(g.x);
      if (xo) for (k in xo) if (own(xo, k) && S_KEYS.indexOf(k) < 0) st[k] = xo[k];
    }
    return st;
  }

  /* ================================================================== TRANSPORT (disabled) */
  // Online play ships only on the public site, through CHI.NetHttp (js/net-http.js, server-authoritative).
  // The claude.ai room transport was retired: these entry points stay for the contract and are harmless.
  function unavailableErr() { return mkErr('unavailable', 'Online play is not available on this page.'); }
  function available() { return Promise.resolve(false); }
  function watchOpenGames(cb) {
    var stopped = false;
    Promise.resolve().then(function () {
      if (stopped || typeof cb !== 'function') return;
      try { cb([]); } catch (e) { if (root.console) console.error('[net] openGames callback', e); }
    });
    return function () { stopped = true; };
  }
  function host() { return Promise.reject(unavailableErr()); }
  function join() { return Promise.reject(unavailableErr()); }

  CHI.Net = {
    available: available,
    watchOpenGames: watchOpenGames,
    host: host,
    join: join,
    encodeState: encodeState,
    decodeState: decodeState,
    // helpers shared with app.js
    normalizeCode: normalizeCode,
    sanitizeAction: sanitizeAction,
    sanitizeProfile: sanitizeProfile,
    sanitizeRules: sanitizeRules,
    cleanName: cleanName,
    cleanText: cleanText,
    clientId: clientId,
    NAME_MAX: NAME_MAX,
    SAY_MAX: SAY_MAX,
    MAX_SEATS: MAX_SEATS,
    // exposed for tests
    _t: { utf8Len: utf8Len, jsonBytes: jsonBytes, BUDGET: BUDGET, STR_MAX: STR_MAX, LOG_LINES: LOG_LINES,
      stripCtl: stripCtl, validCid: validCid }
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.Net;
})(typeof window !== 'undefined' ? window : globalThis);
