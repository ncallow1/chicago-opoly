'use strict';
/* Test harness: virtual clock + isolated "browser documents" (one Node vm context per client) running the real
 * shipped js files (data, engine, ai, net, app) against the in-memory fake room, with a stub CHI.UI that
 * records calls and can play like a human (via CHI.AI.decide) through the real UI handlers. Test-only. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { FakeServer, mulberry32 } = require('./net-fake-room');

const ROOT = path.join(__dirname, '..');
const srcCache = {};
function src(file) {
  if (!srcCache[file]) srcCache[file] = fs.readFileSync(path.join(ROOT, 'js', file), 'utf8');
  return srcCache[file];
}

/* ------------------------------------------------------------ virtual clock */
class VirtualClock {
  constructor(start) {
    this.t = start || Date.UTC(2026, 10, 29, 18, 0, 0);
    this.heap = [];
    this.ids = 0;
    this.cancelled = new Set();
    this.errors = [];
    this.steps = 0;
  }
  now() { return this.t; }
  setTimeout(fn, ms, ...args) {
    const id = ++this.ids;
    const at = this.t + Math.max(0, Math.floor(Number(ms) || 0));
    this._push({ id, at, fn, args });
    return id;
  }
  clearTimeout(id) { if (id != null) this.cancelled.add(id); }
  setInterval(fn, ms, ...args) {
    const self = this, box = { id: 0 };
    const tick = () => { box.id = self.setTimeout(tick, ms); fn(...args); };
    box.id = this.setTimeout(tick, ms);
    const handle = ++this.ids;
    this.intervals = this.intervals || new Map();
    this.intervals.set(handle, box);
    return handle;
  }
  clearInterval(h) { const b = this.intervals && this.intervals.get(h); if (b) this.cancelled.add(b.id); }
  _push(t) {
    const h = this.heap; h.push(t);
    let i = h.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (this._lt(h[i], h[p])) { [h[i], h[p]] = [h[p], h[i]]; i = p; } else break; }
  }
  _lt(a, b) { return a.at < b.at || (a.at === b.at && a.id < b.id); }
  _pop() {
    const h = this.heap; if (!h.length) return null;
    const top = h[0], last = h.pop();
    if (h.length) {
      h[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < h.length && this._lt(h[l], h[m])) m = l;
        if (r < h.length && this._lt(h[r], h[m])) m = r;
        if (m === i) break; [h[i], h[m]] = [h[m], h[i]]; i = m;
      }
    }
    return top;
  }
  _peek() {
    while (this.heap.length && this.cancelled.has(this.heap[0].id)) { this.cancelled.delete(this.heap[0].id); this._pop(); }
    return this.heap[0] || null;
  }
  static flush() { return new Promise((r) => setImmediate(r)); }
  // Runs timers in order (draining microtasks between them) until pred() is true or `maxMs` virtual ms pass.
  async runUntil(pred, maxMs = 3600e3) {
    const end = this.t + maxMs;
    for (;;) {
      await VirtualClock.flush();
      if (pred && pred()) return true;
      const next = this._peek();
      if (!next || next.at > end) { this.t = Math.max(this.t, end); await VirtualClock.flush(); return !!(pred && pred()); }
      this._pop();
      if (next.at > this.t) this.t = next.at;
      this.steps++;
      try { next.fn(...next.args); } catch (e) { this.errors.push(e); }
    }
  }
  advance(ms) { return this.runUntil(null, ms); }
}

/* ------------------------------------------------------------ storage shim */
class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { k = String(k); return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(String(k), String(v)); }
  removeItem(k) { this.m.delete(String(k)); }
  clear() { this.m.clear(); }
  key(i) { return [...this.m.keys()][i] || null; }
  get length() { return this.m.size; }
}

/* ------------------------------------------------------------ environment */
function makeEnv(opts = {}) {
  const clock = new VirtualClock();
  const server = new FakeServer(Object.assign({ clock, seed: opts.seed || 7 }, opts.server || {}));
  return { clock, server, clients: [], rand: mulberry32((opts.seed || 7) * 31 + 1) };
}

function canon(v) {
  // canonical JSON (sorted keys, undefined dropped) — works across vm realms
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canon(x))).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}

/**
 * makeClient(env, { name, storage?, user?, autoplay?, thinkMs?, files? })
 * storage = { local: MemStorage, session: MemStorage } persists across reloads of the same "tab".
 */
