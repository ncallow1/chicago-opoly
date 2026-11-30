'use strict';
/* Node tests for js/app.js local mode (and boot / online availability), run in vm "documents" on a virtual clock
 * with a recording UI stub (tests/app-harness.js).  Run: node tests/app-local.test.js */
const assert = require('assert');
const { makeEnv, makeClient, canon } = require('./app-harness');

let passed = 0, failed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; console.log('  ok   ' + name + '  (' + (Date.now() - t0) + ' ms)'); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
}
// objects from the vm documents have other prototypes: compare plain JSON copies
function same(a, b, msg) { assert.deepStrictEqual(JSON.parse(JSON.stringify(a === undefined ? null : a)), JSON.parse(JSON.stringify(b === undefined ? null : b)), msg); }
function noErrors(c) {
  assert.deepStrictEqual(c.errors, [], c.name + ' logged errors: ' + c.errors.slice(0, 3).join(' | '));
  assert.deepStrictEqual(c.warnings, [], c.name + ' logged warnings: ' + c.warnings.slice(0, 3).join(' | '));
}
const HUMAN = (name, extra) => Object.assign({ name, color: '#1d6fd1', token: 'pizza', isBot: false }, extra || {});
const BOT = () => ({ name: '', isBot: true });
function savedSeq(c) { const s = c.storage.local.getItem('wct.local.v1'); return s ? JSON.parse(s).state.seq : null; }

async function bootAndOnline() {
  const env = makeEnv({ seed: 1 });
  const c = makeClient(env, { name: 'boot' });
  same(c.calls.slice(0, 2), ['init', 'showMenu'], 'init then showMenu');
  same(c.menu, { canResume: false, online: 'checking', openGames: [], resume: null });
  await env.clock.runUntil(() => c.online !== null, 20000);
  assert.strictEqual(c.online, 'unavailable', 'no CHI.NetHttp -> online unavailable (the room transport is never used)');
  c.handlers.onHostOnline({ name: 'X' });
  c.handlers.onJoinOnline('K7QX', { name: 'X' });
  assert.strictEqual(c.toasts.filter((t) => /not available/.test(t.text)).length, 2, 'online buttons explain they are unavailable');
  assert.strictEqual(c.screen, 'menu');
  // a NetHttp that says false, or never answers, is unavailable too (bounded wait)
  const c2 = makeClient(env, { name: 'nethttp-false', beforeApp: (sb) => { sb.CHI.NetHttp = { available: () => Promise.resolve(false) }; } });
  const c3 = makeClient(env, { name: 'nethttp-hangs', beforeApp: (sb) => { sb.CHI.NetHttp = { available: () => new Promise(() => {}) }; } });
  await env.clock.runUntil(() => c2.online && c3.online, 30000);
  assert.strictEqual(c2.online, 'unavailable');
  assert.strictEqual(c3.online, 'unavailable', 'hanging availability check times out');
  [c, c2, c3].forEach(noErrors);
}

async function fullLocalGame() {
  const env = makeEnv({ seed: 2 });
  const c = makeClient(env, { name: 'local', autoplay: true });
  await env.clock.runUntil(() => c.online, 20000);
  c.handlers.onStartLocal({ players: [HUMAN('Noah'), BOT(), BOT(), BOT()], rules: { freeParking: true, roundLimit: 25, timeLimitMin: 0 } });
  assert.strictEqual(c.screen, 'game');
  const st0 = c.state;
  same(st0.players.map((p) => p.name), ['Noah', 'Halsted', 'Ashland', 'Kedzie'], 'bots get distinct default names');
  assert.strictEqual(new Set(st0.players.map((p) => p.color)).size, 4, 'distinct colours');
  same(st0.options, { startCash: 1500, freeParking: true, roundLimit: 25, timeLimitMin: 0, endsAt: null });
  same(c.ctx, { mode: 'local', controllable: ['p1'], code: null, connection: 'ok', hostGone: false, chat: [], canEndGame: true,
    autoPlayAt: null, me: null, spectator: false, connected: {} });
  let lastSeq = -1, saveMismatch = 0, botGaps = [], lastAt = env.clock.now(), autoPlay = 0, seqRegress = 0;
  c.onRender = (st, ctx) => {
    if (st.seq < lastSeq) seqRegress++;
    if (st.seq !== lastSeq) {
      if (st.phase !== 'gameOver' && savedSeq(c) !== st.seq) saveMismatch++;
      botGaps.push(env.clock.now() - lastAt);
      lastAt = env.clock.now();
      lastSeq = st.seq;
    }
    if (ctx.autoPlayAt !== null) autoPlay++;
  };
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 6 * 3600e3), 'game finished');
  const st = c.state;
  console.log('       ' + st.seq + ' actions, round ' + st.round + ', human acted ' + c.acted + ', winner ' + st.winner + ', pot ' + st.pot);
  assert.strictEqual(saveMismatch, 0, 'autosaved after every action');
  assert.strictEqual(seqRegress, 0);
  assert.strictEqual(autoPlay, 0, 'local mode never shows auto-play');
  assert.ok(c.acted > 20, 'human played');
  assert.strictEqual(c.storage.local.getItem('wct.local.v1'), null, 'finished game removes the save');
  assert.ok(Math.min(...botGaps.filter((g) => g > 0)) >= 160, 'no instant bot moves while a human plays');
  c.handlers.onLeave();
  assert.strictEqual(c.screen, 'menu');
  assert.strictEqual(c.menu.canResume, false);
  noErrors(c);
}

