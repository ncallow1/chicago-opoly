'use strict';
/* Browser integration test of ONLINE ('server') mode through the real UI: js/app.js's server adapter driving the
 * server teammate's js/net-http.js against server/dev.js (static site + /api with an in-memory store).
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/app-online.test.js          (exit 0 = pass, 2 = skipped)
 *
 * Host + 2 guests in 3 pages: host creates a room; guest 1 joins from the open-games list, guest 2 by typing the
 * code; host adds a computer player, picks a round limit, starts. Every page plays its own seat by clicking real
 * buttons (>= 60 human actions), a guest reloads and resumes its seat, the host ends the game; all pages agree on
 * the final state, zero console errors. */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { ROOT, sleep, assert, startServer, openPage, waitFor, shot, humanStep } = require('./app-browser-lib');

const info = (page) => page.evaluate(() => window.CHI.App.info());
const stateOf = (page) => page.evaluate(() => window.CHI.App.state());
function sansEvents(st) { const o = JSON.parse(JSON.stringify(st)); delete o.events; return o; }

async function hostRoom(page, name) {
  await waitFor(page, () => window.CHI.App.info().online === 'available', null, 20000, 'online available');
  await page.locator('.menu-card button:has-text("Host online game")').click();
  await page.locator('input[aria-label="Your name"]').fill(name);
  await page.locator('.profile-go button:has-text("Create room")').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'server' && window.CHI.App.info().screen === 'lobby', null, 15000, 'host lobby');
  return (await info(page)).code;
}
async function joinFromList(page, code, name) {
  await waitFor(page, () => window.CHI.App.info().online === 'available', null, 20000, 'online available');
  await waitFor(page, (c) => [].some.call(document.querySelectorAll('.og'), (li) => li.textContent.indexOf(c) >= 0), code, 20000, 'game in the open list');
  await page.locator('.og', { hasText: code }).locator('button').click();
  await page.locator('input[aria-label="Your name"]').fill(name);
  await page.locator('.profile-go button:has-text("Join room")').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'server' && window.CHI.App.info().screen === 'lobby', null, 15000, 'guest lobby');
}
async function joinByCode(page, code, name) {
  await waitFor(page, () => window.CHI.App.info().online === 'available', null, 20000, 'online available');
  await page.locator('input[aria-label="Room code to join"]').fill(code.toLowerCase());
  await page.locator('.join-row button:has-text("Join")').click();
  await page.locator('input[aria-label="Your name"]').fill(name);
  await page.locator('.profile-go button:has-text("Join room")').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'server' && window.CHI.App.info().screen === 'lobby', null, 15000, 'guest lobby');
}

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'js', 'net-http.js')) || !fs.existsSync(path.join(ROOT, 'server', 'dev.js'))) {
    console.log('skipped: js/net-http.js or server/dev.js is missing'); process.exit(2);
  }
  const srv = await startServer({ dev: ['--bot-ms', '150', '--fast-ms', '100', '--idle-ms', '20000', '--left-ms', '1500'] });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--disable-gpu'] });
  const P = [];
  try {
    for (let i = 0; i < 3; i++) P.push(await openPage(browser, srv.base, { reduced: true, liveApi: true }));
    const [A, B, C] = P.map((x) => x.page);
    const code = await hostRoom(A, 'Hana');
    assert(/^[A-HJ-NP-Z2-9]{4,5}$/.test(code), 'room code ' + code);
    await joinFromList(B, code, 'Gus');
    await joinByCode(C, code, 'Ines');
    await waitFor(A, () => { const l = window.CHI.App.info().lobby; return l && l.seats.length === 3 && l.isHost; }, null, 15000, 'three seats');
    await A.locator('.lb-ctl button:has-text("Add computer player")').click();
    await A.locator('[data-fk="Round limit-20"]').click();
    for (const pg of [B, C]) {
      await waitFor(pg, () => { const l = window.CHI.App.info().lobby; return l && l.seats.length === 4 && l.rules.roundLimit === 20 && !l.isHost; }, null, 15000, 'guest sees seats + rules');
    }
    const lb = (await info(B)).lobby;
    assert(lb.seats.filter((s) => s.you).length === 1 && lb.seats.filter((s) => s.bot).length === 1, 'guest lobby: own seat + a bot');
    assert(await B.locator('.lb-ctl button:has-text("Start game")').count() === 0, 'guests have no Start button');
    await shot(A, 'online-1-lobby-host'); await shot(B, 'online-1-lobby-guest');
    await A.locator('.lb-ctl button:has-text("Start game")').click();
    for (const pg of [A, B, C]) await waitFor(pg, () => window.CHI.App.info().mode === 'server' && !!document.querySelector('.game-screen'), null, 15000, 'game screen');
    const mine = [];
    for (const pg of [A, B, C]) mine.push((await info(pg)).controllable[0]);
    assert(JSON.stringify(mine) === JSON.stringify(['p1', 'p2', 'p3']), 'each page controls its own seat: ' + JSON.stringify(mine));
    await waitFor(A, () => [].some.call(document.querySelectorAll('.side button'), (b) => /End game/.test(b.textContent) && !b.hidden && b.offsetParent !== null), null, 8000, 'host has End game');
    assert(!(await B.evaluate(() => [].some.call(document.querySelectorAll('.side button'), (b) => /End game/.test(b.textContent) && !b.hidden && b.offsetParent !== null))), 'guests have no End game');

    // play: every page clicks for its own seat
    let actions = 0, reloaded = false, sawAuto = false, guard = Date.now();
    const counts = {};
    while (actions < 60) {
      assert(Date.now() - guard < 8 * 60000, 'time budget (actions so far ' + actions + ')');
      let any = false;
      for (let i = 0; i < 3; i++) {
        const pg = P[i].page;
        let r;
        try { r = await humanStep(pg, { keep: 350 }); } catch (e) { r = { did: null }; counts.clickErrors = (counts.clickErrors || 0) + 1; if (counts.clickErrors > 25) throw e; }
        if (r.over) break;
        if (r.did) { any = true; actions++; counts[r.did] = (counts[r.did] || 0) + 1; }
      }
      if (!sawAuto) {
        const a = await info(A);
        if (typeof a.autoPlayAt === 'number' && a.autoPlayAt > Date.now()) sawAuto = true;
      }
      if (!reloaded && actions >= 25) {
        // a guest reloads mid-game and resumes its seat
        reloaded = true;
        await C.reload();
        await waitFor(C, () => !!document.querySelector('.menu-card .resume-btn'), null, 20000, 'Resume after reload');
        await C.locator('.menu-card .resume-btn').click();
        await waitFor(C, () => window.CHI.App.info().mode === 'server' && !!document.querySelector('.game-screen'), null, 15000, 'resumed online game');
        assert((await info(C)).controllable[0] === 'p3', 'same seat after reload');
      }
      const st = await stateOf(A);
      if (st && st.phase === 'gameOver') break;
      if (!any) await sleep(80);
    }
    console.log('       ' + actions + ' human actions by clicks across 3 pages ' + JSON.stringify(counts) + (sawAuto ? ', auto-play deadline shown' : ''));
    assert(actions >= 60 || (await stateOf(A)).phase === 'gameOver', 'at least 60 human actions: ' + actions);
    assert(sawAuto, 'ctx.autoPlayAt reached the app while a human was being waited on');
    await shot(A, 'online-2-game-host'); await shot(B, 'online-2-game-guest');

    // the host ends the game; every page sees the same final state
    if ((await stateOf(A)).phase !== 'gameOver') {
      await waitFor(A, () => { const d = window.CHI.UI._debug(); return !d.animating && !d.pumping && !d.queue && !d.busy; }, null, 15000, 'host idle');
      await A.locator('.side button:has-text("End game")').first().click({ timeout: 4000 });
      await A.locator('.modal .btn.danger').first().click({ timeout: 4000 });
    }
    for (const pg of [A, B, C]) await waitFor(pg, () => window.CHI.App.state() && window.CHI.App.state().phase === 'gameOver', null, 20000, 'game over on every page');
    const finals = [];
    for (const pg of [A, B, C]) finals.push(sansEvents(await stateOf(pg)));
    assert(JSON.stringify(finals[0]) === JSON.stringify(finals[1]) && JSON.stringify(finals[0]) === JSON.stringify(finals[2]), 'all pages agree on the final state');
    await shot(B, 'online-3-over-guest');
    for (const x of P) if (x.errors.length) throw new Error('console/page errors on a page:\n         ' + x.errors.slice(0, 8).join('\n         '));
    console.log('  ok   online: host + 2 guests via list and code, 60+ clicks, guest reload + Resume, End game, pages agree');
    return 0;
  } catch (e) {
    console.log('  FAIL online: ' + (e && e.stack || e));
    P.forEach((x, i) => { if (x.errors.length) console.log('       page ' + i + ' errors: ' + x.errors.slice(0, 5).join(' | ')); });
    if (srv.log) console.log('       dev server log tail: ' + String(srv.log()).slice(-800));
    return 1;
  } finally {
    await browser.close();
    srv.stop();
  }
}

main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
