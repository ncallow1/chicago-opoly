'use strict';
/* Browser end-to-end tests of LOCAL mode through the real UI (index.html + css + all js), Playwright + Google Chrome.
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/app-browser.test.js        (exit code 0 = pass)
 *
 *  1. menu -> New local game -> 1 human + 3 computer seats, house rules picked in the setup screen -> Start; the human
 *     plays >= 40 of its own turns by clicking the real buttons (roll, buy/auction, bail, debts, auction pass, trade
 *     reject, end turn); autosave after every move; page reload -> Resume restores the exact state; End game via the
 *     header button + confirm dialog -> results -> Back to menu (no Resume offered any more).
 *  2. time-limit house rule with a fake clock: Time limit 30 min, 31 minutes pass, the next End turn ends the game.
 *  3. normal motion (animations on): a few turns, nothing breaks.
 * Every page must log zero console errors / page errors. Online is unavailable here (the static server has no /api),
 * which the menu must show. Screens are saved to tests/out/ (not shipped). */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { ROOT, HAS_NET_HTTP, sleep, assert, startServer, openPage, waitFor, shot, play } = require('./app-browser-lib');

// End the current game through the UI (header End game + confirm, unless already over), then results -> Back to menu.
async function finishGame(page) {
  await waitFor(page, () => { const d = window.CHI.UI._debug(); return !d.animating && !d.pumping && !d.queue; }, null, 15000, 'idle');
  if (!(await page.evaluate(() => window.CHI.App.state().phase === 'gameOver'))) {
    await page.locator('.side button:has-text("End game")').first().click({ timeout: 4000 });
    await page.locator('.modal .btn.danger').first().click({ timeout: 4000 });
    await waitFor(page, () => window.CHI.App.state() && window.CHI.App.state().phase === 'gameOver', null, 8000, 'game over');
  }
  const fin = await page.evaluate(() => window.CHI.App.state());
  assert(fin.winner, 'a winner');
  await waitFor(page, () => !!document.querySelector('.modal'), null, 8000, 'results dialog');
  await shot(page, 'local-results');
  await page.locator('.modal button:has-text("Back to menu")').first().click({ timeout: 4000 });
  await waitFor(page, () => !!document.querySelector('.menu-card'), null, 8000, 'menu after the game');
}