async function botPacing() {
  const env = makeEnv({ seed: 3 });
  const c = makeClient(env, { name: 'pace', autoplay: false });
  await env.clock.runUntil(() => c.online, 20000);
  // one human who goes bankrupt fast is hard to arrange; measure both regimes directly instead
  c.handlers.onStartLocal({ players: [BOT(), BOT(), BOT()], rules: { roundLimit: 8 } });
  const gaps = [];
  let last = env.clock.now(), seq = c.state.seq;
  c.onRender = (st) => { if (st.seq !== seq) { gaps.push(env.clock.now() - last); last = env.clock.now(); seq = st.seq; } };
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 3600e3), 'all-bot game finished');
  assert.ok(gaps.every((g) => g >= 250 && g <= 300), 'only bots: ~250 ms per move, got ' + Math.min(...gaps) + '..' + Math.max(...gaps));
  const c2 = makeClient(env, { name: 'pace2', autoplay: false });
  await env.clock.runUntil(() => c2.online, 20000);
  c2.handlers.onStartLocal({ players: [BOT(), HUMAN('Waiting')], rules: {} });
  const t0 = env.clock.now();
  assert.ok(await env.clock.runUntil(() => c2.state.seq >= 1, 5000));
  const d = env.clock.now() - t0;
  assert.ok(d >= 700 && d < 800, 'a human is still in: ~700 ms per bot move, got ' + d);
  noErrors(c); noErrors(c2);
}

async function hotSeatAndResume() {
  const env = makeEnv({ seed: 4 });
  let c = makeClient(env, { name: 'hotseat', autoplay: true });
  await env.clock.runUntil(() => c.online, 20000);
  c.handlers.onStartLocal({ players: [HUMAN('Ana'), HUMAN('Ben', { color: '#e4002b', token: 'bike' }), BOT()], rules: {} });
  same(c.ctx.controllable, ['p1', 'p2'], 'hot-seat: every human seat is controllable');
  // acting for the computer seat is refused politely
  c.handlers.onAction('p3', { type: 'roll' });
  assert.ok(c.toasts.some((t) => /computer player/.test(t.text)));
  // a bad action never throws
  c.handlers.onAction('p1', { type: 'build', idx: 'nope' });
  c.handlers.onAction('p1', null);
  c.handlers.onAction('p1', { type: 'teleport' });
  assert.ok(c.toasts.some((t) => t.kind === 'error'));
  assert.ok(await env.clock.runUntil(() => c.state.seq >= 60, 3600e3), 'played 60 actions');
  // reload the page mid-game: Resume restores exactly the autosaved state, then play goes on
  const before = JSON.parse(JSON.stringify(c.state));
  c = c.reload({ autoplay: true });
  await env.clock.runUntil(() => c.online, 20000);
  assert.strictEqual(c.screen, 'menu');
  assert.strictEqual(c.menu.canResume, true, 'menu offers Resume');
  assert.strictEqual(c.menu.resume.kind, 'local');
  c.handlers.onResume();
  assert.strictEqual(c.screen, 'game');
  assert.strictEqual(canon(c.state), canon(before), 'resumed state = state before the reload');
  same(c.ctx.controllable, ['p1', 'p2']);
  assert.ok(await env.clock.runUntil(() => c.state.seq >= before.seq + 40, 3600e3), 'game continues after resume');
  // the host of a local game can end it at any time: richest player wins
  c.autoplay = false;
  await env.clock.advance(2000);
  c.handlers.onAction('p3', { type: 'endGame', reason: 'manual' });
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 5000), 'endGame from the UI ends the game');
  assert.ok(c.state.winner);
  assert.ok((c.state.events || []).some((e) => e.type === 'gameOver'));
  noErrors(c);
}

