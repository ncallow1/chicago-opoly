'use strict';
/* Node tests for js/app.js's 'server' adapter (online via CHI.NetHttp) against a scriptable fake CHI.NetHttp that
 * implements the ServerSession API documented in the SESSION ADAPTERS header of js/app.js.
 * Run: node tests/app-server.test.js    (the real client + server are covered by tests/app-online.test.js) */
const assert = require('assert');
const { makeEnv, makeClient, MemStorage } = require('./app-harness');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
function same(a, b, msg) { assert.deepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), msg); }

// ------------------------------------------------------------ scriptable fake transport (one per page)
function installFake(sb, page) {
  const F = page.fake = { calls: [], sessions: [], joinError: null, offset: 0 };
  function session(code, isHost, seat) {
    const listeners = [];
    const S = {
      code, cid: 'c' + (isHost ? 'host' : 'gst') + '00000001', _view: null,
      view: () => S._view,
      onChange: (fn) => { listeners.push(fn); return () => {}; },
      emit: (ev) => listeners.slice().forEach((fn) => fn(ev || {})),
      setView: (v) => { S._view = v; S.emit({ seq: v.seq }); },
      send: (a) => { F.calls.push(['send', a]); return new Promise((r) => { S.resolveSend = r; }); },
      lobbyCmd: (c) => { F.calls.push(['lobbyCmd', c]); return Promise.resolve({ ok: true }); },
      say: (t) => { F.calls.push(['say', t]); return Promise.resolve({ ok: true }); },
      connection: () => 'ok',
      clockOffset: () => F.offset,
      resumeInfo: () => ({ code, cid: S.cid, secret: 'sekret-' + code }),
      leave: () => { F.calls.push(['leave']); return Promise.resolve({ ok: true }); },
      close: () => { F.calls.push(['close']); }
    };
    S.setView(lobbyView(code, isHost, seat, 1));
    F.sessions.push(S);
    return S;
  }
  sb.CHI.NetHttp = {
    available: () => Promise.resolve(true),
    watchOpenGames: (cb) => { F.openCb = cb; return () => {}; },
    host: (profile) => { F.calls.push(['host', profile]); return Promise.resolve(session('K7QX', true, 0)); },
    join: function (code, profile, resume) {
      F.calls.push(['join', code, profile, arguments.length, resume === undefined ? 'undef' : resume]);
      if (F.joinError) return Promise.reject(F.joinError);
      return Promise.resolve(session(code, false, 1));
    }
  };
}
let NOW = () => 0;                 // set per env: the pages' virtual clock
function lobbyView(code, isHost, seat, seq) {
  return { code, seq, now: NOW(), started: false, closed: false, max: 6,
    you: { cid: 'cx', seat, pid: null, isHost, spectator: seat === null, kicked: false },
    seats: [{ seat: 0, pid: null, name: 'Hana', token: 'pizza', color: '#1d6fd1', bot: false, host: true, you: isHost, left: false, connected: true },
      { seat: 1, pid: null, name: 'Gus', token: 'bike', color: '#e4002b', bot: false, host: false, you: !isHost, left: false, connected: true }],
    canStart: isHost, rules: { freeParking: true, roundLimit: 20, timeLimitMin: 30, endsAt: null }, state: null, chat: [], autoPlayAt: null };
}
function gameView(page, base, extra) {
  const E = page.CHI.Engine;
  const st = E.createGame({ players: [{ name: 'Hana', color: '#1d6fd1', token: 'pizza' }, { name: 'Gus', color: '#e4002b', token: 'bike' }],
    seed: 42, rules: { timeLimitMin: 30, endsAt: NOW() + 30 * 60000 } });
  delete st.rng; delete st.decks;
  const v = JSON.parse(JSON.stringify(base));
  v.seq = base.seq + 1; v.started = true; v.canStart = false; v.state = st; v.now = NOW();
  v.you.pid = v.you.seat === null ? null : 'p' + (v.you.seat + 1);
  v.seats.forEach((s, i) => { s.pid = 'p' + (i + 1); });
  return Object.assign(v, extra || {});
}