function makeClient(env, opts) {
  const storage = opts.storage || { local: opts.sharedLocal || new MemStorage(), session: new MemStorage() };
  const doc = env.server.createDocument({ user: opts.user || opts.name, tab: opts.tab, signedOut: opts.signedOut });
  const timers = new Set();
  const c = {
    name: opts.name, user: opts.user || opts.name, storage, doc, env, dead: false,
    handlers: null, screen: null, menu: null, lobby: null, state: null, ctx: null, openGames: [], online: null,
    busy: false, toasts: [], renders: 0, errors: [], warnings: [], autoplay: !!opts.autoplay,
    thinkMs: opts.thinkMs || 160, thinkTimer: null, acted: 0, onRender: null, menus: 0, lobbies: 0
  };
  const clockApi = {
    setTimeout: (fn, ms, ...a) => { const id = env.clock.setTimeout((...x) => { timers.delete(id); if (!c.dead) fn(...x); }, ms, ...a); timers.add(id); return id; },
    clearTimeout: (id) => { timers.delete(id); env.clock.clearTimeout(id); }
  };
  const rand = mulberry32(Math.floor(env.rand() * 1e9) + 1);
  const sandbox = {
    console: {
      log() {}, info() {}, debug() {},
      warn: (...a) => c.warnings.push(a.map(String).join(' ')),
      error: (...a) => c.errors.push(a.map((x) => (x && x.stack) ? x.stack : String(x)).join(' '))
    },
    setTimeout: clockApi.setTimeout,
    clearTimeout: clockApi.clearTimeout,
    setInterval: (fn, ms) => env.clock.setInterval(() => { if (!c.dead) fn(); }, ms),
    clearInterval: (h) => env.clock.clearInterval(h),
    localStorage: storage.local,
    sessionStorage: storage.session,
    claude: opts.noClaude ? undefined : doc.claude,
    document: { readyState: 'complete', hidden: false, addEventListener() {}, removeEventListener() {} },
    __now: () => env.clock.now(),
    __rand: rand
  };
  vm.createContext(sandbox);
  vm.runInContext('var window = this; Date.now = function () { return __now(); }; Math.random = function () { return __rand(); };', sandbox);
  const files = opts.files || ['data.js', 'engine.js', 'ai.js', 'net.js'];
  for (const f of files) vm.runInContext(src(f), sandbox, { filename: f });
  sandbox.CHI.UI = makeUIStub(c);
  if (opts.beforeApp) opts.beforeApp(sandbox);
  vm.runInContext(src('app.js'), sandbox, { filename: 'app.js' });
  c.sandbox = sandbox;
  c.CHI = sandbox.CHI;
  c.kill = () => { c.dead = true; for (const id of timers) env.clock.clearTimeout(id); timers.clear(); doc.destroy(); };
  c.reload = (more) => { c.kill(); return makeClient(env, Object.assign({}, opts, { storage, tab: doc.tab }, more || {})); };
  env.clients.push(c);
  return c;
}

function makeUIStub(c) {
  return {
    init(h) { c.handlers = h; },
    showMenu(o) { c.menu = o; c.screen = 'menu'; c.menus++; },
    setOpenGames(g) { c.openGames = g; },
    setOnlineStatus(s) { c.online = s; },
    showLobby(o) { c.lobby = o; c.screen = 'lobby'; c.lobbies++; },
    render(state, ctx) {
      c.state = state; c.ctx = ctx; c.screen = 'game'; c.renders++;
      if (c.onRender) c.onRender(state, ctx);
      if (c.autoplay) think(c);
    },
    toast(text, kind) { c.toasts.push({ text: String(text), kind: kind || 'info', at: c.env.clock.now() }); },
    busy(b) { c.busy = !!b; if (!b && c.autoplay) think(c); }
  };
}

// Simulated human: when this screen controls the pid the game waits on, decide with CHI.AI and click.
function think(c) {
  if (c.thinkTimer || c.dead) return;
  c.thinkTimer = c.sandbox.setTimeout(() => { c.thinkTimer = null; humanAct(c); }, c.thinkMs);
}
function humanAct(c) {
  const st = c.state, ctx = c.ctx;
  if (!st || !ctx || c.busy || c.dead || st.phase === 'gameOver' || ctx.hostGone) return;
  const E = c.CHI.Engine;
  let pid = null;
  try { pid = E.whoMustAct(st); } catch (e) { return; }
  if (!pid || ctx.controllable.indexOf(pid) < 0) return;
  let a = null;
  try { a = c.CHI.AI.decide(st, pid); } catch (e) { c.errors.push('AI.decide threw: ' + e.stack); }
  if (!a) a = humanFallback(c, st, pid);
  if (!a) return;
  c.acted++;
  c.lastAct = { pid, a, seq: st.seq };
  c.handlers.onAction(pid, a);
}
function humanFallback(c, st, pid) {
  const legal = c.CHI.Engine.legal(st, pid) || [];
  if (st.trade && st.trade.to === pid) return { type: 'respondTrade', accept: false };
  if (st.trade && st.trade.from === pid) return { type: 'cancelTrade' };
  const order = ['payDebt', 'roll', 'endTurn', 'pass', 'auction', 'bankrupt'];
  for (const t of order) if (legal.indexOf(t) >= 0) return { type: t };
  return null;
}

// The comparable part of a state: everything except fields the codec drops on purpose.
function stripState(s) {
  const o = JSON.parse(JSON.stringify(s));
  delete o.rng; delete o.decks;
  return o;
}

module.exports = { VirtualClock, MemStorage, makeEnv, makeClient, canon, stripState, think, src, ROOT };
