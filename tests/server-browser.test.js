'use strict';
/* End-to-end online play in Google Chrome against server/dev.js (site + /api, in-memory store, fast pacing):
 * a host and two guests in separate browser contexts go through the real menu (host, open-games list, code entry),
 * the lobby (computer players, start) and play by clicking the real buttons; one guest goes idle and the server
 * auto-plays its seat; one guest reloads and resumes its seat; all pages agree; zero console errors.
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/server-browser.test.js        (exit 2 = skipped) */
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
for (const f of ['index.html', 'js/ui.js', 'js/app.js', 'js/net-http.js', 'server/dev.js']) {
  if (!fs.existsSync(path.join(ROOT, f))) { console.log('skipped: ' + f + ' is missing'); process.exit(2); }
}
const { chromium } = require('playwright');
const L = require('./app-browser-lib');
const { sleep, assert, waitFor, shot, humanStep } = L;

const IDLE_MS = 6000;
const DEV_FLAGS = ['--idle-ms', String(IDLE_MS), '--bot-ms', '120', '--fast-ms', '60', '--left-ms', '1500', '--no-rate-limit'];

async function onlineReady(p) {
  await waitFor(p.page, () => window.CHI && window.CHI.App && window.CHI.App.info().online === 'available', null, 20000, 'online available');
}
async function profileGo(page, name, buttonText) {
  await page.waitForSelector('.profile-screen input[aria-label="Your name"]', { timeout: 10000 });
  await page.fill('.profile-screen input[aria-label="Your name"]', name);
  await page.locator('.profile-screen button:has-text("' + buttonText + '")').click();
}
function info(page) { return page.evaluate(() => window.CHI.App.info()); }
function lobbySeats(page) { return page.evaluate(() => [].map.call(document.querySelectorAll('.lb-seats .lb-seat:not(.empty)'), (li) => li.textContent.trim())); }
function stateOf(page) {
  return page.evaluate(() => {
    const st = window.CHI.App.state();
    if (!st) return null;
    const c = JSON.parse(JSON.stringify(st));
    delete c.events;
    return c;
  });
}