async function boot(env, name, more) {
  NOW = () => env.clock.now();
  const page = makeClient(env, Object.assign({ name, beforeApp: (sb, c) => installFake(sb, c) }, more || {}));
  await env.clock.runUntil(() => page.online, 20000);
  return page;
}

(async () => {
  console.log('app server adapter (fake CHI.NetHttp)');

  await test('available NetHttp -> online available, open games listed, host lobby + host-only commands', async () => {
    const env = makeEnv({ seed: 1 });
    const h = await boot(env, 'host');
    assert.strictEqual(h.online, 'available');
    h.fake.openCb([{ code: 'K7QX', hostName: 'Hana', seats: 1, max: 6 }, 'junk']);
    same(h.openGames, [{ code: 'K7QX', hostName: 'Hana', seats: 1, max: 6 }]);
    h.handlers.onHostOnline({ name: 'Hana', color: '#1d6fd1', token: 'pizza' });
    await env.clock.runUntil(() => h.screen === 'lobby', 5000);
    assert.strictEqual(h.lobby.isHost, true);
    assert.strictEqual(h.lobby.canStart, true);
    assert.ok(/Ready to start/.test(h.lobby.note));
    same(h.lobby.rules, { freeParking: true, roundLimit: 20, timeLimitMin: 30 });
    h.handlers.onLobbyCmd({ type: 'addBot' });
    h.handlers.onLobbyCmd({ type: 'rules', rules: { freeParking: 'yes', roundLimit: '30', timeLimitMin: 9999 } });
    await env.clock.advance(10);
    const cmds = h.fake.calls.filter((c) => c[0] === 'lobbyCmd').map((c) => c[1]);
    same(cmds, [{ type: 'addBot' }, { type: 'rules', rules: { freeParking: false, roundLimit: 30, timeLimitMin: 0 } }], 'rules are cleaned before sending');
    // a guest page may not change the table
    const g = await boot(env, 'guest');
    g.handlers.onJoinOnline('k7-qx', { name: 'Gus' });
    await env.clock.runUntil(() => g.screen === 'lobby', 5000);
    assert.strictEqual(g.lobby.isHost, false);
    assert.ok(/You're in/.test(g.lobby.note));
    g.handlers.onLobbyCmd({ type: 'start' });
    assert.ok(g.toasts.some((t) => /Only the host/.test(t.text)));
    assert.strictEqual(g.fake.calls.filter((c) => c[0] === 'lobbyCmd').length, 0);
    same(g.fake.calls[0].slice(0, 4), ['join', 'K7QX', { name: 'Gus', color: '#e4002b', token: 'hotdog' }, 2], 'plain join: (code, profile) so the client may reclaim a seat it saved');
  });

  await test('game: ctx.mode server, own seat, clock offset applied to autoPlayAt and endsAt, sends + busy, chat, waiting', async () => {
    const env = makeEnv({ seed: 2 });
    const g = await boot(env, 'guest');
    g.handlers.onJoinOnline('K7QX', { name: 'Gus' });
    await env.clock.runUntil(() => g.screen === 'lobby', 5000);
    g.fake.offset = 5000;                                   // the server clock runs 5 s ahead of this page
    const S = g.fake.sessions[0];
    const t = env.clock.now();
    const v = gameView(g, S._view, { autoPlayAt: t + 5000 + 45000, chat: [{ n: 1, pid: 'p1', seat: 0, name: 'Hana', text: 'hi all', at: t + 5000 }] });
    const serverEnds = v.state.options.endsAt;
    S.setView(v);
    assert.strictEqual(g.screen, 'game');
    assert.strictEqual(g.ctx.mode, 'server');
    same(g.ctx.controllable, ['p2']);
    assert.strictEqual(g.ctx.canEndGame, false);
    assert.strictEqual(g.ctx.code, 'K7QX');
    assert.strictEqual(g.ctx.autoPlayAt, t + 45000, 'autoPlayAt in this page\'s clock');
    assert.strictEqual(g.state.options.endsAt, serverEnds - 5000, 'endsAt in this page\'s clock');
    same(g.ctx.chat, [{ pid: 'p1', name: 'Hana', text: 'hi all', at: t }]);
    S.setView(Object.assign({}, v, { seq: v.seq + 1 }));          // same chat line again: no duplicate
    assert.strictEqual(g.ctx.chat.length, 1);
    // acting for another seat / spectating is refused locally; own actions are sanitized and sent
    g.handlers.onAction('p1', { type: 'roll' });
    assert.ok(g.toasts.some((t) => /own seat/.test(t.text)));
    g.handlers.onAction('p2', { type: 'roll', junk: { x: 1 } });
    await env.clock.advance(5);
    same(g.fake.calls.filter((c) => c[0] === 'send').map((c) => c[1]), [{ type: 'roll' }]);
    assert.strictEqual(g.busy, true, 'busy while the send is out');
    S.emit({ waiting: true });
    assert.ok(g.toasts.some((t) => /not confirmed/.test(t.text)), 'waiting notice');
    S.resolveSend({ ok: false, error: 'Not your turn.' });
    await env.clock.advance(5);
    assert.strictEqual(g.busy, false);
    assert.ok(g.toasts.some((t) => t.kind === 'error' && t.text === 'Not your turn.'));
    g.handlers.onAction('p2', { type: 'endGame' });
    assert.ok(g.toasts.some((t) => /Only the host can end/.test(t.text)));
    g.handlers.onSay('  good   luck  ');
    await env.clock.advance(5);
    same(g.fake.calls.filter((c) => c[0] === 'say').map((c) => c[1]), ['good luck']);
    // the save carries the client's resume info
    const saved = JSON.parse(g.storage.local.getItem('wct.server.v1'));
    same(saved.resume, { code: 'K7QX', cid: S.cid, secret: 'sekret-K7QX' });
  });

  await test('host page: End game is sent as an action; closed game -> menu + toast; closed after game over keeps results', async () => {
    const env = makeEnv({ seed: 3 });
    const h = await boot(env, 'host');
    h.handlers.onHostOnline({ name: 'Hana' });
    await env.clock.runUntil(() => h.screen === 'lobby', 5000);
    const S = h.fake.sessions[0];
    S.setView(gameView(h, S._view));
    assert.strictEqual(h.ctx.canEndGame, true);
    h.handlers.onAction('p2', { type: 'endGame' });
    await env.clock.advance(5);
    same(h.fake.calls.filter((c) => c[0] === 'send').map((c) => c[1]), [{ type: 'endGame', reason: 'manual' }]);
    S.resolveSend({ ok: true });
    await env.clock.advance(5);
    S.setView(Object.assign({}, S._view, { seq: S._view.seq + 1, closed: true }));
    assert.strictEqual(h.screen, 'menu', 'closed game -> menu');
    assert.ok(h.toasts.some((t) => /closed this game/.test(t.text)));
    assert.strictEqual(h.storage.local.getItem('wct.server.v1'), null, 'nothing left to resume');
    assert.ok(h.fake.calls.some((c) => c[0] === 'close'), 'polling stopped without leaving');
    // finished game: the results stay on screen when the server later drops the room
    h.handlers.onHostOnline({ name: 'Hana' });
    await env.clock.runUntil(() => h.fake.sessions.length === 2 && h.screen === 'lobby', 5000);
    const S2 = h.fake.sessions[1];
    const v = gameView(h, S2._view);
    v.state.phase = 'gameOver'; v.state.winner = 'p1';
    S2.setView(v);
    assert.strictEqual(h.screen, 'game');
    S2.setView(Object.assign({}, v, { seq: v.seq + 1, closed: true }));
    assert.strictEqual(h.screen, 'game', 'results stay');
  });

  await test('resume: reload -> Resume joins with the saved resume info; a closed game clears the save; another tab -> fresh join', async () => {
    const env = makeEnv({ seed: 4 });
    const storage = { local: new MemStorage(), session: new MemStorage() };
    let g = await boot(env, 'guest', { storage });
    g.handlers.onJoinOnline('K7QX', { name: 'Gus' });
    await env.clock.runUntil(() => g.screen === 'lobby', 5000);
    const S = g.fake.sessions[0];
    S.setView(gameView(g, S._view));
    g = g.reload({ beforeApp: (sb, c) => installFake(sb, c) });
    await env.clock.runUntil(() => g.online, 20000);
    assert.strictEqual(g.menu.canResume, true);
    assert.strictEqual(g.menu.resume.label, 'Online game K7QX');
    g.handlers.onResume();
    await env.clock.runUntil(() => g.screen === 'lobby' || g.screen === 'game', 5000);
    const j = g.fake.calls.find((c) => c[0] === 'join');
    same(j.slice(1, 5), ['K7QX', { name: 'Gus', color: '#e4002b', token: 'hotdog' }, 3, { code: 'K7QX', cid: S.cid, secret: 'sekret-K7QX' }]);
    // a resume that finds the game gone forgets it
    g = g.reload({ beforeApp: (sb, c) => { installFake(sb, c); const e = new Error('That game was not found.'); e.closed = true; e.status = 404; c.fake.joinError = e; } });
    await env.clock.runUntil(() => g.online, 20000);
    g.handlers.onResume();
    await env.clock.advance(50);
    assert.ok(g.toasts.some((t) => /not found/.test(t.text)));
    assert.strictEqual(g.storage.local.getItem('wct.server.v1'), null, 'gone game forgotten');
    assert.strictEqual(g.menu.canResume, false);
    // another live tab holds the seat for this code: join as a new client (explicit null resume)
    storage.local.setItem('wct.server.v1', JSON.stringify({ v: 1, code: 'ZZ22', profile: { name: 'Gus' }, resume: { code: 'ZZ22', cid: 'cother', secret: 's' }, savedAt: env.clock.now() }));
    storage.local.setItem('wct.lease.ZZ22', JSON.stringify({ tab: 'tsomeothertab', beat: env.clock.now() }));
    g.handlers.onResume();
    assert.ok(g.toasts.some((t) => /already open in another tab/.test(t.text)), 'Resume refused while another tab plays it');
    g.fake.joinError = null;
    g.handlers.onJoinOnline('ZZ22', { name: 'Gus' });
    await env.clock.runUntil(() => g.fake.calls.some((c) => c[0] === 'join' && c[1] === 'ZZ22'), 5000);
    const j2 = g.fake.calls.find((c) => c[0] === 'join' && c[1] === 'ZZ22');
    same([j2[3], j2[4]], [3, null], 'fresh join while the seat is live elsewhere');
    // our own lease is written while the session is open
    await env.clock.runUntil(() => g.screen === 'lobby', 5000);
    const lease = JSON.parse(storage.local.getItem('wct.lease.ZZ22'));
    assert.ok(lease && lease.tab === JSON.parse(storage.session.getItem("wct.tab")), "this tab holds the lease now: " + JSON.stringify([lease, storage.session.getItem("wct.tab"), g.screen, g.fake.sessions.map((s) => s.code)]));
    g.handlers.onLeave();
    assert.strictEqual(storage.local.getItem('wct.lease.ZZ22'), null, 'lease dropped on leave');
    assert.ok(g.fake.calls.some((c) => c[0] === 'leave'), 'explicit leave tells the server');
  });

  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})();