async function mainFlow(browser, base) {
  const { page, context, errors } = await openPage(browser, base, { reduced: true });
  await waitFor(page, () => !!document.querySelector('.menu-card'), null, 15000, 'menu');
  const title = await page.title();
  const dataTitle = await page.evaluate(() => window.CHI.DATA.TITLE);
  assert(title.indexOf(dataTitle) >= 0, 'document title comes from CHI.DATA.TITLE: ' + title);
  await waitFor(page, () => window.CHI.App.info().online !== 'checking', null, 20000, 'online check');
  assert((await page.evaluate(() => window.CHI.App.info().online)) === 'unavailable', 'online unavailable without the API');
  assert(await page.locator('.menu-card button:has-text("Host online game")').isDisabled(), 'Host online disabled');
  await shot(page, 'local-1-menu');

  await page.locator('.menu-card button:has-text("New local game")').click();
  await waitFor(page, () => !!document.querySelector('.setup-screen'), null, 5000, 'setup screen');
  await page.locator('[data-fk="add-seat"]').click();                       // default 1 human + 2 computers -> + 1 computer
  await page.locator('input[aria-label="Name for seat 1"]').fill('Tester');
  await page.locator('[data-fk="rule-fp"]').click();                       // Free Parking jackpot on
  await page.locator('[data-fk="Round limit-50"]').click();
  await shot(page, 'local-2-setup');
  await page.locator('.setup-foot button:has-text("Start game")').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'local' && !!document.querySelector('.game-screen'), null, 8000, 'game screen');
  const st0 = await page.evaluate(() => window.CHI.App.state());
  assert(st0.players.length === 4, '4 players');
  assert(st0.players[0].name === 'Tester' && !st0.players[0].isBot, 'human seat 1');
  assert(st0.players.slice(1).every((p) => p.isBot), 'three computer seats');
  assert(st0.options.freeParking === true && st0.options.roundLimit === 50, 'house rules from the setup screen: ' + JSON.stringify(st0.options));
  await page.evaluate(() => window.CHI.App.setTiming({ local: 120 }));         // quicker computer moves for the test
  await shot(page, 'local-3-start');

  // first stretch, then reload mid-game -> Resume restores the exact state
  let total = 0, clicks = 0, games = 1;
  const counts = {};
  const add = (r) => { total += r.ended; clicks += r.clicks; Object.keys(r.counts).forEach((k) => { counts[k] = (counts[k] || 0) + r.counts[k]; }); };
  const r1 = await play(page, 10, { keep: 350 }, 4 * 60000);
  add(r1);
  assert(r1.ended >= 10 && !r1.over, 'ten turns into the first game: ' + JSON.stringify(r1));
  const saved1 = await page.evaluate(() => ({ st: window.CHI.App.state(), saved: JSON.parse(localStorage.getItem('wct.local.v1') || 'null') }));
  assert(saved1.saved && saved1.saved.state.seq === saved1.st.seq, 'autosaved after the last move');
  await waitFor(page, () => { const d = window.CHI.UI._debug(); return !d.animating && !d.pumping && !d.queue; }, null, 10000, 'idle');
  await page.evaluate(() => window.CHI.App.setTiming({ local: 600000 }));    // freeze bots so the saved state stays put
  await sleep(300);
  const before = await page.evaluate(() => JSON.parse(localStorage.getItem('wct.local.v1')).state);
  await page.reload();
  await waitFor(page, () => !!document.querySelector('.menu-card .resume-btn'), null, 15000, 'Resume button');
  await shot(page, 'local-4-menu-resume');
  await page.locator('.menu-card .resume-btn').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'local' && !!document.querySelector('.game-screen'), null, 8000, 'resumed game');
  const after = await page.evaluate(() => window.CHI.App.state());
  assert(JSON.stringify(after) === JSON.stringify(before), 'resumed state equals the saved state (seq ' + after.seq + ' vs ' + before.seq + ')');
  await page.evaluate(() => window.CHI.App.setTiming({ local: 120 }));

  // keep playing; a finished game (or a bankrupt human) -> results / End game -> menu -> new local game
  const t0 = Date.now();
  while (total < 40) {
    assert(Date.now() - t0 < 12 * 60000, 'time budget for 40 human turns');
    const r = await play(page, 40 - total, { keep: 350 }, 8 * 60000);
    add(r);
    if (total >= 40) break;
    assert(r.over, 'a game ended before 40 human turns: ' + JSON.stringify(r));
    await finishGame(page);
    await page.locator('.menu-card button:has-text("New local game")').click();
    await waitFor(page, () => !!document.querySelector('.setup-screen'), null, 5000, 'setup screen');
    assert((await page.locator('.seat-card').count()) === 4, 'the setup screen remembers the last table');
    await page.locator('.setup-foot button:has-text("Start game")').click();
    await waitFor(page, () => window.CHI.App.info().mode === 'local' && window.CHI.App.state() && window.CHI.App.state().seq === 0, null, 8000, 'new game');
    await page.evaluate(() => window.CHI.App.setTiming({ local: 120 }));
    games++;
  }
  const st = await page.evaluate(() => window.CHI.App.state());
  console.log('       ' + total + ' human turns over ' + games + ' game(s), ' + clicks + ' clicks, final seq ' + st.seq + ', round ' + st.round + ', ' + JSON.stringify(counts));
  assert(total >= 40, 'human played 40 turns: ' + total);
  assert(clicks >= 80, 'at least 80 real button clicks: ' + clicks);
  await shot(page, 'local-5-after-40-turns');

  // End game from the header -> confirm -> results -> back to menu
  await finishGame(page);
  assert(!(await page.locator('.menu-card .resume-btn').count()), 'finished game is not offered for Resume');
  assert((await page.evaluate(() => localStorage.getItem('wct.local.v1'))) === null, 'save removed after game over');
  await context.close();
  return errors;
}

