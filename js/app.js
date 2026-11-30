/* Windy City Tycoon — js/app.js — controller.
 * Wires CHI.UI to CHI.Engine / CHI.AI (local + host) and CHI.Net (online). Boots on DOMContentLoaded.
 *
 * Modes
 *   local  hot-seat humans + computer players on one screen; autosaves to localStorage 'wct.local.v1'.
 *   host   authoritative copy of the game; applies its own, the guests' (via CHI.Net) and the bots' actions;
 *          saves {code, cid, seats, rules, state, ak, hv} to 'wct.host.v1' after every change so a reload can
 *          Resume the same room code.
 *   guest  renders the host's decoded state; sends one action at a time; 'wct.guest.v1' remembers code + cid.
 * Bots: one timer at a time, ~700 ms (local) / ~650 ms (host), 250 ms once only bots are left. If CHI.AI
 *   returns nothing usable a fallback (decline trade, pass, raise cash, auction, roll, end turn, bankrupt) keeps
 *   the game moving. House rules: time limit checked after every successful endTurn (local + host).
 */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};

  var LOCAL_KEY = 'wct.local.v1', HOST_KEY = 'wct.host.v1', GUEST_KEY = 'wct.guest.v1';
  var MAX_SEATS = 6;
  var HOST_SAVE_TTL = 3 * 24 * 3600e3, GUEST_SAVE_TTL = 24 * 3600e3;
  var BOT_NAMES = ['Halsted', 'Ashland', 'Kedzie', 'Pulaski', 'Damen', 'Racine', 'Wacker', 'Clark'];
  var delays = { local: 700, host: 650, fast: 250 };

  var A = {
    booted: false, screen: 'none', mode: null, gen: 0,
    state: null, sess: null, code: null, profile: null,
    seats: [], rules: null, started: false, kicked: {}, myPid: null, guestLb: null, lastDecoded: null,
    hostGone: false, connection: 'ok', online: 'checking', openGames: [], connecting: false,
    botTimer: null, botTurnKey: null, botTurnActs: 0, pendingSends: 0,
    renderKey: null, lobbyKey: null, saveQueued: false, menuResumeKey: null
  };

  /* ------------------------------------------------------------------ utilities */
  function logErr(msg, e) { if (root.console) console.error('[app] ' + msg, e); }
  function ui(method) {
    var U = CHI.UI, args = Array.prototype.slice.call(arguments, 1);
    if (!U || typeof U[method] !== 'function') return undefined;
    try { return U[method].apply(U, args); } catch (e) { logErr('UI.' + method + ' failed', e); return undefined; }
  }
  function toast(text, kind) { ui('toast', String(text), kind || 'info'); }
  function lsGet(k) { try { var s = root.localStorage; var v = s && s.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { var s = root.localStorage; if (!s) return false; s.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function lsDel(k) { try { var s = root.localStorage; if (s) s.removeItem(k); } catch (e) { /* ignore */ } }
  function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
  function Eng() { return CHI.Engine; }
  function NetM() { return CHI.Net; }
  function who(st) { try { return Eng().whoMustAct(st); } catch (e) { return null; } }
  function playerOf(st, pid) {
    var ps = (st && st.players) || [];
    for (var i = 0; i < ps.length; i++) if (ps[i] && ps[i].id === pid) return ps[i];
    return null;
  }
  function legalOf(st, pid) { try { return Eng().legal(st, pid) || []; } catch (e) { return []; } }
  function seed() {
    try {
      var c = root.crypto;
      if (c && c.getRandomValues) { var a = new Uint32Array(1); c.getRandomValues(a); return a[0] >>> 0; }
    } catch (e) { /* fall through */ }
    return (Math.random() * 4294967296) >>> 0;
  }
  function pageHidden() { try { return typeof document !== 'undefined' && document.hidden === true; } catch (e) { return false; } }
  function errMsg(e) { return (e && e.message) ? e.message : String(e || 'Something went wrong'); }
  function defaultRules() { return { freeParking: false, roundLimit: 0, timeLimitMin: 0 }; }
  function publicRules(r) { r = r || defaultRules(); return { freeParking: !!r.freeParking, roundLimit: r.roundLimit | 0, timeLimitMin: r.timeLimitMin | 0 }; }
  function cleanRules(r) {
    var N = NetM();
    var x = N ? N.sanitizeRules(r) : { freeParking: !!(r && r.freeParking), roundLimit: 0, timeLimitMin: 0 };
    return publicRules(x);
  }
  function gameRules(r) {    // what Engine.createGame receives; the APP sets endsAt
    var x = publicRules(cleanRules(r));
    x.endsAt = x.timeLimitMin > 0 ? Date.now() + x.timeLimitMin * 60000 : null;
    return x;
  }
  function validState(st) { return isObj(st) && Array.isArray(st.players) && st.players.length >= 2 && isObj(st.props) && typeof st.phase === 'string'; }
  function profileOf(p) {
    var N = NetM();
    if (N) return N.sanitizeProfile(p);
    p = isObj(p) ? p : {};
    return { name: String(p.name || 'Player').slice(0, 14), color: p.color || '#e4002b', token: p.token || 'hotdog' };
  }

  /* ------------------------------------------------------------------ teardown / menu */
  function clearBot() { if (A.botTimer) { clearTimeout(A.botTimer); A.botTimer = null; } }
  function teardown() {
    clearBot();
    A.gen++;
    if (A.sess) { try { A.sess.leave(); } catch (e) { /* ignore */ } }
    A.sess = null; A.mode = null; A.state = null; A.code = null; A.profile = null;
    A.seats = []; A.rules = defaultRules(); A.started = false; A.kicked = {}; A.myPid = null; A.guestLb = null; A.lastDecoded = null;
    A.hostGone = false; A.connection = 'ok'; A.botTurnKey = null; A.botTurnActs = 0;
    A.renderKey = null; A.lobbyKey = null;
    if (A.pendingSends) { A.pendingSends = 0; }
    ui('busy', false);
  }

  function loadSave(kind) {
    var now = Date.now(), s;
    if (kind === 'local') { s = lsGet(LOCAL_KEY); return (s && validState(s.state) && s.state.phase !== 'gameOver') ? s : null; }
    if (kind === 'host') {
      s = lsGet(HOST_KEY);
      return (s && typeof s.code === 'string' && typeof s.cid === 'string' && Array.isArray(s.seats) && s.seats.length >= 1 &&
        (!s.started || validState(s.state)) && now - (s.savedAt || 0) < HOST_SAVE_TTL) ? s : null;
    }
    s = lsGet(GUEST_KEY);
    return (s && typeof s.code === 'string' && typeof s.cid === 'string' && now - (s.savedAt || 0) < GUEST_SAVE_TTL) ? s : null;
  }
  function resumeInfo() {
    var list = [], l = loadSave('local'), h = loadSave('host'), g = loadSave('guest');
    if (l) list.push({ kind: 'local', at: l.savedAt || 0, code: null, label: 'Local game' });
    if (A.online !== 'unavailable') {
      if (h) list.push({ kind: 'host', at: h.savedAt || 0, code: h.code, label: 'Online game ' + h.code + ' (host)' });
      if (g) list.push({ kind: 'guest', at: g.savedAt || 0, code: g.code, label: 'Online game ' + g.code });
    }
    list.sort(function (a, b) { return b.at - a.at; });
    return list[0] || null;
  }
  function showMenu() {
    A.screen = 'menu'; A.lobbyKey = null; A.renderKey = null;
    var r = resumeInfo();
    A.menuResumeKey = JSON.stringify(r);
    ui('showMenu', { canResume: !!r, online: A.online, openGames: A.openGames.slice(), resume: r });
  }

  /* ------------------------------------------------------------------ rendering */
  function hostPid() { return (A.state && A.state.players[0]) ? A.state.players[0].id : null; }
  function controllable() {
    var st = A.state;
    if (!st) return [];
    if (A.mode === 'local') return st.players.filter(function (p) { return !p.isBot; }).map(function (p) { return p.id; });
    if (A.mode === 'host') return hostPid() ? [hostPid()] : [];
    if (A.mode === 'guest') return A.myPid ? [A.myPid] : [];
    return [];
  }
  function seatCids() {
    if (A.mode === 'host') return A.seats.map(function (s) { return s.cid || null; });
    if (A.mode === 'guest' && A.guestLb) return A.guestLb.cids || [];
    return [];
  }
  function pidForCid(cid) {
    var i = seatCids().indexOf(cid);
    return (i >= 0 && A.state && A.state.players[i]) ? A.state.players[i].id : null;
  }
  function chatLines() {
    if (!A.sess || typeof A.sess.chat !== 'function') return [];
    return A.sess.chat().map(function (l) { return { pid: pidForCid(l.cid), name: l.name, text: l.text, at: l.at }; });
  }
  function connectedMap() {
    var out = {};
    if (!A.sess || !A.state || A.mode === 'local') return out;
    var cids = seatCids();
    A.state.players.forEach(function (p, i) {
      if (p.isBot) return;
      if (A.mode === 'guest' && i === 0) { out[p.id] = !A.hostGone; return; }
      out[p.id] = !!(cids[i] && A.sess.present(cids[i]));
    });
    return out;
  }
  function buildCtx() {
    var online = A.mode === 'host' || A.mode === 'guest';
    return {
      mode: A.mode,
      controllable: controllable(),
      code: online ? A.code : null,
      connection: online ? A.connection : 'ok',
      hostGone: A.mode === 'guest' ? !!A.hostGone : false,
      chat: chatLines(),
      canEndGame: A.mode === 'local' || A.mode === 'host',
      // extras (optional for the UI)
      me: A.mode === 'host' ? hostPid() : (A.mode === 'guest' ? A.myPid : null),
      spectator: A.mode === 'guest' && !A.myPid,
      connected: connectedMap()
    };
  }
  function renderGame(force) {
    if (!A.state) return;
    var ctx = buildCtx();
    var last = ctx.chat.length ? ctx.chat[ctx.chat.length - 1] : null;
    var key = A.state.seq + '|' + JSON.stringify([ctx.mode, ctx.controllable, ctx.code, ctx.connection, ctx.hostGone,
      ctx.canEndGame, ctx.chat.length, last ? last.at + ':' + last.text : '', ctx.connected]);
    if (!force && A.screen === 'game' && key === A.renderKey) return;
    A.renderKey = key;
    A.screen = 'game';
    ui('render', A.state, ctx);
  }
  function showLobbyView(view, force) {
    var key = JSON.stringify(view);
    if (!force && A.screen === 'lobby' && key === A.lobbyKey) return;
    A.lobbyKey = key; A.screen = 'lobby';
    ui('showLobby', view);
  }

  /* ------------------------------------------------------------------ authoritative apply (local + host) */
  function applyAuth(pid, action) {
    var st = A.state, res = null;
    if (!st) return { ok: false, error: 'No game in progress' };
    try { res = Eng().applyAction(st, pid, action); } catch (e) { logErr('engine threw on ' + (action && action.type), e); res = { ok: false, error: 'The rules engine hit an error' }; }
    if (!res || !res.ok || !res.state) return { ok: false, error: (res && res.error) || 'That move is not allowed right now' };
    var next = res.state;
    // House rule: time limit — checked after every successful endTurn (engine stays pure).
    if (action.type === 'endTurn' && next.phase !== 'gameOver' && next.options && next.options.endsAt &&
        Date.now() >= next.options.endsAt) {
      var cp = null;
      try { cp = Eng().currentPlayer(next); } catch (e) { cp = null; }
      var r2 = null;
      try { r2 = Eng().applyAction(next, cp ? cp.id : pid, { type: 'endGame', reason: 'time' }); } catch (e) { logErr('endGame(time) threw', e); }
      if (r2 && r2.ok && r2.state) next = r2.state;
    }
    A.state = next;
    committed();
    return { ok: true };
  }
  function committed() {
    if (A.mode === 'local') saveLocal();
    else if (A.mode === 'host') { if (A.sess) A.sess.setState(A.state); queueHostSave(); }
    renderGame();
    scheduleBots();
  }
  function saveLocal() {
    if (A.mode !== 'local' || !A.state) return;
    if (A.state.phase === 'gameOver') { lsDel(LOCAL_KEY); return; }
    lsSet(LOCAL_KEY, { v: 1, state: A.state, savedAt: Date.now() });
  }
  // Deferred to a microtask so CHI.Net has recorded the ack (ak) of the guest action being processed.
  function queueHostSave() {
    if (A.saveQueued) return;
    A.saveQueued = true;
    var gen = A.gen;
    Promise.resolve().then(function () { A.saveQueued = false; if (gen === A.gen) saveHost(); });
  }
  function saveHost() {
    if (A.mode !== 'host' || !A.sess) return;
    if (A.started && A.state && A.state.phase === 'gameOver') { lsDel(HOST_KEY); return; }
    lsSet(HOST_KEY, {
      v: 1, code: A.code, cid: A.sess.cid, profile: A.profile, seats: A.seats, rules: A.rules, started: A.started,
      kicked: Object.keys(A.kicked), state: A.started ? A.state : null, ak: A.sess.ackMap(), hv: A.sess.version(), savedAt: Date.now()
    });
  }

  /* ------------------------------------------------------------------ bots */
  function botsActive() { return A.mode === 'local' || (A.mode === 'host' && A.started); }
  function onlyBotsLeft(st) { return st.players.every(function (p) { return p.bankrupt || p.isBot; }); }
  function scheduleBots() {
    clearBot();
    var st = A.state;
    if (!st || st.phase === 'gameOver' || !botsActive()) return;
    var pid = who(st), p = pid && playerOf(st, pid);
    if (!p || !p.isBot) return;
    var ms = onlyBotsLeft(st) ? delays.fast : (A.mode === 'host' ? delays.host : delays.local);
    A.botTimer = setTimeout(botStep, ms);
  }
  function raiseCash(st, pid) {
    var E = Eng(), out = [], mine = [];
    try { mine = E.propsOf(st, pid) || []; } catch (e) { mine = []; }
    mine.forEach(function (idx) { try { var r = E.canSell(st, pid, idx); if (r && r.ok) out.push({ type: 'sell', idx: idx }); } catch (e) { /* ignore */ } });
    mine.forEach(function (idx) { try { var r = E.canMortgage(st, pid, idx); if (r && r.ok) out.push({ type: 'mortgage', idx: idx }); } catch (e) { /* ignore */ } });
    return out;
  }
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
    ['roll', 'endTurn', 'pass', 'payJail', 'auction', 'buy'].forEach(function (t) { if (L.indexOf(t) >= 0) out.push({ type: t }); });
    return out;
  }
  function botStep() {
    A.botTimer = null;
    var st = A.state;
    if (!st || st.phase === 'gameOver' || !botsActive()) return;
    if (A.mode === 'local' && pageHidden()) { A.botTimer = setTimeout(botStep, 1000); return; }
    var pid = who(st), p = pid && playerOf(st, pid);
    if (!p || !p.isBot) return;
    var tkey = st.turn + '/' + (st.round || 0);
    if (tkey !== A.botTurnKey) { A.botTurnKey = tkey; A.botTurnActs = 0; }
    A.botTurnActs++;
    var tries = [];
    if (A.botTurnActs <= 150 && CHI.AI && typeof CHI.AI.decide === 'function') {
      var act = null;
      try { act = CHI.AI.decide(st, pid); } catch (e) { logErr('AI.decide threw', e); }
      if (isObj(act) && typeof act.type === 'string') tries.push(act);
    }
    tries = tries.concat(fallbackActions(st, pid));
    for (var i = 0; i < tries.length; i++) {
      if (applyAuth(pid, tries[i]).ok) return;
    }
    if (root.console) console.warn('[app] computer player ' + pid + ' found no legal move');
    toast('A computer player is stuck. The host can end the game.', 'error');
  }

  /* ------------------------------------------------------------------ local mode */
  function sanitizePlayers(list) {
    var D = CHI.DATA || {}, C = D.COLORS || ['#e4002b'], T = D.TOKENS || [{ id: 'hotdog' }];
    if (!Array.isArray(list)) return [];
    return list.slice(0, MAX_SEATS).filter(isObj).map(function (p, i) {
      var prof = profileOf({ name: p.name, color: p.color || C[i % C.length], token: p.token || T[i % T.length].id });
      if (!p.name) prof.name = (p.isBot ? BOT_NAMES[i % BOT_NAMES.length] : 'Player ' + (i + 1));
      return { name: prof.name, color: prof.color, token: prof.token, isBot: !!p.isBot };
    });
  }
  function onStartLocal(cfg) {
    if (!Eng()) { toast('The game engine failed to load.', 'error'); return; }
    var players = sanitizePlayers(cfg && cfg.players);
    if (players.length < 2) { toast('Add at least 2 players.', 'error'); return; }
    var st;
    try { st = Eng().createGame({ players: players, seed: seed(), rules: gameRules(cfg && cfg.rules) }); }
    catch (e) { logErr('createGame failed', e); toast('Could not start the game: ' + errMsg(e), 'error'); return; }
    if (!validState(st)) { toast('Could not start the game.', 'error'); return; }
    teardown();
    A.mode = 'local'; A.state = st;
    saveLocal();
    renderGame(true);
    scheduleBots();
  }
  function resumeLocal() {
    var s = loadSave('local');
    if (!s) { toast('There is no saved game to resume.', 'info'); showMenu(); return; }
    teardown();
    A.mode = 'local'; A.state = s.state;
    renderGame(true);
    scheduleBots();
  }

  /* ------------------------------------------------------------------ host mode */
  function seatIndexOf(cid) { for (var i = 0; i < A.seats.length; i++) if (cid && A.seats[i].cid === cid) return i; return -1; }
  function pickFrom(pool, pref, used) {
    if (pref && pool.indexOf(pref) >= 0 && used.indexOf(pref) < 0) return pref;
    for (var i = 0; i < pool.length; i++) if (used.indexOf(pool[i]) < 0) return pool[i];
    return pref || pool[0];
  }
  function pickColor(pref) { return pickFrom((CHI.DATA && CHI.DATA.COLORS) || ['#e4002b'], pref, A.seats.map(function (s) { return s.co; })); }
  function pickToken(pref) {
    var ids = ((CHI.DATA && CHI.DATA.TOKENS) || [{ id: 'hotdog' }]).map(function (t) { return t.id; });
    return pickFrom(ids, pref, A.seats.map(function (s) { return s.tk; }));
  }
  function uniqueName(nm) {
    var names = A.seats.map(function (s) { return s.nm.toLowerCase(); });
    if (names.indexOf(nm.toLowerCase()) < 0) return nm;
    for (var k = 2; k < 10; k++) { var c = nm.slice(0, 12).trim() + ' ' + k; if (names.indexOf(c.toLowerCase()) < 0) return c; }
    return nm;
  }
  function makeBotSeat() {
    var names = A.seats.map(function (s) { return s.nm; }), nm = null;
    for (var i = 0; i < BOT_NAMES.length; i++) if (names.indexOf(BOT_NAMES[i]) < 0) { nm = BOT_NAMES[i]; break; }
    return { cid: null, nm: nm || ('Bot ' + (A.seats.length + 1)), tk: pickToken(null), co: pickColor(null), bot: true };
  }
  function lobbyWire() {
    if (A.started) return { started: true, max: MAX_SEATS, cids: A.seats.map(function (s) { return s.cid || null; }) };
    return {
      started: false, max: MAX_SEATS, rules: publicRules(A.rules), kicked: Object.keys(A.kicked).slice(-12),
      seats: A.seats.map(function (s) { return { cid: s.cid || null, nm: s.nm, tk: s.tk, co: s.co, bot: !!s.bot }; })
    };
  }
  function showHostLobby(force) {
    if (A.mode !== 'host' || !A.sess || A.started) return;
    var seats = A.seats.map(function (s, i) {
      return { seat: i, name: s.nm, color: s.co, token: s.tk, bot: !!s.bot, you: i === 0, connected: !!(s.bot || i === 0 || A.sess.present(s.cid)) };
    });
    var open = MAX_SEATS - seats.length;
    var note = seats.length < 2 ? 'Share the code ' + A.code + ' with friends, or add computer players.'
      : (open > 0 ? 'Ready to start. ' + open + ' seat' + (open === 1 ? '' : 's') + ' still open.' : 'The table is full. Ready to start.');
    showLobbyView({ code: A.code, isHost: true, seats: seats, canStart: seats.length >= 2, note: note, rules: publicRules(A.rules) }, force);
  }
  function hostLobbyChanged() {
    if (A.mode !== 'host' || !A.sess) return;
    A.sess.setLobby(lobbyWire());
    A.sess.setAdvert(A.started ? null : { seats: A.seats.length, max: MAX_SEATS });
    queueHostSave();
    showHostLobby();
  }
  function onHostChange(ev) {
    if (A.mode !== 'host' || !A.sess) return;
    A.connection = A.sess.connection();
    if (!A.started) {
      var changed = false;
      A.sess.guests().forEach(function (g) {
        var i = seatIndexOf(g.cid);
        if (g.bye) { if (i > 0) { A.seats.splice(i, 1); changed = true; } return; }
        if (i >= 0 || A.kicked[g.cid] || A.seats.length >= MAX_SEATS) return;
        A.seats.push({ cid: g.cid, nm: uniqueName(g.nm), tk: pickToken(g.tk), co: pickColor(g.co), bot: false });
        changed = true;
      });
      if (changed) hostLobbyChanged(); else showHostLobby();
      return;
    }
    renderGame();
  }
  // Guest action intent (already parsed by CHI.Net). Returns {ok, error} to acknowledge, or null to ignore.
  function onGuestAct(cid, a) {
    if (A.mode !== 'host') return null;
    if (!A.started || !A.state) return { ok: false, error: 'The game has not started yet' };
    var i = seatIndexOf(cid);
    if (i === 0) return null;                       // the host's own seat is only played on the host's screen
    if (i < 0 || A.seats[i].bot) return { ok: false, error: 'You are watching this game' };
    var action = NetM().sanitizeAction(a);
    if (!action) return { ok: false, error: 'That action was not understood' };
    if (action.type === 'endGame') return { ok: false, error: 'Only the host can end the game' };
    var pl = A.state.players[i];
    if (!pl) return { ok: false, error: 'No such seat' };
    return applyAuth(pl.id, action);
  }
  function wireHost(sess) {
    sess.onChange(onHostChange);
    sess.onAct(onGuestAct);
  }
  function ensureOnline() {
    var N = NetM();
    if (!N) return Promise.resolve(false);
    return N.available();
  }
  function onHostOnline(profile) {
    if (A.connecting) return;
    var prof = profileOf(profile);
    A.connecting = true;
    var gen = ++A.gen;
    ensureOnline().then(function (ok) {
      if (!ok) throw new Error('Online play is not available on this page (you need to be signed in to Claude).');
      return NetM().host(prof);
    }).then(function (sess) {
      A.connecting = false;
      if (gen !== A.gen) { sess.leave(); return; }
      teardown();
      A.mode = 'host'; A.sess = sess; A.code = sess.code; A.profile = prof;
      A.seats = [{ cid: sess.cid, nm: prof.name, tk: prof.token, co: prof.color, bot: false }];
      A.rules = defaultRules(); A.started = false; A.kicked = {};
      lsDel(GUEST_KEY);
      hostLobbyChanged();
      wireHost(sess);
    }).catch(function (e) {
      A.connecting = false;
      toast(errMsg(e), 'error');
    });
  }
  function startHostGame() {
    if (A.seats.length < 2) { toast('You need at least 2 players.', 'error'); return; }
    if (!Eng()) { toast('The game engine failed to load.', 'error'); return; }
    var st;
    try {
      st = Eng().createGame({
        players: A.seats.map(function (s) { return { name: s.nm, color: s.co, token: s.tk, isBot: !!s.bot }; }),
        seed: seed(), rules: gameRules(A.rules)
      });
    } catch (e) { logErr('createGame failed', e); toast('Could not start the game: ' + errMsg(e), 'error'); return; }
    if (!validState(st)) { toast('Could not start the game.', 'error'); return; }
    A.state = st; A.started = true;
    A.sess.setAdvert(null);
    A.sess.setLobby(lobbyWire());
    A.sess.setState(st);
    queueHostSave();
    renderGame(true);
    scheduleBots();
  }
  function onLobbyCmd(cmd) {
    if (A.mode !== 'host') { if (A.mode === 'guest') toast('Only the host can change the table.', 'info'); return; }
    if (A.started || !isObj(cmd)) return;
    switch (cmd.type) {
      case 'addBot':
        if (A.seats.length >= MAX_SEATS) { toast('The table is full.', 'info'); return; }
        A.seats.push(makeBotSeat());
        break;
      case 'removeSeat':
        var i = typeof cmd.seat === 'string' ? parseInt(cmd.seat, 10) : cmd.seat;
        if (!(i >= 1 && i < A.seats.length)) return;
        if (A.seats[i].cid) A.kicked[A.seats[i].cid] = true;
        A.seats.splice(i, 1);
        break;
      case 'rules':
        A.rules = cleanRules(cmd.rules);
        break;
      case 'start':
        startHostGame();
        return;
      default:
        return;
    }
    hostLobbyChanged();
  }
  function resumeHost() {
    var h = loadSave('host');
    if (!h) { toast('There is no hosted game to resume.', 'info'); showMenu(); return; }
    if (A.connecting) return;
    A.connecting = true;
    var gen = ++A.gen;
    ensureOnline().then(function (ok) {
      if (!ok) throw new Error('Online play is not available on this page.');
      return NetM().host(h.profile || { name: h.seats[0].nm, color: h.seats[0].co, token: h.seats[0].tk }, h.code, { cid: h.cid, ak: h.ak, hv: h.hv });
    }).then(function (sess) {
      A.connecting = false;
      if (gen !== A.gen) { sess.leave(); return; }
      teardown();
      A.mode = 'host'; A.sess = sess; A.code = sess.code; A.profile = profileOf(h.profile);
      A.seats = h.seats.slice(0, MAX_SEATS).filter(isObj).map(function (s) { return { cid: s.cid || null, nm: String(s.nm || 'Player'), tk: s.tk, co: s.co, bot: !!s.bot }; });
      A.rules = cleanRules(h.rules); A.started = !!h.started; A.kicked = {};
      (h.kicked || []).forEach(function (c) { A.kicked[c] = true; });
      if (A.started) {
        A.state = h.state;
        sess.setAdvert(null);
        sess.setLobby(lobbyWire());
        sess.setState(A.state);
        queueHostSave();
        renderGame(true);
        scheduleBots();
      } else hostLobbyChanged();
      wireHost(sess);
      toast('Game ' + A.code + ' is back online.', 'good');
    }).catch(function (e) {
      A.connecting = false;
      toast(errMsg(e), 'error');
    });
  }

  /* ------------------------------------------------------------------ guest mode */
  function clockFix(st, off) {
    if (!st.options || typeof st.options.endsAt !== 'number' || !(Math.abs(off) >= 2000)) return st;
    var c = {}, k;
    for (k in st) if (Object.prototype.hasOwnProperty.call(st, k)) c[k] = st[k];
    c.options = {};
    for (k in st.options) if (Object.prototype.hasOwnProperty.call(st.options, k)) c.options[k] = st.options[k];
    c.options.endsAt = st.options.endsAt - off;   // host clock -> local clock
    return c;
  }
  function showGuestLobby(lb) {
    var s = A.sess, seats = [], mine = -1;
    if (lb && !lb.started) seats = lb.seats.map(function (x, i) {
      if (x.cid && x.cid === s.cid) mine = i;
      return { seat: i, name: x.nm, color: x.co, token: x.tk, bot: x.bot, you: !!(x.cid && x.cid === s.cid),
        connected: !!(x.bot || (i === 0 ? !A.hostGone : s.present(x.cid))) };
    });
    var kicked = !!(lb && Array.isArray(lb.kicked) && lb.kicked.indexOf(s.cid) >= 0);
    var note;
    if (!lb) note = 'Connecting to the host…';
    else if (A.hostGone) note = 'The host disconnected. Waiting for them to come back…';
    else if (mine >= 0) note = "You're in! Waiting for the host to start the game…";
    else if (kicked) note = 'The host removed you from the table. You can still watch once the game starts.';
    else if (seats.length >= (lb.max || MAX_SEATS)) note = 'The table is full. You will watch as a spectator.';
    else note = 'Taking a seat…';
    showLobbyView({ code: A.code, isHost: false, seats: seats, canStart: false, note: note,
      rules: (lb && lb.rules) ? publicRules(lb.rules) : publicRules(defaultRules()) });
  }
  function onGuestChange(ev) {
    if (A.mode !== 'guest' || !A.sess) return;
    var s = A.sess, h = s.hostInfo();
    A.hostGone = s.hostGone();
    A.connection = s.connection();
    if (ev && ev.busy) ui('busy', s.busy());
    var lb = h ? h.lb : null;
    if (lb) A.guestLb = lb;
    if (lb && lb.started) {
      var st = s.state();
      if (st) {
        if (st !== A.lastDecoded) { A.lastDecoded = st; A.state = clockFix(st, s.clockOffset()); }
        var i = lb.cids.indexOf(s.cid);
        A.myPid = (i >= 0 && A.state.players[i]) ? A.state.players[i].id : null;
        renderGame();
        return;
      }
    }
    if (A.screen === 'game' && A.state) { renderGame(); return; }
    showGuestLobby(lb);
  }
  function joinGame(code, prof, cid, isResume) {
    if (A.connecting) return;
    A.connecting = true;
    var gen = ++A.gen;
    ensureOnline().then(function (ok) {
      if (!ok) throw new Error('Online play is not available on this page (you need to be signed in to Claude).');
      return NetM().join(code, prof, { cid: cid || undefined });
    }).then(function (sess) {
      A.connecting = false;
      if (gen !== A.gen) { sess.leave(); return; }
      teardown();
      A.mode = 'guest'; A.sess = sess; A.code = sess.code; A.profile = prof;
      lsSet(GUEST_KEY, { v: 1, code: sess.code, cid: sess.cid, profile: prof, savedAt: Date.now() });
      sess.onChange(onGuestChange);
      onGuestChange({ host: true });
    }).catch(function (e) {
      A.connecting = false;
      if (isResume) lsDel(GUEST_KEY);
      toast(errMsg(e), 'error');
      if (A.screen === 'menu') showMenu();
    });
  }
  function onJoinOnline(code, profile) {
    var N = NetM(), c = N ? N.normalizeCode(String(code || '')) : null;
    if (!c) { toast('Enter the 4-character game code, like K7QX.', 'error'); return; }
    var prof = profileOf(profile);
    var g = loadSave('guest');
    joinGame(c, prof, (g && g.code === c) ? g.cid : null, false);
  }
  function guestSend(pid, action) {
    if (action.type === 'endGame') { toast('Only the host can end the game.', 'info'); return; }
    if (!A.myPid) { toast("You're watching this game.", 'info'); return; }
    if (pid !== A.myPid) { toast('You can only act for your own seat.', 'error'); return; }
    var clean = NetM().sanitizeAction(action);
    if (!clean) { toast('That action was not understood.', 'error'); return; }
    var sess = A.sess;
    A.pendingSends++;
    ui('busy', true);
    sess.send(clean).then(function (res) {
      if (sess !== A.sess) return;
      A.pendingSends = Math.max(0, A.pendingSends - 1);
      ui('busy', A.pendingSends > 0 || sess.busy());
      if (!res || !res.ok) toast((res && res.error) || 'Move failed', 'error');
    });
  }

  /* ------------------------------------------------------------------ UI handlers */
  function onAction(pid, action) {
    if (!A.state || !isObj(action) || typeof action.type !== 'string') return;
    if (A.mode === 'guest') { guestSend(pid, action); return; }
    if (A.mode !== 'local' && A.mode !== 'host') return;
    if (!A.started && A.mode === 'host') return;
    var ctl = controllable(), actor = pid;
    if (action.type === 'endGame') {
      if (ctl.indexOf(actor) < 0) { var cp = null; try { cp = Eng().currentPlayer(A.state); } catch (e) { cp = null; } actor = ctl[0] || (cp && cp.id); }
    } else if (ctl.indexOf(pid) < 0) {
      toast(A.mode === 'host' ? 'You can only act for your own seat.' : 'A computer player is deciding.', 'error');
      return;
    }
    var r = applyAuth(actor, action);
    if (!r.ok) toast(r.error, 'error');
  }
  function onLeave() {
    var wasLobby = A.screen === 'lobby';
    if (A.mode === 'guest' && wasLobby) lsDel(GUEST_KEY);
    if (A.mode === 'host' && !A.started) lsDel(HOST_KEY);
    A.connecting = false;
    teardown();
    showMenu();
  }
  function onResume() {
    var r = resumeInfo();
    if (!r) { toast('There is no saved game to resume.', 'info'); showMenu(); return; }
    if (r.kind === 'local') { resumeLocal(); return; }
    if (r.kind === 'host') { resumeHost(); return; }
    var g = loadSave('guest');
    joinGame(g.code, profileOf(g.profile), g.cid, true);
  }
  function onSay(text) {
    if (!A.sess || (A.mode !== 'host' && A.mode !== 'guest')) return;
    A.sess.say(text);
    if (A.screen === 'game') renderGame();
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
    A.rules = defaultRules();
    if (!CHI.UI || typeof CHI.UI.init !== 'function') { logErr('CHI.UI is missing; the game cannot start.'); return; }
    ui('init', handlers);
    showMenu();
    var N = NetM();
    if (!N) { A.online = 'unavailable'; ui('setOnlineStatus', A.online); return; }
    N.available().then(function (ok) {
      A.online = ok ? 'available' : 'unavailable';
      ui('setOnlineStatus', A.online);
      if (A.screen === 'menu' && JSON.stringify(resumeInfo()) !== A.menuResumeKey) showMenu();
      if (ok) N.watchOpenGames(function (list) { A.openGames = list; ui('setOpenGames', list); });
    });
  }

  CHI.App = {
    boot: boot,
    handlers: handlers,
    info: function () {
      return { mode: A.mode, screen: A.screen, code: A.code, seq: A.state ? A.state.seq : null, phase: A.state ? A.state.phase : null,
        myPid: A.myPid, hostGone: A.hostGone, connection: A.connection, online: A.online, seats: A.seats.length, started: A.started };
    },
    state: function () { return A.state; },
    setBotDelays: function (o) { if (isObj(o)) ['local', 'host', 'fast'].forEach(function (k) { if (typeof o[k] === 'number' && o[k] >= 0) delays[k] = o[k]; }); return delays; }
  };

  if (typeof document !== 'undefined' && document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  if (typeof module !== 'undefined' && module.exports) module.exports = CHI.App;
})(typeof window !== 'undefined' ? window : globalThis);
