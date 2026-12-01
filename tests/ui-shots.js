'use strict';
/* UI browser test: screenshots of every screen/panel + a long click-driven game + text-size/overflow checks.
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/ui-shots.js            (all)
 *   ONLY=shots|drive|app  ... to run one part.   SHOTS_DIR overrides the output folder (default tests/shots).
 * Uses tests/ui-harness.html (data + engine + ai + ui + a tiny local driver) and index.html (real app). */
const fs = require('fs');
const path = require('path');
const L = require('./ui-lib');

const OUT = process.env.SHOTS_DIR || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const ONLY = process.env.ONLY || '';
const results = { shots: [], problems: [], drive: null };
function note(p) { results.problems.push(p); console.log('PROBLEM:', p); }

// ------------------------------------------------------------------ crafted states (run in the page)
function craft(kind) {
  /* global HARNESS, CHI */
  const E = CHI.Engine;
  HARNESS.botsOn = false;
  // one game identity per page (same players + endsAt) so successive crafted states arrive as live updates
  window.__endsAt = window.__endsAt || (Date.now() + 41 * 60000 + 20000);
  const base = E.createGame({ players: HARNESS.defaultPlayers(kind === 'six' ? 6 : 3), seed: 777, rules: { freeParking: true, roundLimit: 30, timeLimitMin: 60, endsAt: window.__endsAt } });
  const s = JSON.parse(JSON.stringify(base));
  const own = (pid, list) => list.forEach(([i, h, m]) => { s.props[i].owner = pid; s.props[i].houses = h || 0; s.props[i].mortgaged = !!m; });
  own('p1', [[1, 2], [3, 2], [6, 1], [8, 1], [9, 1], [5], [12], [21, 0, 1]]);
  own('p2', [[11, 3], [13, 3], [14, 3], [16], [18], [15], [25], [37, 0, 1]]);
  own('p3', [[31], [32], [34], [26], [27], [24], [28], [35]]);
  s.bank.houses = 32 - (4 + 3 + 9);
  s.players[0].cash = 860; s.players[1].cash = 420; s.players[2].cash = 1130;
  s.players[0].pos = 9; s.players[1].pos = 14; s.players[2].pos = 27;
  s.players[0].jailCards = ['chance'];
  s.round = 7; s.pot = 275; s.seq = 140;
  s.dice = [3, 4];
  s.log = [
    { seq: 130, text: 'Maya rolled 4 + 2.' }, { seq: 131, text: 'Maya paid $14 rent to Noah for Wicker Park.' },
    { seq: 132, text: "It's Joe's turn." }, { seq: 133, text: 'Joe rolled 5 + 5 — doubles!' },
    { seq: 134, text: 'Joe bought Lincoln Park for $260.' }, { seq: 135, text: 'Joe rolled 1 + 3.' },
    { seq: 136, text: 'Joe paid the $100 Parking Ticket — it goes into the Free Parking jackpot.' },
    { seq: 137, text: 'Round 7 begins — it\'s Noah\'s turn.' }, { seq: 138, text: 'Noah rolled 3 + 4.' },
    { seq: 139, text: 'Noah built a house on Wicker Park for $50.' }
  ];
  s.events = [];
  s.phase = 'postRoll'; s.turn = 0; s.canRollAgain = false; s.doublesCount = 0;
  if (kind === 'preroll') { s.phase = 'preRoll'; }
  if (kind === 'buy') { s.phase = 'buy'; s.pending = { idx: 39 }; s.players[0].pos = 39; }
  if (kind === 'auction') { s.phase = 'auction'; s.auction = { idx: 39, high: 180, highBidder: 'p3', bidders: ['p1', 'p2', 'p3'], cur: 0 }; s.players[0].pos = 39; }
  if (kind === 'debt') {
    s.phase = 'debt'; s.players[0].cash = 40; s.players[0].pos = 14;
    s.debt = { pid: 'p1', amount: 500, creditor: 'p2', creditors: null, reason: 'Rent for Hyde Park', resume: { kind: 'post' } };
  }
  if (kind === 'trade') { s.turn = 1; s.phase = 'postRoll'; s.trade = { id: 't9', from: 'p2', to: 'p1', give: { cash: 150, props: [16], jailCards: 0 }, get: { cash: 0, props: [5], jailCards: 0 } }; }
  if (kind === 'tradeMine') { s.trade = { id: 't10', from: 'p1', to: 'p3', give: { cash: 0, props: [12], jailCards: 1 }, get: { cash: 100, props: [28], jailCards: 0 } }; }
  if (kind === 'jail') { s.phase = 'preRoll'; s.players[0].pos = 10; s.players[0].inJail = true; s.players[0].jailTurns = 1; }
  if (kind === 'theirTurn') { s.turn = 1; s.phase = 'preRoll'; }
  if (kind === 'gameover') {
    s.phase = 'gameOver'; s.winner = 'p3'; s.turn = 2; s.seq = 141;
    s.events = [{ type: 'gameOver', winner: 'p3', reason: 'rounds' }];
    s.log.push({ seq: 141, text: 'Round limit reached.' }, { seq: 141, text: 'Joe wins with a net worth of $3,420!' });
  }
  if (kind === 'bankrupt') {
    s.players[1].bankrupt = true; s.players[1].cash = 0;
    Object.keys(s.props).forEach((k) => { if (s.props[k].owner === 'p2') { s.props[k].owner = null; s.props[k].houses = 0; s.props[k].mortgaged = false; } });
  }
  if (kind === 'six') {
    own('p4', [[19], [23]]); own('p5', [[29]]); s.players[3].cash = 990; s.players[4].cash = 1210; s.players[5].cash = 1500;
    s.players[3].pos = 0; s.players[4].pos = 0; s.players[5].pos = 0; s.players[1].pos = 0; s.players[2].pos = 0; s.players[0].pos = 0;
    s.players[4].inJail = false;
  }
  return s;
}

