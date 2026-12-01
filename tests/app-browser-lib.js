'use strict';
/* Shared helpers for the app browser tests (Playwright + Google Chrome). Test-only, never shipped.
 * startServer(): python static server, or opts.dev = the server teammate's server/dev.js (site + /api, memory store).
 * openPage(): fresh context; external fonts answered locally; without a dev server /api is answered as "online
 * unavailable" so the console stays clean. humanStep()/play(): a human that decides from the game state and acts
 * ONLY by clicking the real buttons. */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const HAS_NET_HTTP = fs.existsSync(path.join(ROOT, 'js', 'net-http.js'));
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function assert(c, msg) { if (!c) throw new Error('assertion failed: ' + msg); }

async function startServer(opts) {
  opts = opts || {};
  if (opts.dev) return startDevServer(opts.dev);
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 8000 + Math.floor(Math.random() * 1000);
    const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: 'ignore' });
    const base = 'http://127.0.0.1:' + port + '/';
    for (let i = 0; i < 50; i++) {
      const ok = await new Promise((res) => {
        const req = http.get(base + 'index.html', (r) => { r.resume(); res(r.statusCode === 200); });
        req.on('error', () => res(false));
        req.setTimeout(500, () => { req.destroy(); res(false); });
      });
      if (ok) return { base, stop: () => { try { proc.kill(); } catch (e) { /* ignore */ } } };
      await sleep(100);
    }
    try { proc.kill(); } catch (e) { /* ignore */ }
  }
  throw new Error('static server did not start');
}

// One page in a fresh context: external fonts and the (absent) online API are answered locally so the only console
// output is the game's own. Collects console errors and page errors.
async function openPage(browser, base, opts) {
  opts = opts || {};
  const context = await browser.newContext({ viewport: { width: opts.width || 1280, height: opts.height || 720 },
    reducedMotion: opts.reduced === false ? 'no-preference' : 'reduce' });
  await context.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  if (!opts.liveApi) await context.route(/\/api\//, (route) => {
    const u = route.request().url();
    if (/\/api\/health/.test(u)) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, store: false, version: 'test' }) });
    if (/\/api\/open/.test(u)) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, games: [] }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'Online play is not available in this test.' }) });
  });
  if (!HAS_NET_HTTP && !opts.liveApi) await context.route(/\/js\/net-http\.js/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* not built yet */' }));
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.stack || e)));
  if (opts.clock) await page.clock.install({ time: new Date('2026-11-29T18:00:00Z') });
  await page.goto(base + 'index.html');
  return { page, context, errors };
}

async function waitFor(page, fn, arg, ms, what) {
  try { await page.waitForFunction(fn, arg, { timeout: ms || 15000, polling: 50 }); }
  catch (e) { throw new Error('timed out waiting for ' + (what || fn.toString().slice(0, 80))); }
}
async function shot(page, name) {
  try { fs.mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: path.join(OUT, name + '.png') }); } catch (e) { /* best effort */ }
}
async function clickFk(page, fk, prefix) {
  const sel = prefix ? '[data-fk^="' + fk + '"]' : '[data-fk="' + fk + '"]';
  const loc = page.locator(sel + ':not([disabled])').first();
  await loc.click({ timeout: 4000 });
}

