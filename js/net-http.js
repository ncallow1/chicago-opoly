/* Chicago-opoly — js/net-http.js — CHI.NetHttp: online play through the site's own backend (/api, Vercel functions).
 * The server is the authority (rules, computer players, 60 s idle auto-play); this file only talks HTTP.
 *
 *   CHI.NetHttp.available() -> Promise<bool>        GET /api/health has store:true. false on file://, claude.ai, no /api
 *   CHI.NetHttp.watchOpenGames(cb, opts?) -> unsubscribe
 *        polls /api/open every 3 s while the menu is showing (CHI.App.info().screen === 'menu', or opts.active()),
 *        the tab is visible and no session is open; cb([{code, hostName, seats, max}]) when the list changes
 *   CHI.NetHttp.host(profile) / create(profile) -> Promise<Session>         a new room; this browser is its host
 *   CHI.NetHttp.join(code, profile, resume?) -> Promise<Session>
 *        resume = session.resumeInfo() saved earlier -> reclaims that seat. Called with only (code, profile), the
 *        credentials this browser saved for that code ('wct.http.<CODE>' in localStorage) are used, if any.
 *   CHI.NetHttp.resumeInfo() -> [{code, savedAt}]     saved online sessions (newest first, < 24 h old)
 *   Errors (rejections) carry .status (HTTP), .code ('bad_request'|'forbidden'|'not_found'|'closed'|'too_large'|
 *        'rate_limited'|'busy'|'server'|'network'|'timeout'), .closed for a closed/expired game, and a readable .message.
 *
 * Session
 *   code, cid
 *   view()            latest server view (server/lib/rooms.js buildView). view.state.events holds the events of EVERY
 *                     action applied since the previous view (in order), so the UI animates each of them; it is []
 *                     when no new action was applied. view.closed = true once the game is gone (closed/expired; view.kicked when the host removed this player).
 *   onChange(fn(ev)) -> unsubscribe   after each new view {reason, seq, events}; {connection} when it changes;
 *                     {waiting:true} once while a send has waited 5 s; {closed:true} when the game is gone
 *   onUpdate(cb(view, {events})) -> unsubscribe          same, view-only form
 *   send(action) -> Promise<{ok, error?}>                one game intent; retried safely (nonce) on network trouble
 *   lobbyCmd(cmd) -> Promise<{ok, error?}>               host: addBot | removeSeat {seat} | rules {rules} | start
 *   say(text) -> Promise<{ok, error?}>                   quick chat, <= 80 chars
 *   isHost(), mySeat(), connection() 'ok'|'reconnecting'|'lost', clockOffset() (server minus this page, ms; fixed
 *   after the first answer, 0 when within 2 s), resumeInfo() {code, cid, secret}
 *   leave() -> Promise   the player left on purpose (the server plays the seat from then on; a lobby seat is freed)
 *   close()              stop polling without telling the server (page teardown)
 * Auth: create/join return a poll token (HMAC of code|cid) which every session request sends in the X-WCT-Poll
 * header (never in the URL); the server checks it before touching Redis. If the server stops accepting it (key
 * rotated, or a quiet spectator was dropped) the session joins again with its credentials, transparently.
 * Retries: only intents carrying an idempotency nonce (game actions, lobby commands) are retried automatically.
 * Polling: one request in flight; 600 ms in a running game, 1.5 s in the lobby, 4 s after game over, 5 s when the tab
 * is hidden; sooner when the server says a computer move is due; exponential back-off on errors ('reconnecting',
 * then 'lost' after 30 s without an answer). Sends go out at once, never queued behind a poll.
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  var API = '/api/';
  var SAVE_PREFIX = 'wct.http.';
  var SAVE_TTL = 24 * 3600e3;
  var POLL_GAME = 600, POLL_LOBBY = 1500, POLL_OVER = 4000, POLL_HIDDEN = 5000;
  var SEEN_EVERY = 4000, FULL_EVERY = 10000, OPEN_EVERY = 3000, SAVE_EVERY = 60000;
  var REQ_TIMEOUT = 10000, SEND_TIMEOUT = 12000, WAITING_AFTER = 5000, LOST_AFTER = 30000;
  var CODE_RE = /^[A-HJ-NP-Z2-9]{4,5}$/;
  var CID_RE = /^c[a-z0-9]{8,24}$/;
  var SECRET_RE = /^[A-Za-z0-9_-]{20,64}$/;

  var live = 0;                 // open sessions (the open-games watcher pauses while > 0)
  var availP = null, availAt = 0;

  /* ------------------------------------------------------------------ small helpers */
  function noop() {}
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function now() { return Date.now(); }
  function logErr(msg, e) { try { if (root.console) console.error('[net-http] ' + msg, e); } catch (x) { /* ignore */ } }
  function hidden() { try { return typeof document !== 'undefined' && document.hidden === true; } catch (e) { return false; } }
  function rid(n) {
    var s = '';
    try {
      var c = root.crypto;
      if (c && c.getRandomValues) { var a = new Uint32Array(3); c.getRandomValues(a); for (var i = 0; i < a.length; i++) s += a[i].toString(36); }
    } catch (e) { s = ''; }
    while (s.length < n) s += Math.floor(Math.random() * 2176782336).toString(36);
    return s.slice(0, n);
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function normCode(c) {
    if (typeof c !== 'string') return null;
    c = c.toUpperCase().replace(/[\s\-_.]/g, '');
    return CODE_RE.test(c) ? c : null;
  }
  function lsGet(k) { try { var s = root.localStorage; var v = s && s.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { var s = root.localStorage; if (s) s.setItem(k, JSON.stringify(v)); } catch (e) { /* storage may throw */ } }
  function lsDel(k) { try { var s = root.localStorage; if (s) s.removeItem(k); } catch (e) { /* ignore */ } }
  function lsKeys() {
    var out = [];
    try { var s = root.localStorage; if (s) for (var i = 0; i < s.length; i++) { var k = s.key(i); if (k && k.indexOf(SAVE_PREFIX) === 0) out.push(k); } } catch (e) { /* ignore */ }
    return out;
  }
  function profileOf(p) {
    p = isObj(p) ? p : {};
    return { name: typeof p.name === 'string' ? p.name.slice(0, 40) : 'Player', color: typeof p.color === 'string' ? p.color.slice(0, 16) : null,
      token: typeof p.token === 'string' ? p.token.slice(0, 24) : null };
  }

  /* ------------------------------------------------------------------ HTTP */
  var CODES = { 400: 'bad_request', 401: 'forbidden', 403: 'forbidden', 404: 'not_found', 405: 'bad_request', 408: 'timeout',
    410: 'closed', 413: 'too_large', 415: 'bad_request', 429: 'rate_limited', 503: 'busy' };
  var MESSAGES = {
    network: 'Could not reach the game server. Check your connection.',
    timeout: 'The game server took too long to answer.',
    server: 'The game server had a problem. Please try again.',
    busy: 'The game server is busy. Please try again.',
    not_found: 'That game was not found. It may have ended or expired.',
    closed: 'The host closed this game.',
    rate_limited: 'Too many requests. Please wait a few minutes.'
  };
  function mkErr(status, code, message, extra) {
    var e = new Error(message || MESSAGES[code] || 'Something went wrong.');
    e.status = status; e.code = code;
    if (extra) for (var k in extra) if (own(extra, k) && k !== 'ok' && k !== 'error') e[k] = extra[k];
    if (code === 'closed' || code === 'not_found') e.closed = true;
    if (code === 'network' || code === 'timeout') e.network = true;
    return e;
  }
  function request(method, path, body, timeoutMs, headers) {
    if (typeof root.fetch !== 'function') return Promise.reject(mkErr(0, 'network'));
    var ctl = null, timer = null, timedOut = false;
    try { ctl = typeof AbortController === 'function' ? new AbortController() : null; } catch (e) { ctl = null; }
    var init = { method: method, cache: 'no-store', credentials: 'same-origin', headers: { 'Accept': 'application/json' } };
    if (headers) for (var hk in headers) if (own(headers, hk)) init.headers[hk] = headers[hk];
    if (body !== undefined && body !== null) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    if (ctl) init.signal = ctl.signal;
    var p = new Promise(function (resolve, reject) {
      timer = setTimeout(function () { timedOut = true; if (ctl) { try { ctl.abort(); } catch (e) { /* ignore */ } } reject(mkErr(0, 'timeout')); }, timeoutMs || REQ_TIMEOUT);
      root.fetch(API + path, init).then(function (res) {
        return res.text().then(function (text) {
          var j = null;
          try { j = text ? JSON.parse(text) : null; } catch (e) { j = null; }
          if (res.ok && isObj(j)) { resolve(j); return; }
          var code = CODES[res.status] || (res.status >= 500 ? 'server' : 'bad_request');
          if (res.status === 503 && !(j && j.busy)) code = 'unavailable';
          reject(mkErr(res.status, code, j && typeof j.error === 'string' ? j.error : null, isObj(j) ? j : null));
        });
      }).catch(function (e) {
        if (timedOut) return;
        reject(e && e.status !== undefined ? e : mkErr(0, 'network'));
      });
    });
    return p.then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
  }

  /* ------------------------------------------------------------------ availability + open games */
  function usable() {
    try {
      if (typeof root.fetch !== 'function') return false;
      var loc = root.location;
      if (!loc || (loc.protocol !== 'http:' && loc.protocol !== 'https:')) return false;
      var h = String(loc.hostname || '').toLowerCase();
      if (/(^|\.)claude\.ai$/.test(h) || /(^|\.)claudeusercontent\.com$/.test(h) || /(^|\.)anthropic\.com$/.test(h)) return false;
      return true;
    } catch (e) { return false; }
  }
  function available() {
    if (!usable()) return Promise.resolve(false);
    if (availP && now() - availAt < 60000) return availP;
    availAt = now();
    availP = request('GET', 'health', null, 8000).then(function (j) { return !!(j && j.ok === true && j.store === true); }, function () { return false; });
    availP.then(function (ok) { if (!ok) availAt = 0; });
    return availP;
  }
  function cleanGames(list) {
    var out = [], seen = {};
    (Array.isArray(list) ? list : []).forEach(function (g) {
      if (!isObj(g) || typeof g.code !== 'string' || !CODE_RE.test(g.code) || seen[g.code]) return;
      var seats = g.seats | 0, max = g.max | 0;
      if (!(max > 0) || seats >= max) return;
      seen[g.code] = 1;
      out.push({ code: g.code, hostName: String(g.hostName || 'Host').slice(0, 24), seats: seats, max: max });
    });
    return out;
  }
  function watchOpenGames(cb, opts) {
    var stopped = false, timer = null, busy = false, lastKey = null;
    function active() {
      if (stopped || hidden() || live > 0) return false;
      if (opts && typeof opts.active === 'function') { try { return !!opts.active(); } catch (e) { return true; } }
      try {
        var App = CHI.App;
        if (App && typeof App.info === 'function') { var s = App.info().screen; if (s && s !== 'menu') return false; }
      } catch (e) { /* assume the menu */ }
      return true;
    }
    function later(ms) { if (!stopped) { if (timer) clearTimeout(timer); timer = setTimeout(tick, ms); } }
    function tick() {
      timer = null;
      if (stopped || busy) return;
      if (!active()) { later(1000); return; }        // re-check cheaply; no network while not on the menu
      busy = true;
      request('GET', 'open', null, 8000).then(function (j) {
        var list = cleanGames(j && j.games), key = JSON.stringify(list);
        if (!stopped && key !== lastKey) { lastKey = key; try { cb(list); } catch (e) { logErr('open-games callback failed', e); } }
      }, noop).then(function () { busy = false; later(OPEN_EVERY); });
    }
    function onVis() { if (!hidden() && !busy) later(0); }
    try { if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis); } catch (e) { /* ignore */ }
    available().then(function (ok) { if (ok) later(0); });     // no backend here: never poll it
    return function () {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis); } catch (e) { /* ignore */ }
    };
  }

  /* ------------------------------------------------------------------ saved credentials */
  function saveCreds(code, cid, secret) { lsSet(SAVE_PREFIX + code, { v: 1, code: code, cid: cid, secret: secret, savedAt: now() }); }
  function loadCreds(code) {
    var s = lsGet(SAVE_PREFIX + code);
    return (isObj(s) && s.code === code && CID_RE.test(String(s.cid)) && SECRET_RE.test(String(s.secret)) && now() - (s.savedAt || 0) < SAVE_TTL) ? s : null;
  }
  function forgetCreds(code) { lsDel(SAVE_PREFIX + code); }
  function resumeInfo() {
    var out = [];
    lsKeys().forEach(function (k) {
      var s = lsGet(k);
      if (isObj(s) && typeof s.code === 'string' && now() - (s.savedAt || 0) < SAVE_TTL) out.push({ code: s.code, savedAt: s.savedAt || 0 });
      else lsDel(k);
    });
    out.sort(function (a, b) { return b.savedAt - a.savedAt; });
    return out;
  }

  /* ------------------------------------------------------------------ session */
  function makeSession(res, t0, t1, profile) {
    if (!isObj(res) || !normCode(res.code) || !CID_RE.test(String(res.cid)) || !SECRET_RE.test(String(res.secret)) || !isObj(res.view) ||
        typeof res.pollToken !== 'string') {
      throw mkErr(0, 'server', 'The game server sent an unexpected answer.');
    }
    var code = res.code, cid = res.cid, secret = res.secret, pollToken = typeof res.pollToken === 'string' ? res.pollToken : '';
    var lastRejoin = 0;
    function auth() { return { 'X-WCT-Poll': pollToken }; }
    var view = null, rawSeq = -1, engSeq = null, presenceKey = '';
    var listeners = [], conn = 'ok', stopped = false, ended = false;
    var pollTimer = null, pollAt = 0, inflight = false, failures = 0, lastOk = now();
    var lastSeen = 0, lastFull = now(), lastSave = now(), offset = null;
    var sendQ = Promise.resolve();
    var S = { code: code, cid: cid };
    live++;
    saveCreds(code, cid, secret);

    function emit(ev) {
      listeners.slice().forEach(function (fn) { try { fn(ev); } catch (e) { logErr('listener failed', e); } });
    }
    function setConn(c) { if (c !== conn) { conn = c; emit({ connection: c }); } }
    function okNow() { failures = 0; lastOk = now(); setConn('ok'); }
    function failed() {
      failures++;
      if (now() - lastOk > LOST_AFTER) setConn('lost');
      else if (failures >= 2) setConn('reconnecting');
    }
    function sampleClock(serverNow, t0, t1) {
      if (offset !== null || typeof serverNow !== 'number' || !isFinite(serverNow)) return;
      var o = Math.round(serverNow - (t0 + t1) / 2);
      offset = Math.abs(o) >= 2000 ? o : 0;      // fixed for the session so countdowns never jump
    }
    // Takes one server answer. Returns true when a newer (or refreshed) view was delivered.
    function absorb(j, t0, t1, reason) {
      if (!isObj(j) || !isObj(j.view) || typeof j.seq !== 'number' || j.seq < rawSeq) return false;
      sampleClock(j.view.now, t0, t1);
      var v = j.view, st = isObj(v.state) ? v.state : null, events = [];
      var pk = JSON.stringify([v.seats, v.autoPlayAt, v.you, v.hostSeat, v.closed]);
      if (j.seq === rawSeq && pk === presenceKey) return false;
      // coming from this session's lobby view: every action since the start (engine seq 0) is news
      var from = engSeq !== null ? engSeq : (view && !view.started && st ? 0 : null);
      if (st && from !== null && st.seq > from) {
        (Array.isArray(v.history) ? v.history : []).forEach(function (h) {
          if (isObj(h) && h.seq > rawSeq && typeof h.s === 'number' && h.s > from && Array.isArray(h.events)) events = events.concat(h.events);
        });
        if (!events.length && Array.isArray(st.events)) events = st.events.slice();
      }
      var out = {}, k;
      for (k in v) if (own(v, k) && k !== 'history') out[k] = v[k];
      if (st) { var s2 = {}; for (k in st) if (own(st, k)) s2[k] = st[k]; s2.events = events; out.state = s2; }
      view = out; rawSeq = j.seq; engSeq = st ? st.seq : null; presenceKey = pk;
      if (now() - lastSave > SAVE_EVERY) { lastSave = now(); saveCreds(code, cid, secret); }
      emit({ reason: reason, seq: rawSeq, events: events });
      return true;
    }
    function end(err) {
      if (ended) return;
      ended = true;
      stop();
      forgetCreds(code);
      var out = {}, k;
      if (view) for (k in view) if (own(view, k)) out[k] = view[k];
      out.code = code; out.closed = true; out.gone = !!(err && err.code === 'not_found'); out.kicked = !!(err && err.kicked);
      out.endReason = err && err.kicked ? 'kicked' : ((err && err.code) || 'closed');
      view = out;
      emit({ closed: true, reason: out.endReason, error: err ? err.message : null });
    }
    function stop() {
      if (stopped) return;
      stopped = true; live = Math.max(0, live - 1);
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      try { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis); } catch (e) { /* ignore */ }
    }
    function baseDelay() {
      if (hidden()) return POLL_HIDDEN;
      if (!view || !view.started) return POLL_LOBBY;
      if (view.state && view.state.phase === 'gameOver') return POLL_OVER;
      return POLL_GAME;
    }
    function schedule(ms) {
      if (stopped) return;
      ms = Math.max(0, ms);
      if (pollTimer && pollAt <= now() + ms) return;       // an earlier poll is already planned
      if (pollTimer) clearTimeout(pollTimer);
      pollAt = now() + ms;
      pollTimer = setTimeout(poll, ms);
    }
    function nextDelay(wait) {
      var d = baseDelay();
      if (typeof wait === 'number' && wait >= 0 && !hidden()) d = Math.min(d, Math.max(60, wait + 40));
      return d;
    }
    function poll() {
      pollTimer = null;
      if (stopped) return;
      if (inflight) { schedule(150); return; }
      inflight = true;
      var t0 = now(), q = 'room?code=' + code + '&cid=' + cid + '&since=' + rawSeq;
      if (t0 - lastSeen >= SEEN_EVERY) { q += '&seen=1'; lastSeen = t0; }
      if (t0 - lastFull >= FULL_EVERY) { q += '&full=1'; lastFull = t0; }
      request('GET', q, null, REQ_TIMEOUT, auth()).then(function (j) {
        inflight = false;
        if (stopped) return;
        okNow();
        if (!j.unchanged) absorb(j, t0, now(), 'poll');
        schedule(nextDelay(j.wait));
      }, function (err) {
        inflight = false;
        if (stopped) return;
        if (err.closed || err.kicked) { end(err); return; }
        if ((err.badToken || err.rejoin) && now() - lastRejoin > 30000) { lastRejoin = now(); rejoin(err); return; }
        if (err.status === 403 || err.status === 401) { end(err); return; }
        failed();
        schedule(Math.min(8000, 500 * Math.pow(2, Math.min(failures, 4))) * (0.8 + Math.random() * 0.4));
      });
    }
    // The server no longer knows this poll token / member (server key rotated, or a quiet spectator was dropped):
    // join again with our credentials. A seated player gets the same seat back; a dropped spectator a new identity.
    function rejoin(why) {
      var body = { op: 'join', code: code, profile: profileOf(profile), cid: cid, secret: secret };
      request('POST', 'room', body, SEND_TIMEOUT).then(function (j) {
        if (stopped) return;
        if (!isObj(j) || !CID_RE.test(String(j.cid)) || !SECRET_RE.test(String(j.secret)) || typeof j.pollToken !== 'string') { end(why); return; }
        cid = j.cid; secret = j.secret; pollToken = j.pollToken; S.cid = cid;
        saveCreds(code, cid, secret);
        rawSeq = -1; engSeq = null; presenceKey = '';
        absorb(j, now(), now(), 'rejoin');
        schedule(nextDelay(j.wait));
      }, function (e) { if (!stopped) end(e && (e.closed || e.kicked) ? e : why); });
    }
    function onVis() { if (!hidden()) schedule(0); }
    try { if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis); } catch (e) { /* ignore */ }

    // One POST. Only requests that carry an idempotency nonce (game acts, lobby commands) are retried automatically,
    // after a busy/unavailable answer or a network error: the server applies a nonce at most once.
    function post(op, extra) {
      if (ended) return Promise.resolve({ ok: false, error: view && view.closed ? MESSAGES.closed : 'This game is over.' });
      var attempt = 0, waited = false;
      var waitTimer = setTimeout(function () { waited = true; emit({ waiting: true }); }, WAITING_AFTER);
      function go() {
        var body = { op: op, code: code, cid: cid, secret: secret, since: rawSeq }, k;
        for (k in extra) if (own(extra, k)) body[k] = extra[k];
        var t0 = now();
        return request('POST', 'room', body, SEND_TIMEOUT, auth()).then(function (j) {
          okNow();
          absorb(j, t0, now(), op);
          if (!stopped) schedule(nextDelay(j.wait));
          return { ok: j.ok !== false, error: j.ok === false ? (j.error || 'That did not go through.') : undefined };
        }, function (err) {
          var transient = !!body.nonce && (err.code === 'busy' || err.code === 'unavailable' || err.network || err.status >= 500);
          if (transient && attempt < 3 && !stopped) { attempt++; if (err.network) failed(); return sleep(250 * attempt + Math.random() * 150).then(go); }
          if (err.closed) end(err);
          return { ok: false, error: err.message || MESSAGES.network };
        });
      }
      return go().then(function (r) { clearTimeout(waitTimer); if (waited) emit({ waiting: false }); return r; });
    }
    function queued(fn) {                 // game intents go one at a time, in order
      var p = sendQ.then(fn);
      sendQ = p.then(noop, noop);
      return p;
    }

    S.view = function () { return view; };
    S.onChange = function (fn) {
      if (typeof fn !== 'function') return noop;
      listeners.push(fn);
      return function () { var i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
    };
    S.onUpdate = function (cb) {
      return S.onChange(function (ev) { if (ev && (ev.seq !== undefined || ev.closed)) cb(view, { events: (ev && ev.events) || [] }); });
    };
    S.send = function (action) {
      if (!isObj(action) || typeof action.type !== 'string') return Promise.resolve({ ok: false, error: 'That action was not understood.' });
      var nonce = rid(14);
      return queued(function () { return post('act', { action: action, nonce: nonce }); });
    };
    S.lobbyCmd = function (cmd) {
      if (!isObj(cmd) || typeof cmd.type !== 'string') return Promise.resolve({ ok: false, error: 'Unknown lobby command.' });
      var nonce = rid(14);
      return queued(function () { return post('lobby', { cmd: cmd, nonce: nonce }); });
    };
    S.say = function (text) {
      var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
      if (!t) return Promise.resolve({ ok: false, error: 'Type a message first.' });
      return post('say', { text: t.slice(0, 80) });
    };
    S.isHost = function () { return !!(view && view.you && view.you.isHost); };
    S.mySeat = function () { return view && view.you && typeof view.you.seat === 'number' ? view.you.seat : null; };
    S.connection = function () { return conn; };
    S.clockOffset = function () { return offset === null ? 0 : offset; };
    S.resumeInfo = function () { return { code: code, cid: cid, secret: secret }; };
    S.leave = function () {
      var keep = !!(view && view.started && view.state && view.state.phase !== 'gameOver' && !view.closed);
      stop();
      if (!keep) forgetCreds(code);
      if (ended) return Promise.resolve({ ok: true });
      return request('POST', 'room', { op: 'leave', code: code, cid: cid, secret: secret }, 6000, auth())
        .then(function () { return { ok: true }; }, function (e) { return { ok: false, error: e.message }; });
    };
    S.close = function () { stop(); };

    absorb(res, t0 || now(), t1 || now(), 'open');
    schedule(nextDelay(res.wait));
    return S;
  }

  function create(profile) {
    if (!usable()) return Promise.reject(mkErr(0, 'network', 'Online play is not available on this page.'));
    var t0 = now();
    return request('POST', 'room', { op: 'create', profile: profileOf(profile) }, SEND_TIMEOUT)
      .then(function (j) { return makeSession(j, t0, now(), profile); });
  }
  function join(code, profile, resume) {
    if (!usable()) return Promise.reject(mkErr(0, 'network', 'Online play is not available on this page.'));
    var c = normCode(String(code == null ? '' : code));
    if (!c) return Promise.reject(mkErr(400, 'bad_request', 'Enter the 4-character game code, like K7QX.'));
    var creds = null;
    if (isObj(resume) && CID_RE.test(String(resume.cid)) && SECRET_RE.test(String(resume.secret)) && (!resume.code || normCode(String(resume.code)) === c)) creds = resume;
    else if (arguments.length < 3) creds = loadCreds(c);
    var body = { op: 'join', code: c, profile: profileOf(profile) };
    if (creds) { body.cid = creds.cid; body.secret = creds.secret; }
    var t0 = now();
    return request('POST', 'room', body, SEND_TIMEOUT).then(function (j) { return makeSession(j, t0, now(), profile); }, function (e) {
      if (e && e.closed) forgetCreds(c);
      throw e;
    });
  }

  CHI.NetHttp = {
    available: available,
    watchOpenGames: watchOpenGames,
    host: create,
    create: create,
    join: join,
    resumeInfo: resumeInfo,
    normalizeCode: normCode,
    _forget: forgetCreds
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.NetHttp;
})(typeof window !== 'undefined' ? window : globalThis);