async function settle(page, ms) {
  await page.waitForTimeout(ms || 120);
  for (let i = 0; i < 100; i++) {
    const d = await page.evaluate(() => CHI.UI._debug());
    if (!d.animating && !d.pumping && !d.queue) break;
    await page.waitForTimeout(60);
  }
}
async function shot(page, name) {
  const f = path.join(OUT, name + '.png');
  await page.screenshot({ path: f });
  results.shots.push(f);
  return f;
}
async function show(page, kind, extra) {
  await page.evaluate(([k, x]) => {
    HARNESS.extra = x || {};
    // eslint-disable-next-line no-new-func
    const st = (new Function('kind', 'return (' + window.__craft + ')(kind)'))(k);
    HARNESS.setState(st);
  }, [kind, extra || null]);
  await settle(page, 250);
}
async function closeModals(page) {
  for (let i = 0; i < 4; i++) {
    const n = await page.evaluate(() => CHI.UI._debug().modals.length);
    if (!n) return;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(80);
  }
}

// text-size + overflow audit of whatever is on screen
async function audit(page, label) {
  const r = await page.evaluate(() => {
    const out = { small: [], overflow: [] };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (!n.nodeValue.trim()) continue;
      const el = n.parentElement;
      if (!el || el.closest('[hidden]') || el.closest('svg')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      if (el.closest('.sr') || el.closest('.tip:not(.on)') || el.closest('.reveal .rv-back')) continue;
      const fs = parseFloat(cs.fontSize);
      const onBoard = !!el.closest('.board');
      const min = onBoard ? 11 : 13;
      if (fs < min - 0.05) out.small.push((onBoard ? 'board ' : '') + fs.toFixed(1) + 'px "' + n.nodeValue.trim().slice(0, 30) + '" .' + String(el.className).split(' ').join('.'));
    }
    // a space name must fit its width and must not run into the glyph / price below it (rotation is by 90° steps,
    // so screen-space boxes are exact)
    const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    document.querySelectorAll('.sp-in').forEach((sp) => {
      const nm = sp.querySelector('.nm'); if (!nm) return;
      const r = nm.getBoundingClientRect();
      sp.querySelectorAll('.pr, .gl svg').forEach((o) => { if (hit(r, o.getBoundingClientRect())) out.overflow.push('name collides: "' + nm.textContent + '" with .' + (o.className.baseVal !== undefined ? 'gl' : o.className)); });
    });
    // a name that only fits by breaking inside a word (no hyphen) is a defect: re-measure with wrapping disabled
    document.querySelectorAll('.sp .nm').forEach((el) => {
      const prev = el.style.overflowWrap;
      el.style.overflowWrap = 'normal';
      if (el.scrollWidth > el.clientWidth + 0.5) out.overflow.push('mid-word break: "' + el.textContent.replace(/\u00ad/g, '') + '" ' + el.scrollWidth + '>' + el.clientWidth);
      el.style.overflowWrap = prev;
    });
    document.querySelectorAll('.sp .nm, .sp .pr, .banner-title, .pr-nm, .btn .lbl, .deed-n, .room-code').forEach((el) => {
      if (el.scrollWidth > el.clientWidth + 1) {
        if (el.matches('.banner-title, .pr-nm, .btn .lbl') && getComputedStyle(el).textOverflow === 'ellipsis') return;
        out.overflow.push(String(el.className) + ' "' + el.textContent.slice(0, 24) + '" ' + el.scrollWidth + '>' + el.clientWidth + ' / ' + el.scrollHeight + '>' + el.clientHeight);
      }
    });
    return out;
  });
  r.small.slice(0, 8).forEach((s) => note(label + ': text below minimum: ' + s));
  r.overflow.slice(0, 8).forEach((s) => note(label + ': overflow: ' + s));
  return r;
}