async function timeLimit() {
  const env = makeEnv({ seed: 5 });
  const c = makeClient(env, { name: 'timed', autoplay: true, thinkMs: 20000 });
  await env.clock.runUntil(() => c.online, 20000);
  const t0 = env.clock.now();
  c.handlers.onStartLocal({ players: [HUMAN('Slow'), BOT()], rules: { timeLimitMin: 30 } });
  assert.strictEqual(c.state.options.timeLimitMin, 30);
  assert.strictEqual(c.state.options.endsAt, t0 + 30 * 60000, 'the app sets endsAt = start + 30 min');
  let endedAt = null, endEvents = null;
  c.onRender = (st) => { if (st.phase === 'gameOver' && endedAt === null) { endedAt = env.clock.now(); endEvents = st.events; } };
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 3 * 3600e3), 'time limit ended the game');
  assert.ok(endedAt >= c.state.options.endsAt, 'not before the deadline');
  assert.ok(endedAt - c.state.options.endsAt < 10 * 60000, 'soon after it (at the next end of turn)');
  const go = (endEvents || []).filter((e) => e.type === 'gameOver');
  assert.strictEqual(go.length, 1);
  assert.strictEqual(go[0].reason, 'time', 'endGame reason time');
  assert.ok(c.state.log.some((l) => /time/i.test(l.text)), 'log mentions the time limit');
  noErrors(c);
}

async function neverStall() {
  const env = makeEnv({ seed: 6 });
  // an AI that throws, returns junk or illegal moves: the fallback list must still finish the game
  let n = 0;
  const c = makeClient(env, { name: 'broken-ai', beforeApp: (sb) => {
    const real = sb.CHI.AI.decide;
    sb.CHI.AI.decide = function (st, pid) {
      n++;
      if (n % 5 === 0) throw new Error('boom');
      if (n % 5 === 1) return { type: 'teleport' };
      if (n % 5 === 2) return 'roll';
      if (n % 5 === 3) return { type: 'buy', idx: 99 };
      return real(st, pid);
    };
  } });
  await env.clock.runUntil(() => c.online, 20000);
  c.handlers.onStartLocal({ players: [BOT(), BOT(), BOT()], rules: { roundLimit: 15 } });
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 6 * 3600e3), 'game finished despite a broken AI');
  assert.ok(c.errors.length > 0 && c.errors.every((e) => /AI\.decide threw/.test(e)), 'AI errors are logged, nothing else');
  // no AI at all
  const c2 = makeClient(env, { name: 'no-ai', files: ['data.js', 'engine.js', 'net.js'] });
  await env.clock.runUntil(() => c2.online, 20000);
  c2.handlers.onStartLocal({ players: [BOT(), BOT()], rules: { roundLimit: 10 } });
  assert.ok(await env.clock.runUntil(() => c2.state.phase === 'gameOver', 6 * 3600e3), 'game finished without CHI.AI');
  noErrors(c2);
  // an engine that refuses everything but endGame: the bot loop retries, then ends the game instead of hanging
  const c3 = makeClient(env, { name: 'stuck', beforeApp: (sb) => {
    const E = sb.CHI.Engine, real = E.applyAction;
    E.applyAction = function (st, pid, a) { return (sb.__stuck && a && a.type !== 'endGame') ? { ok: false, error: 'nope' } : real(st, pid, a); };
  } });
  await env.clock.runUntil(() => c3.online, 20000);
  c3.handlers.onStartLocal({ players: [BOT(), BOT()], rules: {} });
  c3.sandbox.__stuck = true;
  assert.ok(await env.clock.runUntil(() => c3.state.phase === 'gameOver', 60000), 'stuck bot -> game ended, not hung');
  assert.ok(c3.toasts.some((t) => /got stuck/.test(t.text)));
  assert.ok(c3.warnings.length >= 3, 'retries were logged');
}

async function brokenStorage() {
  const env = makeEnv({ seed: 7 });
  const c = makeClient(env, { name: 'no-storage', autoplay: true, throwingStorage: true });
  await env.clock.runUntil(() => c.online, 20000);
  assert.strictEqual(c.menu.canResume, false);
  c.handlers.onStartLocal({ players: [HUMAN('Tess'), BOT()], rules: { roundLimit: 5 } });
  assert.ok(await env.clock.runUntil(() => c.state.phase === 'gameOver', 3600e3), 'plays without storage');
  noErrors(c);
}

(async () => {
  console.log('app local mode (vm documents, virtual clock)');
  await test('boot: init + menu, online unavailable without CHI.NetHttp (or when it says no / hangs)', bootAndOnline);
  await test('local game: 1 human + 3 bots to the round limit, autosave every action, never auto-plays', fullLocalGame);
  await test('bot pacing: ~700 ms with a human in the game, ~250 ms when only bots are left', botPacing);
  await test('hot-seat: 2 humans + bot, seat checks, reload + Resume restores the exact state, End game', hotSeatAndResume);
  await test('house rule: time limit ends the game after the next endTurn past endsAt (reason time)', timeLimit);
  await test('never stalls: broken / missing AI, an engine that refuses moves', neverStall);
  await test('storage that throws: game still plays', brokenStorage);
  console.log(passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
})();
