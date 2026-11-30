'use strict';
/* In-memory fake of the claude.ai artifact `room` capability, for Node tests. Test-only: never shipped.
 *
 * Modelled semantics
 *  - claude.use('room') resolves (after a short delay) to the page-wide lobby namespace, or null when the
 *    document is created with { signedOut: true }.
 *  - lobby.join(name): grammar ^[a-z0-9][a-z0-9_.-]{0,47}$ (else invalid_argument), max 16 named rooms per
 *    document (else limit_reached). Returns a NamedRoom with the same presence API (no join).
 *  - presence(patch): top-level merge, null removes a field. Validation (rejects 'invalid_argument', patch NOT
 *    applied): plain JSON only, keys [A-Za-z_][A-Za-z0-9_-]*, strings <= 1024 UTF-8 bytes, nesting <= 8,
 *    merged object <= 4096 bytes of UTF-8 JSON. Sends are coalesced (>= 33 ms apart); delivery latency is random
 *    per receiver but FIFO per sender->receiver pair.
 *  - peers(): frozen array of frozen Peer {peer, by, isMe, sameTab, kind, guest, presence, updatedAt}; includes
 *    me. Each document has its own (delayed) view of the others.
 *  - onPeers(handler): first delivery after a microtask lists everyone currently known as joined; later
 *    deliveries at most once per 16 ms frame with {peers, joined, left, updated}. Existing peers "trickle" into
 *    a new joiner's view over up to `trickle` ms. Returns an unsubscribe function.
 *  - connected(), onConnection(fn) -> unsubscribe; doc.disconnect()/doc.reconnect() simulate a network blip:
 *    others drop the peer after `dropAfter` ms; on reconnect presence is re-asserted and views resynced.
 *  - leave(); doc.destroy() simulates closing/reloading the page (a reload is a NEW document = new peer label).
 *  - All calls return Promises that reject (never throw).
 */

function utf8Len(s) { return Buffer.byteLength(s, 'utf8'); }
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    var t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function realClock() {
  return { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };
}
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.keys(o).forEach((k) => deepFreeze(o[k])); }
  return o;
}
function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function rejectWith(code) { const e = new Error(code); e.code = code; return Promise.reject(e); }

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

// returns null when OK, else a reason string
function validateValue(v, depth) {
  if (v === null || typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? null : 'non-finite number';
  if (typeof v === 'string') return utf8Len(v) <= 1024 ? null : 'string over 1 KiB (' + utf8Len(v) + ' bytes)';
  if (typeof v !== 'object') return 'non-JSON value (' + typeof v + ')';
  if (depth > 8) return 'nesting deeper than 8';
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) { const r = validateValue(v[i], depth + 1); if (r) return r; }
    return null;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && Object.prototype.toString.call(v) !== '[object Object]') return 'non-plain object';
  for (const k of Object.keys(v)) {
    if (!KEY_RE.test(k)) return 'bad key ' + JSON.stringify(k);
    if (v[k] === undefined) return 'undefined value at ' + k;
    const r = validateValue(v[k], depth + 1); if (r) return r;
  }
  return null;
}

class FakeServer {
  constructor(opts = {}) {
    this.clock = opts.clock || realClock();
    this.latency = opts.latency || [15, 70];
    this.trickle = opts.trickle != null ? opts.trickle : 400;
    this.dropAfter = opts.dropAfter != null ? opts.dropAfter : 2500;
    this.useDelay = opts.useDelay != null ? opts.useDelay : 120;
    this.rand = mulberry32(opts.seed || 12345);
    this.rooms = new Map();
    this.docSeq = 0;
    this.stats = { presenceCalls: 0, rejected: [], maxMergedBytes: 0, maxByRole: {}, delivered: 0 };
    this.strict = opts.strict !== false;
  }
  lat() { const [a, b] = this.latency; return a + Math.floor(this.rand() * (b - a + 1)); }
  room(name) {
    let r = this.rooms.get(name);
    if (!r) { r = { name, members: new Map() }; this.rooms.set(name, r); }
    return r;
  }
  createDocument(opts = {}) { return new FakeDocument(this, opts); }