async function run() {
  const server = await L.startServer({ dev: DEV_FLAGS });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const pages = [];
  const t0 = Date.now();
  try {
    const host = await L.openPage(browser, server.base, { liveApi: true });
    const ann = await L.openPage(browser, server.base, { liveApi: true });
    const bea = await L.openPage(browser, server.base, { liveApi: true });
    pages.push(['host', host], ['ann', ann], ['bea', bea]);
    for (const [, p] of pages) await onlineReady(p);
    console.log('  ok   three browsers see online play as available');

    // ---- host creates a room through the menu
    await host.page.locator('.menu-card button:has-text("Host online game")').click();
    await profileGo(host.page, 'Hana', 'Create room');
    await waitFor(host.page, () => window.CHI.App.info().screen === 'lobby' && !!window.CHI.App.info().code, null, 15000, 'host lobby');
    const code = (await info(host.page)).code;
    assert(/^[A-HJ-NP-Z2-9]{4}$/.test(code), 'room code ' + code);
    assert((await host.page.locator('.room-code').textContent()).includes(code), 'code shown in the lobby');
    console.log('  ok   host created room ' + code);

    // ---- Ann joins from the open-games list (CHI.NetHttp.watchOpenGames)
    await ann.page.waitForSelector('.open-games .og-code:has-text("' + code + '")', { timeout: 15000 });
    await ann.page.locator('.open-games li.og:has(.og-code:has-text("' + code + '")) button').click();
    await profileGo(ann.page, 'Ann', 'Join room');
    await waitFor(ann.page, () => window.CHI.App.info().screen === 'lobby', null, 15000, 'ann lobby');
    // ---- Bea types the code
    await bea.page.fill('.menu-card input[aria-label="Room code to join"]', code.toLowerCase());
    await bea.page.locator('.menu-card .join-row button:has-text("Join")').click();
    await profileGo(bea.page, 'Bea', 'Join room');
    await waitFor(bea.page, () => window.CHI.App.info().screen === 'lobby', null, 15000, 'bea lobby');
    console.log('  ok   guests joined (open-games list + typed code)');

    // ---- lobby: two computer players, then start
    const addBot = host.page.locator('.lb-ctl button:has-text("Add computer player")');
    await waitFor(host.page, () => document.querySelectorAll('.lb-seats .lb-seat:not(.empty)').length === 3, null, 10000, 'host sees 3 seats');
    await addBot.click();
    await waitFor(host.page, () => document.querySelectorAll('.lb-seats .lb-seat:not(.empty)').length === 4, null, 10000, '4 seats');
    await addBot.click();
    for (const [, p] of pages) await waitFor(p.page, () => document.querySelectorAll('.lb-seats .lb-seat:not(.empty)').length === 5, null, 10000, '5 seats everywhere');
    const seatsAnn = await lobbySeats(ann.page);
    assert(seatsAnn.some((s) => s.includes('Hana')) && seatsAnn.some((s) => s.includes('Bea')), 'guests see the table: ' + seatsAnn.join(' | '));
    await host.page.locator('.lb-ctl button:has-text("Start game")').click();
    for (const [, p] of pages) await waitFor(p.page, () => window.CHI.App.info().started === true, null, 15000, 'game started');
    const pids = [];
    for (const [, p] of pages) pids.push((await info(p.page)).controllable[0]);
    assert(pids.join(',') === 'p1,p2,p3', 'seats p1..p3, got ' + pids.join(','));
    console.log('  ok   lobby: 2 computer players added, game started on every page');

    // ---- play by clicking until >= 60 human actions; Bea goes idle for a while (server auto-play)
    const policy = { keep: 250 };
    const clicks = { host: 0, ann: 0, bea: 0 };
    let idleChecked = false, beaIdle = false, beaIdleSeq = -1, beaApAt = 0, beaNoticed = 0, reloaded = false;
    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
      const st = await stateOf(host.page);
      if (st.phase === 'gameOver') break;
      const total = clicks.host + clicks.ann + clicks.bea;
      if (total >= 60 && idleChecked && reloaded) break;
      for (const [name, p] of pages) {
        if (name === 'bea' && beaIdle) continue;           // Bea is "away from the keyboard"
        let r;
        try { r = await humanStep(p.page, policy); } catch (e) { r = { did: null }; }
        if (r.did && r.did !== 'escape') clicks[name]++;
      }
      // after ~20 clicks Bea stops playing (at a moment when the game is not waiting on her); at her next decision
      // the page shows autoPlayAt and the server plays for her once it passes
      if (!idleChecked && !beaIdle && total >= 20) {
        const hs = await stateOf(host.page);
        if (window_mustAct(hs) !== 'p3') { beaIdle = true; beaNoticed = 0; }
      }
      if (beaIdle && !idleChecked) {
        const bi = await info(bea.page), bs = await stateOf(bea.page);
        if (beaIdleSeq < 0 && bs && window_mustAct(bs) === 'p3') {
          assert(typeof bi.autoPlayAt === 'number' && bi.autoPlayAt > Date.now() - 2000, 'Bea sees autoPlayAt while the game waits on her: ' + JSON.stringify(bi));
          beaIdleSeq = bs.seq; beaApAt = bi.autoPlayAt; beaNoticed = Date.now();
        } else if (beaIdleSeq >= 0 && bs.seq > beaIdleSeq) {
          const at = Date.now();
          assert(at >= beaApAt - 300, 'auto-play not before autoPlayAt (' + (at - beaApAt) + ' ms)');
          assert(at - beaApAt < 4000, 'auto-play soon after autoPlayAt (' + (at - beaApAt) + ' ms)');
          idleChecked = true; beaIdle = false;
          console.log('  ok   idle seat auto-played by the server ' + (at - beaApAt) + ' ms after autoPlayAt (waited ' + (at - beaNoticed) + ' ms on the page)');
        } else if (beaNoticed && Date.now() - beaNoticed > 60000) throw new Error('no auto-play for the idle seat');
      }
      // after ~40 clicks Ann reloads her tab and resumes her seat from the menu
      if (!reloaded && total >= 40) {
        const before = await info(ann.page);
        await ann.page.reload();
        await onlineReady(ann);
        await ann.page.waitForSelector('.menu-card .resume-btn', { timeout: 10000 });
        await ann.page.locator('.menu-card .resume-btn').click();
        await waitFor(ann.page, () => window.CHI.App.info().started === true, null, 15000, 'ann back in the game');
        const after = await info(ann.page);
        assert(after.controllable[0] === before.controllable[0] && after.code === code, 'same seat after reload: ' + JSON.stringify([before, after]));
        reloaded = true;
        console.log('  ok   Ann reloaded and resumed seat ' + after.controllable[0]);
      }
      await sleep(40);
    }
    const total = clicks.host + clicks.ann + clicks.bea;
    assert(total >= 60, 'at least 60 clicked actions, got ' + total + ' ' + JSON.stringify(clicks));
    assert(idleChecked, 'idle auto-play observed');
    assert(reloaded, 'reload + resume done');
    console.log('  ok   ' + total + ' actions clicked (' + JSON.stringify(clicks) + ')');

    // ---- chat through the UI is optional; host ends the game for everyone
    await waitFor(host.page, () => { const d = window.CHI.UI._debug(); return !d.animating && !d.busy && !d.queue; }, null, 20000, 'host idle');
    const endBtn = host.page.locator('button:has-text("End game")').first();
    if (await endBtn.count()) {
      await endBtn.click();
      const confirm = host.page.locator('.modal .btn.danger, .modal button:has-text("End game")').last();
      if (await confirm.count()) await confirm.click();
    } else {
      await host.page.evaluate(() => window.CHI.App.handlers.onAction(window.CHI.App.info().controllable[0], { type: 'endGame' }));
    }
    for (const [, p] of pages) await waitFor(p.page, () => { const s = window.CHI.App.state(); return s && s.phase === 'gameOver'; }, null, 20000, 'game over everywhere');

    // ---- everyone agrees
    const finals = [];
    for (const [, p] of pages) finals.push(JSON.stringify(await stateOf(p.page)));
    assert(finals[1] === finals[0] && finals[2] === finals[0], 'all pages agree on the final state');
    const fin = JSON.parse(finals[0]);
    console.log('  ok   game over (winner ' + fin.winner + ', ' + fin.seq + ' engine actions, round ' + fin.round + '); all pages agree');

    for (const [name, p] of pages) await shot(p.page, 'server-e2e-' + name);
    const errs = [];
    for (const [name, p] of pages) p.errors.forEach((e) => errs.push(name + ': ' + e));
    if (errs.length) throw new Error('console/page errors:\n         ' + errs.slice(0, 10).join('\n         '));
    console.log('  ok   zero console errors on all three pages');
    console.log('server-browser: passed in ' + Math.round((Date.now() - t0) / 1000) + ' s');
  } catch (e) {
    for (const [name, p] of pages) { await shot(p.page, 'server-e2e-fail-' + name); if (p.errors.length) console.error('  ' + name + ' errors: ' + p.errors.slice(0, 5).join(' | ')); }
    try { console.error('  dev server log tail: ' + server.log().slice(-800)); } catch (x) { /* ignore */ }
    throw e;
  } finally {
    await browser.close();
    server.stop();
  }
}
// whoMustAct without the engine in Node: mirrors CHI.Engine.whoMustAct on a plain state
function window_mustAct(s) {
  if (!s || s.phase === 'gameOver') return null;
  if (s.trade) return s.trade.to;
  if (s.phase === 'auction' && s.auction) return s.auction.bidders[s.auction.cur] || null;
  if (s.phase === 'debt' && s.debt) return s.debt.pid;
  return s.players[s.turn] ? s.players[s.turn].id : null;
}

run().then(() => process.exit(0), (e) => { console.error('  FAIL ' + (e && e.stack || e)); process.exit(1); });