// ------------------------------------------------------------------ screenshots of every screen
async function runShots(browser, srv) {
  const variants = [
    { tag: '1366', width: 1366, height: 768 },
    { tag: '1920', width: 1920, height: 1080 },
    { tag: '2560', width: 2560, height: 1440, light: true },
    { tag: '1024', width: 1024, height: 700, light: true },
    { tag: '1280', width: 1280, height: 720, light: true },
    { tag: 'dark', width: 1366, height: 768, theme: 'dark' }
  ];
  const want = process.env.VARIANTS ? process.env.VARIANTS.split(',') : null;
  for (const v of variants) {
    if (want && want.indexOf(v.tag) < 0) continue;
    const page = await L.newPage(browser, { width: v.width, height: v.height, theme: v.theme });
    await page.addInitScript((src) => { window.__craft = src; }, craft.toString());
    await page.goto(srv.base + 'tests/ui-harness.html');
    await page.waitForTimeout(500);
    const T = v.tag;
    await shot(page, T + '-01-menu'); await audit(page, T + ' menu');
    if (!v.light) {
      await page.evaluate(() => CHI.UI.setOnlineStatus('checking')); await page.waitForTimeout(250); await shot(page, T + '-02-menu-checking');
      await page.evaluate(() => CHI.UI.setOnlineStatus('unavailable')); await page.waitForTimeout(250); await shot(page, T + '-03-menu-unavailable');
      await page.evaluate(() => CHI.UI.setOnlineStatus('available'));
      await page.click('text=How to play'); await page.waitForTimeout(250); await shot(page, T + '-04-howto'); await audit(page, T + ' howto');
      await closeModals(page);
    }
    // local setup
    await page.click('text=New local game'); await page.waitForTimeout(250);
    await page.click('.rules-card .switch'); await page.click('.rules-card [data-fk="Round limit-30"]');
    await shot(page, T + '-05-setup'); await audit(page, T + ' setup');
    if (!v.light) {
      // online profile + lobby (fake data)
      await page.evaluate(() => HARNESS.menu()); await page.waitForTimeout(150);
      await page.click('text=Host online game'); await page.waitForTimeout(200);
      await page.fill('.profile-card input.input', 'Noah');
      await shot(page, T + '-06-profile'); await audit(page, T + ' profile');
      const lobbySeats = [
        { seat: 0, name: 'Noah', color: '#e4002b', token: 'hotdog', bot: false, you: true, connected: true },
        { seat: 1, name: 'Maya', color: '#1d6fd1', token: 'sail', bot: false, you: false, connected: true },
        { seat: 2, name: 'Halsted', color: '#1f9d55', token: 'train', bot: true, you: false, connected: true },
        { seat: 3, name: 'Rosa', color: '#f08a24', token: 'pizza', bot: false, you: false, connected: false }
      ];
      await page.evaluate((seats) => {
        CHI.UI.showLobby({ code: 'KQ7X', isHost: true, seats, canStart: true, note: 'Ready to start. 2 seats still open.', rules: { freeParking: true, roundLimit: 30, timeLimitMin: 0 },
          chat: [{ name: 'Maya', color: '#1d6fd1', text: 'Ready when you are!' }, { name: 'Rosa', color: '#f08a24', text: 'brb, grabbing a hot dog' }] });
      }, lobbySeats);
      await page.waitForTimeout(200); await shot(page, T + '-07-lobby-host'); await audit(page, T + ' lobby');
      await page.evaluate((seats) => {
        const g = seats.map((s) => Object.assign({}, s, { you: s.seat === 1 }));
        CHI.UI.showLobby({ code: 'KQ7X', isHost: false, seats: g, canStart: false, note: "You're in! Waiting for the host to start the game…", rules: { freeParking: true, roundLimit: 30, timeLimitMin: 60 } });
      }, lobbySeats);
      await page.waitForTimeout(200); await shot(page, T + '-08-lobby-guest');
    }
    // game screens
    await show(page, 'preroll');
    await shot(page, T + '-10-game'); await audit(page, T + ' game');
    if (!v.light) {
      await show(page, 'buy'); await shot(page, T + '-11-buy'); await audit(page, T + ' buy');
      await show(page, 'auction'); await shot(page, T + '-12-auction'); await audit(page, T + ' auction');
      await show(page, 'debt'); await shot(page, T + '-13-debt'); await audit(page, T + ' debt');
      await page.click('.debt-panel >> text=Declare bankruptcy'); await page.waitForTimeout(250); await shot(page, T + '-14-bankrupt-confirm');
      await closeModals(page);
      await show(page, 'trade'); await shot(page, T + '-15-trade-review'); await audit(page, T + ' trade review');
      await show(page, 'tradeMine'); await shot(page, T + '-16-trade-mine');
      await show(page, 'preroll');
      await page.keyboard.press('t'); await page.waitForTimeout(250);
      await page.click('.tradeb .tcol >> nth=1 >> .tprop:not(.off) >> nth=0');
      await page.fill('.tradeb [data-fk="cash-give"]', '120'); await page.keyboard.press('Tab'); await page.waitForTimeout(150);
      await shot(page, T + '-17-trade-builder'); await audit(page, T + ' trade builder');
      await closeModals(page);
      await page.keyboard.press('m'); await page.waitForTimeout(250); await shot(page, T + '-18-manage'); await audit(page, T + ' manage');
      await closeModals(page);
      await page.click('.sp[data-idx="9"]'); await page.waitForTimeout(250); await shot(page, T + '-19-deed'); await audit(page, T + ' deed');
      await closeModals(page);
      await page.click('.sp[data-idx="37"]'); await page.waitForTimeout(250); await shot(page, T + '-20-deed-mortgaged');
      await closeModals(page);
      await page.click('.prow >> nth=1'); await page.waitForTimeout(250); await shot(page, T + '-21-portfolio'); await audit(page, T + ' portfolio');
      await closeModals(page);
      await page.hover('.sp[data-idx="14"]'); await page.waitForTimeout(250); await shot(page, T + '-22-tooltip');
      await page.mouse.move(5, 5);
      await page.click('.head-btns >> text=End game'); await page.waitForTimeout(250); await shot(page, T + '-23-end-confirm');
      await closeModals(page);
      await show(page, 'jail'); await shot(page, T + '-24-jail');
      await show(page, 'theirTurn', { autoPlayAt: Date.now() + 14000 }); await shot(page, T + '-25-waiting-autoplay-others');
      await show(page, 'preroll', { autoPlayAt: Date.now() + 12000 }); await shot(page, T + '-26-autoplay-mine');
      // online guest view: code chip, connection, chat bubbles, reconnecting banner
      await show(page, 'theirTurn', { mode: 'guest', controllable: ['p1'], code: 'KQ7X', connection: 'reconnecting', canEndGame: false, connected: { p1: true, p2: true, p3: false },
        chat: [] });
      await page.evaluate(() => { HARNESS.extra.chat = [{ pid: 'p2', text: 'Nice hotel, Noah', at: Date.now() }, { pid: 'p1', text: 'thanks!', at: Date.now() + 1 }]; HARNESS.render(); });
      await page.waitForTimeout(300); await shot(page, T + '-27-online-guest');
      await page.click('.ltab >> text=Chat'); await page.waitForTimeout(150); await shot(page, T + '-28-online-chat-tab');
      await page.evaluate(() => { HARNESS.extra.hostGone = true; HARNESS.render(); }); await page.waitForTimeout(250); await shot(page, T + '-29-host-gone');
      await page.evaluate(() => { HARNESS.extra = {}; HARNESS.render(); });
      // card reveal + dice mid-roll
      await show(page, 'preroll');
      await page.evaluate(() => {
        const s = JSON.parse(JSON.stringify(HARNESS.state)); s.seq += 1; s.players[0].pos = 7; s.phase = 'postRoll'; s.dice = [5, 2];
        s.events = [{ type: 'dice', pid: 'p1', d: [5, 2] }, { type: 'move', pid: 'p1', from: 0, to: 7, path: 'forward' }, { type: 'card', pid: 'p1', deck: 'chance', id: 'w15' }];
        s.players[0].pos = 7; HARNESS.state = s; HARNESS.render();
      });
      await page.waitForTimeout(260); await shot(page, T + '-30-dice-rolling');
      await page.waitForTimeout(1900); await shot(page, T + '-31-card-reveal');
      await settle(page, 3600);
      await show(page, 'bankrupt'); await shot(page, T + '-32-bankrupt-player');
      await show(page, 'gameover'); await page.waitForTimeout(400); await shot(page, T + '-34-gameover'); await audit(page, T + ' gameover');
      if (!(await page.evaluate(() => CHI.UI._debug().modals.some((c) => /gameover/.test(c))))) note(T + ': game-over dialog did not open');
      await show(page, 'six'); await shot(page, T + '-33-six-players'); await audit(page, T + ' six');
    } else {
      await show(page, 'auction'); await shot(page, T + '-12-auction'); await audit(page, T + ' auction');
      await show(page, 'trade'); await shot(page, T + '-15-trade-review'); await audit(page, T + ' trade review');
      await show(page, 'six'); await shot(page, T + '-33-six-players'); await audit(page, T + ' six');
      await page.keyboard.press('m'); await page.waitForTimeout(250); await shot(page, T + '-18-manage'); await closeModals(page);
    }
    if (page.errors.length) note(T + ' console errors: ' + page.errors.slice(0, 5).join(' | '));
    await page.ctxRef.close();
  }
}