  // schedule fn on behalf of a document (ignored once the document is destroyed)
  later(doc, ms, fn) {
    return this.clock.setTimeout(() => { if (!doc.dead) fn(); }, ms);
  }
}

class FakeDocument {
  constructor(server, opts) {
    this.server = server;
    this.id = ++server.docSeq;
    this.peer = 'peer-' + this.id + '-' + Math.floor(server.rand() * 1e9).toString(36);
    this.user = opts.user || ('user' + this.id);
    this.tab = opts.tab || ('tab' + this.id);
    this.kind = opts.kind || 'viewer';
    this.guest = !!opts.guestViewer;
    this.signedOut = !!opts.signedOut;
    this.connected = true;
    this.dead = false;
    this.members = new Map();   // roomName -> Member
    this.namedCount = 0;
    this.lobbyApi = null;
    const doc = this;
    this.claude = Object.freeze({
      use(name) {
        if (name !== 'room') return Promise.resolve(null);
        return new Promise((resolve) => {
          server.later(doc, server.useDelay, () => {
            if (doc.signedOut) return resolve(null);
            if (!doc.lobbyApi) doc.lobbyApi = doc._joinRoom('', true);
            resolve(doc.lobbyApi);
          });
        });
      }
    });
  }

  _joinRoom(name, isLobby) {
    const server = this.server, doc = this, R = server.room(name);
    const M = {
      doc, room: R, peer: this.peer, local: {}, sent: {}, updatedAt: server.clock.now(),
      view: new Map(), subs: new Set(), connSubs: new Set(), sendTimer: null, lastSend: -1e12,
      sendWaiters: [], lastDeliveryTo: new Map(), left: false
    };
    R.members.set(this.peer, M);
    this.members.set(name, M);
    // existing peers trickle into my view; I appear in theirs after latency
    for (const X of R.members.values()) {
      if (X === M || X.left) continue;
      if (X.doc.connected) server.later(doc, Math.floor(server.rand() * server.trickle), () => this._viewSet(M, X, X.sent, X.updatedAt));
      if (doc.connected && X.doc.connected) this._deliver(M, X, () => this._viewSet(X, M, M.sent, M.updatedAt));
    }
    const api = {
      presence: (patch) => this._presence(M, patch),
      peers: () => this._peers(M),
      onPeers: (handler, onError) => this._onPeers(M, handler, onError),
      connected: () => !doc.dead && doc.connected,
      onConnection: (fn) => { M.connSubs.add(fn); return () => M.connSubs.delete(fn); },
      leave: () => { this._leave(M); return Promise.resolve(); },
      emit: () => rejectWith('not_permitted'),
      on: () => () => {}
    };
    if (isLobby) {
      api.join = (rname) => {
        if (doc.dead) return rejectWith('upstream_error');
        if (typeof rname !== 'string' || !NAME_RE.test(rname)) return rejectWith('invalid_argument');
        const existing = this.members.get('#' + rname);
        if (existing && !existing.left) return Promise.resolve(existing.api);
        if (this.namedCount >= 16) return rejectWith('limit_reached');
        this.namedCount++;
        return new Promise((resolve) => server.later(doc, 20 + Math.floor(server.rand() * 40), () => {
          const sub = this._joinRoom('#' + rname, false);
          resolve(sub);
        }));
      };
    }
    M.api = Object.freeze(api);
    return M.api;
  }

  _deliver(from, to, fn) {
    // FIFO per (from -> to): never deliver earlier than the previous message on that pair
    const server = this.server;
    const now = server.clock.now();
    const prev = from.lastDeliveryTo.get(to.peer) || 0;
    const at = Math.max(now + server.lat(), prev + 1);
    from.lastDeliveryTo.set(to.peer, at);
    server.clock.setTimeout(() => {
      if (to.doc.dead || to.left || !to.doc.connected) return;
      server.stats.delivered++;
      fn();
    }, at - now);
  }