// Reads what the game waits on (through the read-only debug hooks); the decision is then made with a real click.
function snapshot() {
  const st = window.CHI.App.state(), dbg = window.CHI.UI._debug ? window.CHI.UI._debug() : {};
  if (!st) return { none: true, dbg };
  const E = window.CHI.Engine, pid = E.whoMustAct(st), info = window.CHI.App.info();
  // local: the (single) human seat; online: this page's own seat; a spectator has none
  const myId = info.mode === 'local' ? (st.players.find((p) => !p.isBot) || st.players[0]).id : (info.controllable[0] || null);
  const me = st.players.find((p) => p.id === myId) || { id: null, cash: 0, inJail: false, bankrupt: false };
  return {
    seq: st.seq, phase: st.phase, mustAct: pid, mine: pid === me.id, cash: me.cash, inJail: me.inJail, bankrupt: me.bankrupt,
    price: st.pending ? window.CHI.DATA.SPACES[st.pending.idx].price : 0, legal: pid === me.id ? E.legal(st, me.id) : [],
    me: me.id, tradeTo: st.trade ? st.trade.to : null, canRollAgain: st.canRollAgain, round: st.round, dbg,
    modals: [].map.call(document.querySelectorAll('.modal'), (m) => m.className),
    reveal: !!document.querySelector('.reveal')
  };
}
// One human decision by clicking. Returns { did: label|null, turnEnded, over }.
async function humanStep(page, policy) {
  const s = await page.evaluate(snapshot);
  if (s.none) return { did: null };
  if (s.phase === 'gameOver') return { did: null, over: true };
  if (s.bankrupt) return { did: null, over: true, bankrupt: true };
  if (s.dbg.animating || s.dbg.pumping || s.dbg.queue || s.dbg.busy) return { did: null };
  if (s.modals.length) {                                  // nothing should be open mid-game; close stray dialogs
    await page.keyboard.press('Escape');
    return { did: 'escape' };
  }
  if (!s.mine) return { did: null };
  const L = s.legal, has = (t) => L.indexOf(t) >= 0;
  if (!s.me) return { did: null };
  if (s.tradeTo === s.me) { await clickFk(page, 'tr-no'); return { did: 'reject trade' }; }
  if (s.phase === 'auction') { await clickFk(page, 'au-pass'); return { did: 'auction pass' }; }
  if (s.phase === 'debt') {
    if (has('payDebt')) { await clickFk(page, 'd-count'); await clickFk(page, 'd-pay'); return { did: 'hand over' }; }
    const raise = page.locator('[data-fk^="ds-"]:not([disabled]), [data-fk^="dm-"]:not([disabled])').first();
    if (await raise.count()) { await raise.click({ timeout: 4000 }); return { did: 'raise cash' }; }
    await clickFk(page, 'd-bk');
    await page.locator('.modal .btn.danger').first().click({ timeout: 4000 });
    return { did: 'bankrupt' };
  }
  if (s.phase === 'buy') {
    if (has('buy') && s.cash - s.price >= policy.keep) { await clickFk(page, 'act-Buy', true); return { did: 'buy' }; }
    await clickFk(page, 'act-Auction'); return { did: 'auction' };
  }
  if (s.phase === 'preRoll' && s.inJail && has('payJail') && s.cash > 700) { await clickFk(page, 'act-Pay', true); return { did: 'bail' }; }
  if (has('roll')) { await clickFk(page, 'act-Roll', true); return { did: 'roll' }; }
  if (has('endTurn')) { await clickFk(page, 'act-End turn'); return { did: 'end turn', turnEnded: true }; }
  return { did: null };
}
// Plays until `turns` human turns ended (or the game is over / time runs out). Returns counters.
async function play(page, turns, policy, budgetMs) {
  const t0 = Date.now(), counts = {};
  let ended = 0, clicks = 0, over = false, lastSeq = -1, sameSeqSince = Date.now();
  while (ended < turns && Date.now() - t0 < budgetMs) {
    let r;
    try { r = await humanStep(page, policy); }
    catch (e) { r = { did: null, err: e.message }; counts.clickErrors = (counts.clickErrors || 0) + 1; if (counts.clickErrors > 25) throw e; }
    if (r.over) { over = true; counts.bankruptOut = r.bankrupt ? 1 : 0; break; }
    if (r.did) {
      clicks++; counts[r.did] = (counts[r.did] || 0) + 1;
      if (r.turnEnded) ended++;
      await sleep(30);
    } else await sleep(60);
    const seq = await page.evaluate(() => { const st = window.CHI.App.state(); return st ? st.seq : -1; });
    if (seq !== lastSeq) { lastSeq = seq; sameSeqSince = Date.now(); }
    else if (Date.now() - sameSeqSince > 20000) throw new Error('game stalled at seq ' + seq + ': ' + JSON.stringify(await page.evaluate(snapshot)));
  }
  return { ended, clicks, over, counts, ms: Date.now() - t0 };
}


async function startDevServer(flags) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 8000 + Math.floor(Math.random() * 1000);
    const args = [path.join(ROOT, 'server', 'dev.js'), '--port', String(port), '--host', '127.0.0.1'].concat(flags || []);
    const proc = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
    const base = 'http://127.0.0.1:' + port + '/';
    for (let i = 0; i < 50; i++) {
      const ok = await new Promise((res) => {
        const req = http.get(base + 'api/health', (r) => { r.resume(); res(r.statusCode === 200); });
        req.on('error', () => res(false));
        req.setTimeout(500, () => { req.destroy(); res(false); });
      });
      if (ok) return { base, dev: true, log: () => log, stop: () => { try { proc.kill(); } catch (e) { /* ignore */ } } };
      await sleep(100);
    }
    try { proc.kill(); } catch (e) { /* ignore */ }
  }
  throw new Error('dev server did not start');
}

module.exports = { ROOT, OUT, HAS_NET_HTTP, sleep, assert, startServer, openPage, waitFor, shot, clickFk, snapshot, humanStep, play };