// ------------------------------------------------------------------ dice faces always equal state.dice
async function runDice(browser, srv) {
  const page = await L.newPage(browser, { width: 1366, height: 768 });
  await page.addInitScript((src) => { window.__craft = src; }, craft.toString());
  await page.goto(srv.base + 'tests/ui-harness.html');
  await page.waitForTimeout(300);
  await show(page, 'preroll');
  const frontOf = () => page.evaluate(() => [...document.querySelectorAll('.dice .die-wrap')].map((wrap) => {
    const Md = new DOMMatrix(getComputedStyle(wrap.querySelector('.die')).transform);
    let best = null, bz = -Infinity;
    wrap.querySelectorAll('.face').forEach((f) => {
      const M = Md.multiply(new DOMMatrix(getComputedStyle(f).transform));
      const a = M.transformPoint(new DOMPoint(0, 0, 0)), b = M.transformPoint(new DOMPoint(0, 0, 1));
      if (b.z - a.z > bz) { bz = b.z - a.z; best = +/\bf(\d)\b/.exec(f.className)[1]; }
    });
    const marked = wrap.querySelector('.face.front');
    return { front: best, marked: marked ? +/\bf(\d)\b/.exec(marked.className)[1] : null, pips: marked ? marked.querySelectorAll('.pip.on').length : null };
  }));
  let bad = 0, checked = 0;
  for (let a = 1; a <= 6; a++) {
    for (let b = 1; b <= 6; b++) {
      const animated = (a + b) % 3 !== 0;      // mix animated rolls ('dice' event) and plain state updates
      await page.evaluate(([x, y, anim]) => {
        const s = JSON.parse(JSON.stringify(HARNESS.state)); s.seq += 1; s.dice = [x, y];
        s.events = anim ? [{ type: 'dice', pid: 'p1', d: [x, y] }] : [];
        HARNESS.state = s; HARNESS.render();
      }, [a, b, animated]);
      await settle(page, animated ? 700 : 80);
      const r = await frontOf();
      const note2 = await page.evaluate(() => document.querySelector('.dice-note').textContent);
      checked++;
      const ok = r[0].front === a && r[1].front === b && r[0].marked === a && r[1].marked === b && r[0].pips === a && r[1].pips === b &&
        note2.indexOf(String(a + b)) >= 0;
      if (!ok) { bad++; note('dice ' + a + '+' + b + (animated ? ' (animated)' : '') + ' shows ' + JSON.stringify(r) + ' note "' + note2 + '"'); }
    }
  }
  console.log('dice: ' + checked + ' rolls checked, ' + bad + ' mismatches');
  // a card someone drew is cleared as soon as the next roll starts
  await page.evaluate(() => {
    const s = JSON.parse(JSON.stringify(HARNESS.state)); s.seq += 1; s.events = [{ type: 'card', pid: 'p2', deck: 'chest', id: 'n3' }];
    HARNESS.state = s; HARNESS.render();
  });
  await page.waitForTimeout(700);
  await shot(page, 'dice-card-attribution');
  await page.evaluate(() => {
    const s = JSON.parse(JSON.stringify(HARNESS.state)); s.seq += 1; s.dice = [2, 2]; s.events = [{ type: 'dice', pid: 'p1', d: [2, 2] }];
    HARNESS.state = s; HARNESS.render();
  });
  // the queued roll starts once the card's reading pause (~1.25 s) is over; check well before the card's own 3.2 s timeout
  await page.waitForTimeout(1100);
  const cardLeft = await page.evaluate(() => document.querySelectorAll('.card-layer .reveal:not(.gone)').length);
  if (cardLeft) note('card reveal still showing after the next roll started');
  await settle(page, 300);
  await shot(page, 'dice-settled');
  if (page.errors.length) note('dice console errors: ' + page.errors.slice(0, 5).join(' | '));
  await page.ctxRef.close();
}