  _viewSet(viewer, subject, presence, updatedAt) {
    if (viewer.left || subject.left || viewer.doc.dead) return;
    const had = viewer.view.has(subject.peer);
    viewer.view.set(subject.peer, { member: subject, presence: clone(presence), updatedAt });
    this._queueChange(viewer, had ? 'updated' : 'joined', subject.peer);
  }
  _viewDelete(viewer, peer) {
    if (!viewer.view.has(peer)) return;
    const last = viewer.view.get(peer);
    viewer.view.delete(peer);
    this._queueChange(viewer, 'left', peer, last);
  }
  _queueChange(M, kind, peer, lastEntry) {
    for (const s of M.subs) {
      if (kind === 'left') { s.pending.joined.delete(peer); s.pending.updated.delete(peer); s.pending.left.set(peer, lastEntry); }
      else if (kind === 'joined') { s.pending.left.delete(peer); s.pending.joined.add(peer); }
      else if (!s.pending.joined.has(peer)) s.pending.updated.add(peer);
      this._scheduleFrame(M, s);
    }
  }
  _scheduleFrame(M, s) {
    if (s.timer || !s.ready) return;
    const now = this.server.clock.now();
    const wait = 16 - (now % 16) || 16;
    s.timer = this.server.later(this, wait, () => {
      s.timer = null;
      if (!s.active || M.left) return;
      const p = s.pending;
      if (!p.joined.size && !p.left.size && !p.updated.size) return;
      const all = this._peers(M), byPeer = new Map(all.map((x) => [x.peer, x]));
      const change = {
        peers: all,
        joined: [...p.joined].map((x) => byPeer.get(x)).filter(Boolean),
        updated: [...p.updated].map((x) => byPeer.get(x)).filter(Boolean),
        left: [...p.left.entries()].map(([peer, e]) => this._peerObj(M, peer, e))
      };
      s.pending = { joined: new Set(), left: new Map(), updated: new Set() };
      try { s.handler(Object.freeze(change)); } catch (e) { if (s.onError) s.onError(e); else throw e; }
    });
  }
  _peerObj(M, peer, entry) {
    const isMe = peer === M.peer;
    const sub = entry ? entry.member : M;
    return Object.freeze({
      peer,
      by: isMe ? null : sub.doc.user,
      isMe,
      sameTab: !isMe && sub.doc.tab === M.doc.tab,
      kind: sub.doc.kind,
      guest: sub.doc.guest,
      presence: deepFreeze(clone(isMe ? M.local : entry.presence) || {}),
      updatedAt: isMe ? M.updatedAt : entry.updatedAt
    });
  }
  _peers(M) {
    if (M.left || this.dead) return Object.freeze([]);
    const out = [this._peerObj(M, M.peer, null)];
    for (const [peer, e] of M.view) out.push(this._peerObj(M, peer, e));
    return Object.freeze(out);
  }
  _onPeers(M, handler, onError) {
    const s = { handler, onError, active: true, ready: false, timer: null, pending: { joined: new Set(), left: new Map(), updated: new Set() } };
    M.subs.add(s);
    queueMicrotask(() => {
      if (!s.active || M.left || this.dead) return;
      s.ready = true;
      const all = this._peers(M);
      s.pending = { joined: new Set(), left: new Map(), updated: new Set() };
      try { handler(Object.freeze({ peers: all, joined: all.slice(), left: [], updated: [] })); } catch (e) { if (onError) onError(e); else throw e; }
    });
    return () => { s.active = false; M.subs.delete(s); };
  }
  _presence(M, patch) {
    const server = this.server;
    server.stats.presenceCalls++;
    if (this.dead || M.left) return rejectWith('upstream_error');
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return rejectWith('invalid_argument');
    const reason = validateValue(patch, 1);
    if (reason) { server.stats.rejected.push(reason); return rejectWith('invalid_argument'); }
    const merged = Object.assign({}, M.local);
    for (const k of Object.keys(patch)) { if (patch[k] === null) delete merged[k]; else merged[k] = clone(patch[k]); }
    const bytes = utf8Len(JSON.stringify(merged));
    if (bytes > 4096) { server.stats.rejected.push('merged presence ' + bytes + ' bytes'); return rejectWith('invalid_argument'); }
    if (bytes > server.stats.maxMergedBytes) server.stats.maxMergedBytes = bytes;
    const role = (merged.role || (merged.host ? 'advert' : 'other')) + (M.room.name === '' ? '@lobby' : '');
    if (!server.stats.maxByRole[role] || bytes > server.stats.maxByRole[role]) server.stats.maxByRole[role] = bytes;
    M.local = merged;
    this._queueChange(M, 'updated', M.peer);
    return new Promise((resolve) => { M.sendWaiters.push(resolve); this._scheduleSend(M); });
  }
  _scheduleSend(M) {
    if (M.sendTimer || !this.connected) return;
    const now = this.server.clock.now();
    const wait = Math.max(0, M.lastSend + 33 - now);
    M.sendTimer = this.server.later(this, wait, () => {
      M.sendTimer = null;
      if (!this.connected || M.left) return;
      M.lastSend = this.server.clock.now();
      M.sent = clone(M.local);
      M.updatedAt = M.lastSend;
      for (const X of M.room.members.values()) {
        if (X === M || X.left || !X.doc.connected) continue;
        const snap = M.sent, at = M.updatedAt;
        this._deliver(M, X, () => this._viewSet(X, M, snap, at));
      }
      M.sendWaiters.splice(0).forEach((r) => r());
    });
  }
  _leave(M) {
    if (M.left) return;
    M.left = true;
    M.subs.clear();
    M.room.members.delete(M.peer);
    for (const X of M.room.members.values()) {
      if (X.left) continue;
      this._deliver(M, X, () => this._viewDelete(X, M.peer));
    }
    if (M.room.name !== '') this.namedCount = Math.max(0, this.namedCount - 1);
  }

