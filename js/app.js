/* js/app.js — the controller. Wires CHI.UI to CHI.Engine / CHI.AI for local play and to CHI.NetHttp (js/net-http.js,
 * the public site's server-authoritative online play). Boots on DOMContentLoaded in a browser; under Node (no
 * document) call CHI.App.boot() yourself. The game title comes from CHI.DATA.TITLE only (never hard-coded here).
 *
 * ============================== SESSION ADAPTERS ==============================
 * The controller keeps exactly ONE active adapter (A.ad). An adapter turns one way of playing into what the
 * controller needs; the controller owns the screens, the UI handlers, computer players (local), the time-limit
 * check (local) and render de-duplication. Adapters in this file:
 *   'local'   localAdapter(state)            hot-seat humans + computer players on this screen; autosave 'wct.local.v1'
 *   'server'  serverAdapter(ServerSession)   online via CHI.NetHttp; the server is the authority (rules, bots, idle
 *                                            auto-play); this page renders its views and sends intents
 * Members (required unless marked optional):
 *   kind             'local' | 'server'   -> ctx.mode
 *   authoritative    true when THIS page applies actions with CHI.Engine (local). Only then does the controller
 *                    run computer players and the time-limit check.
 *   state()          the game state to render, or null while in a lobby
 *   lobby()          the CHI.UI.showLobby view while in a lobby, else null
 *   controllable()   pids this screen may act for
 *   info()           { code, connection: 'ok'|'reconnecting'|'lost', hostGone, canEndGame, autoPlayAt, connected }
 *                    autoPlayAt = this page's clock (epoch ms) when the authority will auto-play the seat it waits
 *                    on, or null (local mode never auto-plays)
 *   chat()           [{ pid|null, name, text, at }] newest last, at most 20
 *   act(pid, a)      a user action from CHI.UI.onAction; the adapter checks the seat and reports errors (toast)
 *   lobbyCmd(cmd)    CHI.UI.onLobbyCmd: {type:'addBot'} | {type:'removeSeat', seat} | {type:'rules', rules} | {type:'start'}
 *   say(text)        CHI.UI.onSay
 *   leave(explicit)  tear down; idempotent. explicit = the user pressed Leave (else: page/adapter teardown)
 *   commit(pid, a)   authoritative only: apply with the engine -> {ok, error}; used by act() and the bot loop
 *   botsActive()     authoritative only: true while computer players may run
 *   init()           optional: called once right after the adapter became active
 *   leaseCode        optional: room code to keep a tab lease for (one live tab per online seat)
 * Adapters call back into the controller only through `core`:
 *   core.refresh(force)       something visible changed: re-render the lobby or the game (de-duplicated)
 *   core.committed()          the authoritative state changed: schedule bots + render
 *   core.apply(st, pid, a)    engine apply incl. the time-limit house rule -> {ok, state} | {ok:false, error}
 *   core.toast(text, kind), core.busy(bool), core.alive(ad) (false once the adapter was replaced),
 *   core.ended(ad, message)   the online game is gone (closed by the host): back to the menu with a toast
 * Adding a mode = one factory + one branch in openOnline(); nothing else changes.
 *
 * ONLINE (CHI.NetHttp, js/net-http.js — server teammate). Online play is offered only when CHI.NetHttp exists and
 * CHI.NetHttp.available() resolves true (bounded by a 12 s timeout); otherwise the menu shows online as unavailable.
 * (CHI.Net's retired room transport is never used.) Expected API:
 *   CHI.NetHttp.available() -> Promise<bool>
 *   CHI.NetHttp.watchOpenGames(cb([{code, hostName, seats, max}])) -> unsubscribe            (optional)
 *   CHI.NetHttp.host(profile) -> Promise<ServerSession>          create a room; this client is its host
 *   CHI.NetHttp.join(code, profile, resume?) -> Promise<ServerSession>
 *        resume = what session.resumeInfo() returned earlier (reclaims the same seat after a reload), or undefined
 *   ServerSession:
 *     code                       room code ('K7QX')
 *     view() -> the latest server view (server/lib/rooms.js buildView) or null:
 *        { code, seq, now (server clock ms), started, closed, max,
 *          you: { cid, seat, pid, isHost, spectator, kicked },
 *          seats: [{ seat, pid, name, token, color, bot, host, you, left, connected }],
 *          canStart, rules: { freeParking, roundLimit, timeLimitMin, endsAt }, state (no rng/decks) | null,
 *          chat: [{ n, pid, seat, name, text, at }], autoPlayAt: server-clock ms | null }
 *     onChange(fn(ev?))          fn after every new view; ev may be { waiting: true } while a send is slow
 *     send(action) -> Promise<{ok, error?}>      one game intent (the app shows CHI.UI.busy until it resolves)
 *     lobbyCmd(cmd) -> Promise<{ok, error?}>     host only; the server enforces who may do what
 *     say(text) -> Promise                       quick chat (<= 80 chars)
 *     connection() -> 'ok' | 'reconnecting' | 'lost'                                               (optional)
 *     clockOffset() -> server clock minus this page's clock, ms (optional; else estimated from view.now)
 *     resumeInfo() -> JSON-able data to save for Resume, e.g. {code, cid, secret}                  (optional)
 *     leave() -> Promise         the user left on purpose (the server then plays the seat)
 *     close()                    stop polling without leaving (page teardown)                     (optional)
 * endGame is sent as an action by the host (canEndGame = view.you.isHost). Saved under 'wct.server.v1'.
 *
 * Local computer players: one timer at a time, ~700 ms per move, 250 ms once only bots are left. If CHI.AI returns
 * nothing usable a never-stall fallback list keeps the game moving. Local mode never auto-plays a human seat.
 * House rules: the time limit is checked after every successful endTurn (endsAt is set by the app at start).
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  var LOCAL_KEY = 'wct.local.v1', SERVER_KEY = 'wct.server.v1';
  var LEASE_PREFIX = 'wct.lease.', TAB_KEY = 'wct.tab';
  var MAX_SEATS = 6;
  var SERVER_SAVE_TTL = 24 * 3600e3;
  var LEASE_MS = 15000, BEAT_MS = 5000, CHAT_KEEP = 20;
  var BOT_NAMES = ['Halsted', 'Ashland', 'Kedzie', 'Pulaski', 'Damen', 'Racine', 'Wacker', 'Clark'];
  var timing = { local: 700, fast: 250, stuckRetry: 1500, onlineCheck: 12000 };

  var A = {
    booted: false, screen: 'none', ad: null, gen: 0,
    online: 'checking', transport: null, onlineReady: null, openGames: [], unwatch: null, connecting: false,
    botTimer: null, botKey: null, botActs: 0, botStuck: 0, beatTimer: null,
    renderKey: null, lobbyKey: null
  };

  /* ------------------------------------------------------------------ utilities */
  function noop() {}
  function logErr(msg, e) { if (root.console) console.error('[app] ' + msg, e); }
  function ui(method) {
    var U = CHI.UI, args = Array.prototype.slice.call(arguments, 1);
    if (!U || typeof U[method] !== 'function') return undefined;
    try { return U[method].apply(U, args); } catch (e) { logErr('UI.' + method + ' failed', e); return undefined; }
  }
  function toast(text, kind) { ui('toast', String(text), kind || 'info'); }
  function store(kind) { try { return root[kind] || null; } catch (e) { return null; } }
  function sGet(kind, k) { try { var s = store(kind); var v = s && s.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function sSet(kind, k, v) { try { var s = store(kind); if (!s) return false; s.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function lsGet(k) { return sGet('localStorage', k); }
  function lsSet(k, v) { return sSet('localStorage', k, v); }
  function lsDel(k) { try { var s = store('localStorage'); if (s) s.removeItem(k); } catch (e) { /* ignore */ } }
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function Eng() { return CHI.Engine; }
  function who(st) { try { return Eng().whoMustAct(st); } catch (e) { return null; } }
  function playerOf(st, pid) {
    var ps = (st && st.players) || [];
    for (var i = 0; i < ps.length; i++) if (ps[i] && ps[i].id === pid) return ps[i];
    return null;
  }
  function currentPid(st) { try { var p = Eng().currentPlayer(st); return p ? p.id : null; } catch (e) { return null; } }
  function legalOf(st, pid) { try { return Eng().legal(st, pid) || []; } catch (e) { return []; } }
  function rand32() {
    try {
      var c = root.crypto;
      if (c && c.getRandomValues) { var a = new Uint32Array(1); c.getRandomValues(a); return a[0] >>> 0; }
    } catch (e) { /* fall through */ }
    return (Math.random() * 4294967296) >>> 0;
  }
  function pageHidden() { try { return typeof document !== 'undefined' && document.hidden === true; } catch (e) { return false; } }
  function errMsg(e) { return (e && e.message) ? e.message : String(e || 'Something went wrong'); }
  function defaultRules() { return { freeParking: false, roundLimit: 0, timeLimitMin: 0 }; }
  function publicRules(r) { r = isObj(r) ? r : defaultRules(); return { freeParking: !!r.freeParking, roundLimit: r.roundLimit | 0, timeLimitMin: r.timeLimitMin | 0 }; }
  function cleanRules(r) {
    var N = CHI.Net;
    if (N && typeof N.sanitizeRules === 'function') return publicRules(N.sanitizeRules(r));
    r = isObj(r) ? r : {};
    var rl = parseInt(r.roundLimit, 10), tl = parseInt(r.timeLimitMin, 10);
    return { freeParking: r.freeParking === true, roundLimit: rl > 0 && rl <= 500 ? rl : 0, timeLimitMin: tl > 0 && tl <= 1440 ? tl : 0 };
  }
  function gameRules(r) {    // what Engine.createGame receives; the APP sets endsAt (the engine stays pure)
    var x = publicRules(cleanRules(r));
    x.endsAt = x.timeLimitMin > 0 ? Date.now() + x.timeLimitMin * 60000 : null;
    return x;
  }
  function validState(st) { return isObj(st) && Array.isArray(st.players) && st.players.length >= 2 && isObj(st.props) && typeof st.phase === 'string'; }
  function profileOf(p) {
    var N = CHI.Net;
    if (N && typeof N.sanitizeProfile === 'function') return N.sanitizeProfile(p);
    p = isObj(p) ? p : {};
    return { name: String(p.name || 'Player').slice(0, 14), color: p.color || '#e4002b', token: p.token || 'hotdog' };
  }
  function sanitize(a) {
    var N = CHI.Net;
    if (N && typeof N.sanitizeAction === 'function') return N.sanitizeAction(a);
    return (isObj(a) && typeof a.type === 'string') ? JSON.parse(JSON.stringify(a)) : null;
  }
  function normalizeCode(c) {
    var N = CHI.Net;
    if (N && typeof N.normalizeCode === 'function') return N.normalizeCode(String(c == null ? '' : c));
    c = String(c == null ? '' : c).toUpperCase().replace(/[\s\-_.]/g, '');
    return /^[A-HJ-NP-Z2-9]{4,5}$/.test(c) ? c : null;
  }
  function withTimeout(p, ms, dflt) {
    return new Promise(function (resolve) {
      var done = false, timer = setTimeout(function () { if (!done) { done = true; resolve(dflt); } }, ms);
      Promise.resolve(p).then(function (v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
        function () { if (!done) { done = true; clearTimeout(timer); resolve(dflt); } });
    });
  }
  var TAB = null;
  function tabId() {        // per browser tab (sessionStorage survives a reload); cached for when storage throws
    if (TAB) return TAB;
    var t = sGet('sessionStorage', TAB_KEY);
    if (typeof t !== 'string' || !/^t[a-z0-9]{6,16}$/.test(t)) { t = 't' + rand32().toString(36) + rand32().toString(36).slice(0, 4); sSet('sessionStorage', TAB_KEY, t); }
    TAB = t;
    return t;
  }

  /* ------------------------------------------------------------------ tab leases (one live tab per online seat) */
  function leaseHeldElsewhere(code) {
    var l = code ? lsGet(LEASE_PREFIX + code) : null;
    return !!(isObj(l) && l.tab !== tabId() && typeof l.beat === 'number' && Date.now() - l.beat < LEASE_MS);
  }
  function beat() {
    if (A.beatTimer) { clearTimeout(A.beatTimer); A.beatTimer = null; }
    var ad = A.ad;
    if (!ad || !ad.leaseCode) return;
    lsSet(LEASE_PREFIX + ad.leaseCode, { tab: tabId(), beat: Date.now() });
    A.beatTimer = setTimeout(beat, BEAT_MS);
  }
  function dropLease(code) {
    var l = code ? lsGet(LEASE_PREFIX + code) : null;
    if (isObj(l) && l.tab === tabId()) lsDel(LEASE_PREFIX + code);
  }

  /* ------------------------------------------------------------------ core (what adapters may call) */
  var core = {
    refresh: function (force) { refresh(force); },
    committed: function () { scheduleBots(); refresh(); },
    apply: engineApply,
    toast: toast,
    busy: function (b) { ui('busy', !!b); },
    alive: function (ad) { return !!ad && A.ad === ad; },
    ended: function (ad, message) {
      if (!core.alive(ad)) return;
      deactivate(false);
      if (message) toast(message, 'info');
      showMenu();
    }
  };

  // Engine apply + the time-limit house rule (checked after every successful endTurn).
  function engineApply(st, pid, action) {
    var E = Eng(), res = null;
    if (!st) return { ok: false, error: 'No game in progress' };
    if (!E) return { ok: false, error: 'The game engine failed to load' };
    if (!isObj(action) || typeof action.type !== 'string') return { ok: false, error: 'That action was not understood' };
    try { res = E.applyAction(st, pid, action); } catch (e) { logErr('engine threw on ' + action.type, e); res = { ok: false, error: 'The rules engine hit an error' }; }
    if (!res || !res.ok || !res.state) return { ok: false, error: (res && res.error) || 'That move is not allowed right now' };
    var next = res.state;
    if (action.type === 'endTurn' && next.phase !== 'gameOver' && next.options && typeof next.options.endsAt === 'number' &&
        Date.now() >= next.options.endsAt) {
      var r2 = null;
      try { r2 = E.applyAction(next, currentPid(next) || pid, { type: 'endGame', reason: 'time' }); } catch (e) { logErr('endGame(time) threw', e); }
      if (r2 && r2.ok && r2.state) {
        // keep the endTurn's events in front of the gameOver event so the UI still sees both
        if (Array.isArray(next.events) && Array.isArray(r2.state.events)) r2.state.events = next.events.concat(r2.state.events);
        next = r2.state;
      }
    }
    return { ok: true, state: next };
  }

  /* ------------------------------------------------------------------ activation / teardown */
  function clearBot() { if (A.botTimer) { clearTimeout(A.botTimer); A.botTimer = null; } }
  function deactivate(explicit) {
    var ad = A.ad;
    clearBot();
    if (A.beatTimer) { clearTimeout(A.beatTimer); A.beatTimer = null; }
    A.ad = null; A.botKey = null; A.botActs = 0; A.botStuck = 0;
    A.renderKey = null; A.lobbyKey = null;
    if (ad) {
      try { ad.leave(!!explicit); } catch (e) { logErr('leave failed', e); }
      if (ad.leaseCode) dropLease(ad.leaseCode);
    }
    ui('busy', false);
  }
  function activate(ad) {
    deactivate(false);
    A.gen++;
    A.ad = ad;
    if (ad.leaseCode) beat();
    if (typeof ad.init === 'function') { try { ad.init(); } catch (e) { logErr('adapter init failed', e); } }
    if (ad.authoritative) core.committed(); else refresh(true);
  }

  /* ------------------------------------------------------------------ saves + menu */
  function loadSave(kind) {
    var s;
    if (kind === 'local') { s = lsGet(LOCAL_KEY); return (s && validState(s.state) && s.state.phase !== 'gameOver') ? s : null; }
    s = lsGet(SERVER_KEY);
    return (s && typeof s.code === 'string' && Date.now() - (s.savedAt || 0) < SERVER_SAVE_TTL) ? s : null;
  }
  // Saves that could be resumed now: local always; online ones while online play is (or may still be) available.
  function resumable() {
    var list = [], l = loadSave('local'), sv = loadSave('server');
    if (l) list.push({ kind: 'local', at: l.savedAt || 0, label: 'Local game · round ' + (l.state.round || 1) });
    if (sv && A.online !== 'unavailable') list.push({ kind: 'server', at: sv.savedAt || 0, code: sv.code, label: 'Online game ' + sv.code });
    list.sort(function (a, b) { return b.at - a.at; });
    return list;
  }
  function showMenu() {
    A.screen = 'menu'; A.lobbyKey = null; A.renderKey = null;
    var r = resumable()[0] || null;
    ui('showMenu', { canResume: !!r, online: A.online, openGames: A.openGames.slice(), resume: r });
  }
  function uiScreen() { var d = ui('_debug'); return d && typeof d.screen === 'string' ? d.screen : null; }

  /* ------------------------------------------------------------------ rendering */
  function refresh(force) {
    var ad = A.ad;
    if (!ad) return;
    var st = null, lb = null;
    try { st = ad.state(); } catch (e) { logErr('adapter.state failed', e); }
    if (st) { renderGame(ad, st, force); return; }
    try { lb = ad.lobby(); } catch (e) { logErr('adapter.lobby failed', e); }
    if (lb) showLobbyView(lb, force);
  }
  function buildCtx(ad) {
    var info = ad.info() || {};
    var ctl = ad.controllable() || [];
    return {
      mode: ad.kind,
      controllable: ctl.slice(),
      code: info.code || null,
      connection: info.connection || 'ok',
      hostGone: !!info.hostGone,
      chat: ad.chat() || [],
      canEndGame: !!info.canEndGame,
      autoPlayAt: (typeof info.autoPlayAt === 'number' && isFinite(info.autoPlayAt)) ? info.autoPlayAt : null,
      // extras (optional for the UI)
      me: ad.kind === 'local' ? null : (ctl[0] || null),
      spectator: ad.kind !== 'local' && !ctl.length,
      connected: info.connected || {}
    };
  }
  function renderGame(ad, st, force) {
    var ctx = buildCtx(ad);
    var last = ctx.chat.length ? ctx.chat[ctx.chat.length - 1] : null;
    var key = st.seq + '|' + st.phase + '|' + JSON.stringify([ctx.mode, ctx.controllable, ctx.code, ctx.connection, ctx.hostGone,
      ctx.canEndGame, ctx.autoPlayAt, ctx.chat.length, last ? last.at + ':' + last.text : '', ctx.connected, st.options && st.options.endsAt]);
    if (!force && A.screen === 'game' && key === A.renderKey) return;
    A.renderKey = key;
    A.screen = 'game'; A.lobbyKey = null;
    ui('render', st, ctx);
  }
  function showLobbyView(view, force) {
    var key = JSON.stringify(view);
    if (!force && A.screen === 'lobby' && key === A.lobbyKey) return;
    A.lobbyKey = key; A.screen = 'lobby'; A.renderKey = null;
    ui('showLobby', view);
  }

  /* ------------------------------------------------------------------ computer players + never-stall fallbacks */
  function onlyBotsLeft(st) { return st.players.every(function (p) { return p.bankrupt || p.isBot; }); }
  function raiseCash(st, pid) {
    var E = Eng(), out = [], mine = [];
    try { mine = E.propsOf(st, pid) || []; } catch (e) { mine = []; }
    mine.forEach(function (idx) { try { var r = E.canSell(st, pid, idx); if (r && r.ok) out.push({ type: 'sell', idx: idx }); } catch (e) { /* ignore */ } });
    mine.forEach(function (idx) { try { var r = E.canMortgage(st, pid, idx); if (r && r.ok) out.push({ type: 'mortgage', idx: idx }); } catch (e) { /* ignore */ } });
    return out;
  }
  // The never-stall list: conservative moves that keep the game going (never trades, never buys).
  function fallbackActions(st, pid) {
    var L = legalOf(st, pid), out = [];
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
    ['roll', 'endTurn', 'pass', 'payJail', 'auction', 'payDebt', 'bankrupt'].forEach(function (t) { if (L.indexOf(t) >= 0) out.push({ type: t }); });
    return out;
  }
  function scheduleBots() {
    clearBot();
    var ad = A.ad;
    if (!ad || !ad.authoritative || !ad.botsActive()) return;
    var st = ad.state();
    if (!st || st.phase === 'gameOver') return;
    var pid = who(st), p = pid && playerOf(st, pid);
    if (!p || !p.isBot) return;
    A.botTimer = setTimeout(botStep, onlyBotsLeft(st) ? timing.fast : timing.local);
  }
  function botStep() {
    A.botTimer = null;
    var ad = A.ad;
    if (!ad || !ad.authoritative || !ad.botsActive()) return;
    var st = ad.state();
    if (!st || st.phase === 'gameOver') return;
    if (pageHidden()) { A.botTimer = setTimeout(botStep, 1000); return; }      // don't race ahead in a background tab
    var pid = who(st), p = pid && playerOf(st, pid);
    if (!p || !p.isBot) return;
    // let the dice land and the token finish hopping before a computer player moves again, then pause a beat
    var view = ui('_debug');
    if (view && (view.animating || view.queue > 0) && (A.botWaits || 0) < 200) { A.botWaits = (A.botWaits || 0) + 1; A.botTimer = setTimeout(botStep, 120); return; }
    if (A.botWaits) { A.botWaits = 0; A.botTimer = setTimeout(botStep, onlyBotsLeft(st) ? 120 : 380); return; }
    var tkey = st.turn + '/' + (st.round || 0);
    if (tkey !== A.botKey) { A.botKey = tkey; A.botActs = 0; }
    A.botActs++;
    var tries = [];
    if (A.botActs <= 150 && CHI.AI && typeof CHI.AI.decide === 'function') {     // per-turn cap: AI loops can't hang the game
      var act = null;
      try { act = CHI.AI.decide(st, pid); } catch (e) { logErr('AI.decide threw', e); }
      if (isObj(act) && typeof act.type === 'string' && act.type !== 'endGame') tries.push(act);
    }
    tries = tries.concat(fallbackActions(st, pid));
    for (var i = 0; i < tries.length; i++) {
      if (!core.alive(ad)) return;
      var r = ad.commit(pid, tries[i]);
      if (r && r.ok) { A.botStuck = 0; return; }
    }
    // Nothing applied (should never happen): retry a few times, then end the game rather than hang forever.
    A.botStuck++;
    if (root.console) console.warn('[app] computer player ' + pid + ' found no legal move (' + A.botStuck + ')');
    if (A.botStuck < 4) { A.botTimer = setTimeout(botStep, timing.stuckRetry); return; }
    A.botStuck = 0;
    if ((ad.commit(currentPid(st) || pid, { type: 'endGame', reason: 'manual' }) || {}).ok) toast('A computer player got stuck, so the game was ended.', 'error');
    else toast('A computer player is stuck. Leave the game to continue.', 'error');
  }

  /* ================================================================== LOCAL ADAPTER */
  function localAdapter(state) {
    var ad = { kind: 'local', authoritative: true, st: state };
    ad.state = function () { return ad.st; };
    ad.lobby = function () { return null; };
    ad.controllable = function () { return ad.st.players.filter(function (p) { return !p.isBot; }).map(function (p) { return p.id; }); };
    ad.info = function () { return { code: null, connection: 'ok', hostGone: false, canEndGame: true, autoPlayAt: null }; };
    ad.chat = function () { return []; };
    ad.botsActive = function () { return true; };
    ad.save = function () {
      if (ad.st.phase === 'gameOver') { lsDel(LOCAL_KEY); return; }
      lsSet(LOCAL_KEY, { v: 1, state: ad.st, savedAt: Date.now() });
    };
    ad.commit = function (pid, a) {
      var r = core.apply(ad.st, pid, a);
      if (!r.ok) return r;
      ad.st = r.state;
      ad.save();
      core.committed();
      return { ok: true };
    };
    ad.act = function (pid, action) {
      var st = ad.st, ctl = ad.controllable(), actor = pid;
      if (action.type === 'endGame') {
        if (ctl.indexOf(actor) < 0) actor = ctl[0] || currentPid(st);
        action = { type: 'endGame', reason: (action.reason === 'time' || action.reason === 'rounds') ? action.reason : 'manual' };
      } else if (ctl.indexOf(pid) < 0) {
        var p = playerOf(st, pid);
        toast(p && p.isBot ? 'A computer player is deciding.' : 'That seat is not playing right now.', 'error');
        return;
      }
      var r = ad.commit(actor, action);
      if (!r.ok) toast(r.error, 'error');
    };
    ad.lobbyCmd = noop;
    ad.say = noop;
    ad.leave = noop;
    return ad;
  }
  // Setup rows -> engine players: cleaned names (bots get distinct street names), and distinct colours and tokens
  // (an explicit pick wins in seat order; duplicates and blanks get the first free palette entry).
  function sanitizePlayers(list) {
    var D = CHI.DATA || {}, C = (D.COLORS || ['#e4002b']).map(function (c) { return String(c).toLowerCase(); });
    var T = (D.TOKENS || [{ id: 'hotdog' }]).map(function (t) { return t.id; });
    if (!Array.isArray(list)) return [];
    var rows = list.slice(0, MAX_SEATS).filter(isObj);
    var names = [], colors = [], tokens = [];
    var out = rows.map(function (p, i) {
      var prof = profileOf({ name: p.name, color: p.color, token: p.token });
      if (!p.name || !String(p.name).trim()) {
        if (p.isBot) { var nm = BOT_NAMES.filter(function (b) { return names.indexOf(b) < 0; })[0]; prof.name = nm || ('Computer ' + (i + 1)); }
        else prof.name = 'Player ' + (i + 1);
      }
      names.push(prof.name);
      var col = (typeof p.color === 'string' && C.indexOf(p.color.toLowerCase()) >= 0) ? p.color.toLowerCase() : null;
      var tok = (typeof p.token === 'string' && T.indexOf(p.token) >= 0) ? p.token : null;
      if (col && colors.indexOf(col) >= 0) col = null;
      if (tok && tokens.indexOf(tok) >= 0) tok = null;
      colors.push(col); tokens.push(tok);
      return { name: prof.name, color: col, token: tok, isBot: !!p.isBot };
    });
    out.forEach(function (p, i) {
      if (!p.color) { p.color = C.filter(function (c) { return colors.indexOf(c) < 0; })[0] || C[i % C.length]; colors[i] = p.color; }
      if (!p.token) { p.token = T.filter(function (t) { return tokens.indexOf(t) < 0; })[0] || T[i % T.length]; tokens[i] = p.token; }
    });
    return out;
  }
  function onStartLocal(cfg) {
    if (!Eng()) { toast('The game engine failed to load.', 'error'); return; }
    var players = sanitizePlayers(cfg && cfg.players);
    var D = CHI.DATA || {}, minP = (D.RULES && D.RULES.minPlayers) || 2;
    if (players.length < minP) { toast('Add at least ' + minP + ' players.', 'error'); return; }
    var st;
    try { st = Eng().createGame({ players: players, seed: rand32(), rules: gameRules(cfg && cfg.rules) }); }
    catch (e) { logErr('createGame failed', e); toast('Could not start the game: ' + errMsg(e), 'error'); return; }
    if (!validState(st)) { toast('Could not start the game.', 'error'); return; }
    A.connecting = false;
    var ad = localAdapter(st);
    ad.save();
    activate(ad);
  }
  function resumeLocal() {
    var s = loadSave('local');
    if (!s) { toast('There is no saved game to resume.', 'info'); showMenu(); return; }
    activate(localAdapter(s.state));
  }

  /* ================================================================== SERVER ADAPTER (CHI.NetHttp ServerSession) */
  function serverAdapter(sess, prof) {
    var ad = { kind: 'server', authoritative: false, leaseCode: sess.code, code: sess.code, profile: prof,
      v: null, seq: -1, st: null, raw: null, offsets: [], pending: 0, ended: false, chatLines: [], chatSeen: {} };
    function S(name, dflt, arg) {         // tolerant call into the session (optional members may be missing)
      try { return typeof sess[name] === 'function' ? sess[name](arg) : dflt; } catch (e) { logErr('session.' + name + ' failed', e); return dflt; }
    }
    function view() { var v = S('view', null); return isObj(v) ? v : null; }
    function offset() {                  // server clock minus this page's clock
      var o = S('clockOffset', null);
      if (typeof o === 'number' && isFinite(o)) return o;
      if (!ad.offsets.length) return 0;
      var s = ad.offsets.slice().sort(function (a, b) { return a - b; });
      return s[s.length >> 1];
    }
    function you() { return (ad.v && isObj(ad.v.you)) ? ad.v.you : {}; }
    function isHost() { return !!you().isHost; }
    function connection() { var c = S('connection', 'ok'); return c === 'reconnecting' || c === 'lost' ? c : 'ok'; }
    function clockFix(st, off) {           // server clock -> this page's clock, for the time-limit countdown
      if (!st.options || typeof st.options.endsAt !== 'number' || !(Math.abs(off) >= 1000)) return st;
      var c = {}, k;
      for (k in st) if (own(st, k)) c[k] = st[k];
      c.options = {};
      for (k in st.options) if (own(st.options, k)) c.options[k] = st.options[k];
      c.options.endsAt = st.options.endsAt - off;
      return c;
    }
    function save() {
      if (ad.ended) { lsDel(SERVER_KEY); return; }
      var r = S('resumeInfo', null);
      lsSet(SERVER_KEY, { v: 1, code: ad.code, profile: ad.profile, resume: isObj(r) ? r : null, savedAt: Date.now() });
    }
    function mergeChat(list) {
      if (!Array.isArray(list)) return;
      list.forEach(function (c) {
        if (!isObj(c) || typeof c.text !== 'string') return;
        var key = String(c.n) + ':' + String(c.at) + ':' + c.text;
        if (ad.chatSeen[key]) return;
        ad.chatSeen[key] = 1;
        ad.chatLines.push({ pid: typeof c.pid === 'string' ? c.pid : null, name: typeof c.name === 'string' ? c.name : 'Player',
          text: c.text.slice(0, 80), at: typeof c.at === 'number' ? c.at - offset() : Date.now() });
      });
      if (ad.chatLines.length > CHAT_KEEP) ad.chatLines = ad.chatLines.slice(-CHAT_KEEP);
    }
    function sync() {
      var v = view();
      if (!v) return;
      var fresh = v !== ad.v || v.seq !== ad.seq;        // a client may replace the view object or update it in place
      if (fresh) {
        if (typeof v.now === 'number' && isFinite(v.now) && v.seq !== ad.seq) {
          ad.offsets.push(v.now - Date.now());
          if (ad.offsets.length > 9) ad.offsets.shift();
        }
        ad.v = v; ad.seq = v.seq;
        mergeChat(v.chat);
      }
      var raw = (v.started && validState(v.state)) ? v.state : null;
      if (raw !== ad.raw || fresh) { ad.raw = raw; ad.st = raw ? clockFix(raw, offset()) : null; }
      if (ad.st && ad.st.phase === 'gameOver' && !ad.ended) { ad.ended = true; save(); }
    }
    function onChange(ev) {
      if (!core.alive(ad)) return;
      sync();
      if (ad.v && ad.v.closed && !ad.closedSeen) {
        ad.closedSeen = true; ad.ended = true; save();
        if (ad.st && ad.st.phase === 'gameOver') { core.refresh(); return; }    // keep the results on screen
        core.ended(ad, ad.v.kicked ? 'The host removed you from the table.' : (ad.v.gone ? 'That game has ended or expired.' : 'The host closed this game.'));
        return;
      }
      if (ev && ev.waiting) toast('The server has not confirmed your move yet. Still trying…', 'info');
      core.refresh();
    }
    function send(fn, label) {
      ad.pending++;
      core.busy(true);
      Promise.resolve().then(fn).then(function (res) {
        if (!core.alive(ad)) return;
        ad.pending = Math.max(0, ad.pending - 1);
        core.busy(ad.pending > 0);
        if (res && res.ok === false) toast(res.error || (label + ' did not go through.'), 'error');
        onChange();
      }, function (e) {
        if (!core.alive(ad)) return;
        ad.pending = Math.max(0, ad.pending - 1);
        core.busy(ad.pending > 0);
        toast(errMsg(e), 'error');
      });
    }

    ad.state = function () { return ad.st; };
    ad.lobby = function () {
      if (ad.st) return null;
      var v = ad.v, y = you(), host = isHost();
      if (!v) return { code: ad.code, isHost: false, seats: [], canStart: false, note: 'Connecting…', rules: publicRules(defaultRules()), chat: [] };
      var seats = (Array.isArray(v.seats) ? v.seats : []).filter(isObj).map(function (s, i) {
        return { seat: typeof s.seat === 'number' ? s.seat : i, name: String(s.name || 'Player'), color: s.color, token: s.token,
          bot: !!s.bot, you: !!s.you, connected: s.bot ? true : s.connected !== false && !s.left };
      });
      var max = v.max || MAX_SEATS, open = max - seats.length, note;
      if (connection() !== 'ok') note = 'Lost contact with the game server. Reconnecting…';
      else if (host) note = seats.length < 2 ? 'Share the code ' + ad.code + ' with friends, or add computer players.'
        : (open > 0 ? 'Ready to start. ' + open + ' seat' + (open === 1 ? '' : 's') + ' still open.' : 'The table is full. Ready to start.');
      else if (y.kicked) note = 'The host removed you from the table. You can still watch once the game starts.';
      else if (typeof y.seat === 'number') note = 'You\'re in! Waiting for the host to start the game…';
      else if (open <= 0) note = 'The table is full. You will watch as a spectator.';
      else note = 'Taking a seat…';
      return { code: ad.code, isHost: host, seats: seats, canStart: !!v.canStart && host, note: note,
        rules: publicRules(v.rules), chat: ad.chatLines.map(function (l) { return { name: l.name, text: l.text, at: l.at }; }) };
    };
    ad.controllable = function () {
      var y = you();
      if (!ad.st || typeof y.pid !== 'string') return [];
      return playerOf(ad.st, y.pid) ? [y.pid] : [];
    };
    ad.info = function () {
      var v = ad.v, con = {};
      if (v && Array.isArray(v.seats)) v.seats.forEach(function (s) { if (isObj(s) && typeof s.pid === 'string' && !s.bot) con[s.pid] = s.connected !== false && !s.left; });
      var at = v && typeof v.autoPlayAt === 'number' && isFinite(v.autoPlayAt) ? v.autoPlayAt - offset() : null;
      return { code: ad.code, connection: connection(), hostGone: false, canEndGame: isHost(), autoPlayAt: at, connected: con };
    };
    ad.chat = function () { return ad.chatLines.slice(); };
    ad.act = function (pid, action) {
      if (!ad.st) return;
      if (action.type === 'endGame') {
        if (!isHost()) { toast('Only the host can end the game.', 'info'); return; }
        send(function () { return sess.send({ type: 'endGame', reason: 'manual' }); }, 'Ending the game');
        return;
      }
      var mine = ad.controllable()[0] || null;
      if (!mine) { toast('You\'re watching this game.', 'info'); return; }
      if (pid !== mine) { toast('You can only act for your own seat.', 'error'); return; }
      var clean = sanitize(action);
      if (!clean) { toast('That action was not understood.', 'error'); return; }
      send(function () { return sess.send(clean); }, 'Your move');
    };
    ad.lobbyCmd = function (cmd) {
      if (!isObj(cmd) || typeof cmd.type !== 'string') return;
      if (!isHost()) { toast('Only the host can change the table.', 'info'); return; }
      var c = cmd.type === 'rules' ? { type: 'rules', rules: publicRules(cleanRules(cmd.rules)) } : cmd;
      send(function () { return sess.lobbyCmd(c); }, 'That change');
    };
    ad.say = function (text) {
      var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, 80);
      if (!t) return;
      Promise.resolve().then(function () { return sess.say(t); }).then(function (r) {
        if (!core.alive(ad)) return;
        if (r && r.ok === false && r.error) toast(r.error, 'info');      // e.g. the server's chat rate limit
        onChange();
      }, function (e) { if (core.alive(ad)) toast(errMsg(e), 'error'); });
    };
    ad.leave = function (explicit) {
      if (explicit) {
        if (!ad.st || ad.ended) lsDel(SERVER_KEY);          // left a lobby or a finished game: nothing to resume
        S('leave', null);
      } else if (typeof sess.close === 'function') S('close', null);
      else S('leave', null);
    };
    ad.init = function () {
      if (typeof sess.onChange === 'function') sess.onChange(onChange);
      sync();
      save();
    };
    return ad;
  }

  /* ------------------------------------------------------------------ opening online sessions */
  function pickTransport() {
    var H = CHI.NetHttp;
    if (!H || typeof H.available !== 'function') return Promise.resolve(null);
    return withTimeout(Promise.resolve().then(function () { return H.available(); }), timing.onlineCheck, false)
      .then(function (ok) { return ok === true ? { kind: 'http', api: H } : null; });
  }
  function whenOnline() {
    if (!A.onlineReady) A.onlineReady = pickTransport().then(function (t) { A.transport = t; A.online = t ? 'available' : 'unavailable'; return t; },
      function () { A.transport = null; A.online = 'unavailable'; return null; });
    return A.onlineReady;
  }
  // how: 'host' | 'join' | 'resume'
  function openOnline(how, args) {
    if (A.connecting) return;
    A.connecting = true;
    var gen = ++A.gen;
    whenOnline().then(function (t) {
      if (!t) throw new Error('Online play is not available right now.');
      if (how === 'host') return t.api.host(args.profile);
      if (args.fresh) return t.api.join(args.code, args.profile, null);      // another tab plays the saved seat: a new client
      if (args.resume) return t.api.join(args.code, args.profile, args.resume);
      return t.api.join(args.code, args.profile);                           // the transport may reclaim a seat it saved itself
    }).then(function (sess) {
      A.connecting = false;
      if (!sess || typeof sess !== 'object') throw new Error('Could not reach the game server.');
      if (gen !== A.gen) { try { if (typeof sess.close === 'function') sess.close(); else sess.leave(); } catch (e) { /* ignore */ } return; }
      activate(serverAdapter(sess, args.profile));
    }).catch(function (e) {
      A.connecting = false;
      if (gen !== A.gen) return;
      if (how === 'resume' && e && (e.closed || e.status === 404 || e.status === 410 || e.code === 'not_found' || e.code === 'closed')) lsDel(SERVER_KEY);
      toast(errMsg(e), 'error');
      if (how === 'resume' || A.screen === 'menu') showMenu();
    });
  }

  /* ------------------------------------------------------------------ UI handlers */
  function onAction(pid, action) {
    if (!A.ad || !isObj(action) || typeof action.type !== 'string') return;
    A.ad.act(pid, action);
  }
  function onHostOnline(profile) {
    if (A.online !== 'available') { toast('Online play is not available right now.', 'info'); return; }
    openOnline('host', { profile: profileOf(profile) });
  }
  function onJoinOnline(code, profile) {
    if (A.online !== 'available') { toast('Online play is not available right now.', 'info'); return; }
    var c = normalizeCode(code);
    if (!c) { toast('Enter the 4-character game code, like K7QX.', 'error'); return; }
    var sv = loadSave('server'), busyElsewhere = leaseHeldElsewhere(c);
    // rejoining the game this browser saved: reclaim that seat, unless another live tab is playing it
    var resume = (sv && sv.code === c && isObj(sv.resume) && !busyElsewhere) ? sv.resume : null;
    openOnline('join', { code: c, profile: profileOf(profile), resume: resume, fresh: busyElsewhere });
  }
  function onLobbyCmd(cmd) {
    if (!A.ad) return;
    A.ad.lobbyCmd(cmd);
  }
  function onLeave() {
    A.connecting = false;
    A.gen++;
    deactivate(true);
    showMenu();
  }
  function onResume() {
    var go = function () {
      var r = resumable()[0];
      if (!r) { toast(A.online === 'unavailable' && loadSave('server') ? 'Online play is not available right now, so that online game can\'t be resumed.' : 'There is no saved game to resume.', 'info'); showMenu(); return; }
      if (r.kind === 'local') { resumeLocal(); return; }
      if (leaseHeldElsewhere(r.code)) { toast('Game ' + r.code + ' is already open in another tab.', 'info'); return; }
      var s = loadSave('server');
      openOnline('resume', { code: s.code, profile: profileOf(s.profile), resume: isObj(s.resume) ? s.resume : null });
    };
    var first = resumable()[0];
    if ((first && first.kind === 'local') || A.online !== 'checking') go();
    else whenOnline().then(go);
  }
  function onSay(text) {
    if (!A.ad) return;
    A.ad.say(String(text == null ? '' : text));
  }
  function guard(name, fn) {
    return function () {
      try { return fn.apply(null, arguments); } catch (e) { logErr(name + ' failed', e); toast('Something went wrong: ' + errMsg(e), 'error'); return undefined; }
    };
  }
  var handlers = {
    onAction: guard('onAction', onAction),
    onStartLocal: guard('onStartLocal', onStartLocal),
    onHostOnline: guard('onHostOnline', onHostOnline),
    onJoinOnline: guard('onJoinOnline', onJoinOnline),
    onLobbyCmd: guard('onLobbyCmd', onLobbyCmd),
    onLeave: guard('onLeave', onLeave),
    onResume: guard('onResume', onResume),
    onSay: guard('onSay', onSay)
  };

  /* ------------------------------------------------------------------ boot */
  function boot() {
    if (A.booted) return;
    A.booted = true;
    if (!CHI.UI || typeof CHI.UI.init !== 'function') { logErr('CHI.UI is missing; the game cannot start.'); return; }
    ui('init', handlers);
    showMenu();
    try {
      // a closing tab gives up its online lease at once (a reload in the same tab keeps its tab id anyway)
      if (typeof root.addEventListener === 'function') root.addEventListener('pagehide', function () { if (A.ad && A.ad.leaseCode) dropLease(A.ad.leaseCode); });
    } catch (e) { /* ignore */ }
    var before = JSON.stringify(resumable()[0] || null);
    whenOnline().then(function (t) {
      ui('setOnlineStatus', A.online);
      // the resumable set may differ now that availability is known; refresh the menu only if it is showing
      var scr = uiScreen();
      if (!A.ad && A.screen === 'menu' && (scr === null || scr === 'menu') && JSON.stringify(resumable()[0] || null) !== before) showMenu();
      if (t && typeof t.api.watchOpenGames === 'function') {
        try {
          A.unwatch = t.api.watchOpenGames(function (list) { A.openGames = Array.isArray(list) ? list.filter(isObj) : []; ui('setOpenGames', A.openGames); });
        } catch (e) { logErr('watchOpenGames failed', e); }
      }
    });
  }

  CHI.App = {
    boot: boot,
    handlers: handlers,
    info: function () {
      var ad = A.ad, st = ad ? ad.state() : null, inf = ad ? ad.info() : null;
      return { mode: ad ? ad.kind : null, screen: A.screen, code: ad ? (ad.code || null) : null, seq: st ? st.seq : null,
        phase: st ? st.phase : null, controllable: ad ? ad.controllable() : [], connection: inf ? inf.connection : 'ok',
        online: A.online, started: !!st, autoPlayAt: inf ? inf.autoPlayAt : null, lobby: ad && !st ? ad.lobby() : null };
    },
    state: function () { return A.ad ? A.ad.state() : null; },
    setTiming: function (o) { if (isObj(o)) Object.keys(timing).forEach(function (k) { if (typeof o[k] === 'number' && o[k] >= 0) timing[k] = o[k]; }); return timing; }
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.App;
})(typeof window !== 'undefined' ? window : globalThis);