// ------------------------------------------------------------------ long game driven through real clicks + keys
async function runDrive(browser, srv) {
  const page = await L.newPage(browser, { width: 1366, height: 768 });
  await page.goto(srv.base + 'tests/ui-harness.html');
  await page.waitForTimeout(300);
  const stats = { clicks: 0, keys: 0, games: 0, actions: 0, rejected: 0, modals: 0, byType: {} };
  let rnd = 12345;
  const rand = () => { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff; };
  async function newGame() {
    stats.games++;
    await page.evaluate((seed) => { HARNESS.botDelay = 90; HARNESS.botsOn = true; HARNESS.start(HARNESS.defaultPlayers(3), { freeParking: seed % 2 === 0, roundLimit: 20 }, seed); }, 1000 + stats.games);
    await settle(page, 200);
  }
  async function clickBtn(sel, text, label) {
    const loc = text ? page.locator(sel, { hasText: text }).first() : page.locator(sel).first();
    if (!(await loc.count())) return false;
    if (await loc.isDisabled()) return false;
    await loc.click({ timeout: 2000 });
    stats.clicks++; stats.byType[label || text] = (stats.byType[label || text] || 0) + 1;
    return true;
  }
  await newGame();
  const deadline = Date.now() + (+process.env.DRIVE_MS || 240000);
  let idle = 0;
  while (Date.now() < deadline && stats.clicks + stats.keys < (+process.env.DRIVE_CLICKS || 320)) {
    await settle(page, 30);
    const info = await page.evaluate(() => {
      const st = HARNESS.state; if (!st) return null;
      const who = CHI.Engine.whoMustAct(st), me = st.players[0];
      return { phase: st.phase, who, legal: who === 'p1' ? CHI.Engine.legal(st, 'p1') : [], trade: st.trade, auction: st.auction, cash: me.cash, inJail: me.inJail,
        canRollAgain: st.canRollAgain, modals: CHI.UI._debug().modals, pending: st.pending, price: st.pending ? CHI.DATA.SPACES[st.pending.idx].price : 0, actions: HARNESS.actions, rejected: HARNESS.rejected };
    });
    if (!info) break;
    stats.actions = info.actions; stats.rejected = info.rejected;
    if (info.modals.length) { await closeModals(page); continue; }
    if (info.phase === 'gameOver') {
      await page.waitForTimeout(400);
      const gm = await page.evaluate(() => CHI.UI._debug().modals);
      if (gm.length) { await clickBtn('.modal-f .btn', 'View the board', 'view board'); }
      await newGame(); continue;
    }
    if (info.who !== 'p1') { idle++; await page.waitForTimeout(80); if (idle > 400) { note('drive: stuck waiting for bots'); break; } continue; }
    idle = 0;
    const has = (t) => info.legal.indexOf(t) >= 0;
    const r = rand();
    let done = false;
    if (info.trade && info.trade.to === 'p1') done = await clickBtn('.trade-panel .btn', r < 0.3 ? 'Accept' : 'Reject');
    else if (info.phase === 'auction') {
      const a = info.auction;
      if (has('bid') && a.high < 160 && r < 0.55) done = await clickBtn('.auction-panel .au-quick .btn', '+$' + (r < 0.3 ? 10 : 50), 'bid');
      if (!done) done = await clickBtn('.auction-panel .btn', 'Pass');
    } else if (info.phase === 'debt') {
      if (has('payDebt')) { await clickBtn('.debt-panel .btn', 'Count it for me'); done = await clickBtn('.debt-panel .btn', 'Hand over $'); }
      if (!done) done = await clickBtn('.debt-panel .raise .btn', null, 'raise cash');
      if (!done && has('bankrupt')) {
        done = await clickBtn('.debt-panel .btn', 'Declare bankruptcy');
        await page.waitForTimeout(150);
        await clickBtn('.modal-f .btn.danger', 'Declare bankruptcy', 'confirm bankruptcy');
      }
    } else if (info.phase === 'buy') {
      if (has('buy') && r < 0.75) {
        if (r < 0.35) { await page.keyboard.press('b'); stats.keys++; done = true; } else done = await clickBtn('.actions .act', 'Buy');
      }
      if (!done) { if (r > 0.9) { await page.keyboard.press('a'); stats.keys++; done = true; } else done = await clickBtn('.actions .act', 'Auction'); }
    } else if (info.phase === 'preRoll' || info.phase === 'postRoll') {
      if (r < 0.08 && has('build')) {
        await page.keyboard.press('m'); stats.keys++; await page.waitForTimeout(150);
        const b = page.locator('.manage .mbtns .btn:not([disabled])', { hasText: 'House' }).first();
        if (await b.count()) { await b.click(); stats.clicks++; stats.byType.build = (stats.byType.build || 0) + 1; await settle(page, 100); }
        await closeModals(page); stats.modals++; continue;
      }
      if (r > 0.97 && has('proposeTrade')) {
        await page.keyboard.press('t'); stats.keys++; await page.waitForTimeout(150);
        const prop = page.locator('.tradeb .tcol >> nth=1 >> .tprop:not(.off)').first();
        if (await prop.count()) await prop.click();
        await page.fill('.tradeb [data-fk="cash-give"]', '50'); await page.keyboard.press('Tab');
        const send = page.locator('.tradeb .modal-f .btn', { hasText: 'Send offer' });
        if ((await send.count()) && !(await send.isDisabled())) { await send.click(); stats.clicks++; stats.byType.proposeTrade = (stats.byType.proposeTrade || 0) + 1; }
        await closeModals(page); stats.modals++;
        await settle(page, 150);
        const st2 = await page.evaluate(() => HARNESS.state.trade && HARNESS.state.trade.from === 'p1');
        if (st2) await clickBtn('.actions .act', 'Cancel offer');
        continue;
      }
      if (r > 0.93 && r <= 0.97) {
        await page.click('.sp[data-idx="' + Math.floor(rand() * 40) + '"]'); stats.clicks++; stats.modals++;
        await page.waitForTimeout(120); await closeModals(page); continue;
      }
      if (info.inJail && has('payJail') && r < 0.4) done = await clickBtn('.actions .act', 'bail');
      else if (has('roll')) { if (r < 0.4) { await page.keyboard.press('Space'); stats.keys++; done = true; } else done = await clickBtn('.actions .act', 'Roll'); }
      else if (has('endTurn')) { if (r < 0.4) { await page.keyboard.press('Enter'); stats.keys++; done = true; } else done = await clickBtn('.actions .act', 'End turn'); }
    }
    if (!done) { await page.waitForTimeout(120); idle++; if (idle > 60) { note('drive: no clickable control for ' + JSON.stringify({ phase: info.phase, legal: info.legal })); break; } }
  }
  await settle(page, 300);
  const fin = await page.evaluate(() => ({ actions: HARNESS.actions, rejected: HARNESS.rejected, log: HARNESS.rejectedLog.slice(-8), dbg: CHI.UI._debug() }));
  stats.actions = fin.actions; stats.rejected = fin.rejected; stats.rejectedLog = fin.log;
  await shot(page, 'drive-final');
  if (page.errors.length) note('drive console errors: ' + page.errors.slice(0, 6).join(' | '));
  results.drive = stats;
  console.log('drive:', JSON.stringify(stats));
  await page.ctxRef.close();
}