  disconnect() {
    if (this.dead || !this.connected) return;
    this.connected = false;
    const server = this.server;
    for (const M of this.members.values()) {
      if (M.left) continue;
      for (const fn of M.connSubs) server.clock.setTimeout(() => { if (!this.dead) fn(false); }, 0);
      // others drop me after a while
      for (const X of M.room.members.values()) {
        if (X === M || X.left) continue;
        server.clock.setTimeout(() => { if (!this.connected && !X.left && !X.doc.dead) this._viewDelete(X, M.peer); }, server.dropAfter);
      }
    }
  }
  reconnect() {
    if (this.dead || this.connected) return;
    this.connected = true;
    const server = this.server;
    for (const M of this.members.values()) {
      if (M.left) continue;
      for (const fn of M.connSubs) server.clock.setTimeout(() => { if (!this.dead) fn(true); }, 0);
      // resync my view with the room
      const live = new Set();
      for (const X of M.room.members.values()) {
        if (X === M || X.left || !X.doc.connected) continue;
        live.add(X.peer);
        const snap = X.sent, at = X.updatedAt;
        this._deliver(X, M, () => this._viewSet(M, X, snap, at));
      }
      for (const peer of [...M.view.keys()]) if (!live.has(peer)) this._viewDelete(M, peer);
      // re-assert my presence (also flushes presence calls made while offline)
      M.lastSend = -1e12;
      if (M.sendTimer) { server.clock.clearTimeout(M.sendTimer); M.sendTimer = null; }
      this._scheduleSend(M);
    }
  }
  destroy() {
    if (this.dead) return;
    for (const M of this.members.values()) this._leave(M);
    this.dead = true;
  }
}

module.exports = { FakeServer, FakeDocument, mulberry32, utf8Len, validateValue };