async function timeLimitFlow(browser, base) {
  const { page, context, errors } = await openPage(browser, base, { reduced: true, clock: true });
  await waitFor(page, () => !!document.querySelector('.menu-card'), null, 15000, 'menu');
  await page.locator('.menu-card button:has-text("New local game")').click();
  await waitFor(page, () => !!document.querySelector('.setup-screen'), null, 5000, 'setup screen');
  // 1 human + 1 computer: remove the second default computer seat
  await page.locator('button[aria-label="Remove seat 3"]').click();
  await page.locator('[data-fk="Time limit-30"]').click();
  await page.locator('.setup-foot button:has-text("Start game")').click();
  await waitFor(page, () => window.CHI.App.info().mode === 'local' && !!document.querySelector('.game-screen'), null, 8000, 'game screen');
  const st0 = await page.evaluate(() => window.CHI.App.state());
  assert(st0.players.length === 2 && st0.options.timeLimitMin === 30, 'time limit set: ' + JSON.stringify(st0.options));
  const now0 = await page.evaluate(() => Date.now());
  assert(Math.abs(st0.options.endsAt - (now0 + 30 * 60000)) < 5000, 'endsAt = start + 30 min');
  await page.evaluate(() => window.CHI.App.setTiming({ local: 120 }));
  const r1 = await play(page, 2, { keep: 350 }, 120000);
  assert(r1.ended >= 2, 'two turns before the deadline');
  assert((await page.evaluate(() => window.CHI.App.state().phase)) !== 'gameOver', 'not over before the deadline');
  await page.clock.fastForward('31:00');
  const r2 = await play(page, 3, { keep: 350 }, 120000);
  const fin = await page.evaluate(() => window.CHI.App.state());
  assert(fin.phase === 'gameOver', 'time limit ended the game (after ' + r2.ended + ' more turn ends)');
  assert((fin.events || []).some((e) => e.type === 'gameOver' && e.reason === 'time'), 'gameOver reason time: ' + JSON.stringify(fin.events));
  await shot(page, 'local-6-time-up');
  await context.close();
  return errors;
}

async function animatedFlow(browser, base) {
  const { page, context, errors } = await openPage(browser, base, { reduced: false, width: 1024, height: 700 });
  await waitFor(page, () => !!document.querySelector('.menu-card'), null, 15000, 'menu');
  await page.locator('.menu-card button:has-text("New local game")').click();
  await waitFor(page, () => !!document.querySelector('.setup-screen'), null, 5000, 'setup screen');
  await page.locator('.setup-foot button:has-text("Start game")').click();
  await waitFor(page, () => !!document.querySelector('.game-screen'), null, 8000, 'game screen');
  const r = await play(page, 4, { keep: 350 }, 180000);
  assert(r.ended >= 4, 'four animated turns');
  await shot(page, 'local-7-animated-1024');
  await context.close();
  return errors;
}

(async () => {
  for (const f of ['index.html', 'css/style.css', 'js/ui.js']) if (!fs.existsSync(path.join(ROOT, f))) { console.log('skipped: ' + f + ' is missing'); process.exit(2); }
  const srv = await startServer();
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--disable-gpu'] });
  let failed = 0;
  const run = async (name, fn) => {
    const t0 = Date.now();
    try {
      const errs = await fn(browser, srv.base);
      if (errs.length) throw new Error('console/page errors:\n         ' + errs.slice(0, 8).join('\n         '));
      console.log('  ok   ' + name + '  (' + Math.round((Date.now() - t0) / 1000) + ' s)');
    } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e)); }
  };
  console.log('app browser (local mode, real UI, Chrome)' + (HAS_NET_HTTP ? '' : ' [js/net-http.js not present yet: stubbed]'));
  await run('local: 1 human + 3 bots, 40 human turns by clicks, autosave, reload + Resume, End game, menu', mainFlow);
  await run('local: time limit (fake clock) ends the game at the next End turn', timeLimitFlow);
  await run('local: animations on at 1024 px, 4 turns', animatedFlow);
  await browser.close();
  srv.stop();
  console.log(failed ? failed + ' failed' : 'all passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