// ------------------------------------------------------------------ the real index.html boots and starts a local game
async function runApp(browser, srv) {
  for (const theme of ['light', 'dark']) {
    const page = await L.newPage(browser, { width: 1366, height: 768, theme });
    // count AudioContext creations and whether each happened inside a user gesture
    await page.addInitScript(() => {
      window.__ac = [];
      const Orig = window.AudioContext;
      if (!Orig) return;
      const Wrapped = function () { window.__ac.push(navigator.userActivation ? navigator.userActivation.isActive : 'n/a'); return new Orig(); };
      Wrapped.prototype = Orig.prototype;
      window.AudioContext = Wrapped;
    });
    await page.goto(srv.base + 'index.html');
    await page.waitForTimeout(1200);
    if (theme === 'light') {
      const before = await page.evaluate(() => window.__ac.length);
      if (before) note('AudioContext created before any user gesture');
      const m0 = await page.evaluate(() => document.querySelector('.menu-card .mute-btn').getAttribute('aria-pressed'));
      await page.click('.menu-card .mute-btn');
      const m1 = await page.evaluate(() => ({ pressed: document.querySelector('.menu-card .mute-btn').getAttribute('aria-pressed'), saved: localStorage.getItem('wct.mute') }));
      await page.click('.menu-card .mute-btn');
      const m2 = await page.evaluate(() => ({ pressed: document.querySelector('.menu-card .mute-btn').getAttribute('aria-pressed'), saved: localStorage.getItem('wct.mute'), ac: window.__ac }));
      if (!(m0 === 'true' && m1.pressed === 'false' && m1.saved === 'true' && m2.pressed === 'true' && m2.saved === 'false')) note('mute toggle did not round-trip: ' + JSON.stringify([m0, m1, m2]));
      if (m2.ac.some((g) => g === false)) note('AudioContext created outside a user gesture: ' + JSON.stringify(m2.ac));
      console.log('sound: contexts created (gesture flags):', JSON.stringify(m2.ac), '| mute round-trip ok');
    }
    const title = await page.title();
    const dataTitle = await page.evaluate(() => CHI.DATA.TITLE);
    if (title !== dataTitle) note('document.title "' + title + '" != CHI.DATA.TITLE "' + dataTitle + '"');
    await shot(page, 'app-' + theme + '-menu');
    await page.click('text=New local game');
    await page.waitForTimeout(250);
    await page.click('text=Start game');
    await page.waitForTimeout(900);
    await shot(page, 'app-' + theme + '-game');
    // /api/* belongs to the optional HTTP transport (js/net-http.js) and is absent on a static host — not a UI error
    const apiMiss = page.errors.filter((e) => /\/api\//.test(e));
    if (apiMiss.length) console.log('note (not UI): ' + apiMiss[0]);
    const errs = page.errors.filter((e) => !/net-http\.js|\/api\/|Failed to load resource: the server responded with a status of 404/.test(e) || (/404/.test(e) && !apiMiss.length));
    if (errs.length) note('index.html (' + theme + ') console errors: ' + errs.slice(0, 5).join(' | '));
    const missing = page.errors.filter((e) => /net-http\.js/.test(e));
    if (missing.length) console.log('note: js/net-http.js not present yet (expected until the server teammate adds it)');
    await page.ctxRef.close();
  }
}

(async () => {
  const srv = await L.startServer();
  const browser = await L.launch();
  try {
    if (!ONLY || ONLY === 'shots') await runShots(browser, srv);
    if (!ONLY || ONLY === 'app') await runApp(browser, srv);
    if (!ONLY || ONLY === 'dice') await runDice(browser, srv);
    if (!ONLY || ONLY === 'drive') await runDrive(browser, srv);
  } finally {
    await browser.close(); srv.stop();
  }
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  console.log('\n' + results.shots.length + ' screenshots in ' + OUT);
  console.log(results.problems.length ? results.problems.length + ' problem(s) — see above' : 'no problems found');
  process.exit(results.problems.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
