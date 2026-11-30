'use strict';
/* Key/value store used by the online-play API — two implementations with the same async interface:
 *
 *   UpstashStore  Upstash Redis over its REST API (@upstash/redis), configured from
 *                 KV_REST_API_URL + KV_REST_API_TOKEN, or UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN.
 *   MemoryStore   in-process Map with the same semantics (TTL, NX, sorted sets); used by server/dev.js + tests.
 *
 * Interface (every key MUST start with "wct:" and every write MUST carry a TTL of 1 s .. 24 h):
 *   get(key) -> string|null                 mget(keys) -> [string|null]
 *   set(key, val, {ex|px, nx}) -> bool      del(key) -> number
 *   incr(key, exSec) -> number              (TTL set when the counter is created)
 *   zadd(key, score, member, exSec)         (also refreshes the key's TTL)
 *   zrangeByScore(key, min, max) -> [member] zrem(key, member)   zremrangebyscore(key, min, max)
 *   lock(lockKey, ms, readKey?) -> {token, val} | null     SET NX PX, and (atomically) GET readKey
 *   unlock(lockKey, token) -> bool                          deletes the lock only if we still own it
 *   commit(lockKey, token, ops, release) -> bool            fenced batch: applied only while we hold the lock
 *   batch(ops)                                              same ops, no lock check
 *   ping() -> bool
 * ops: {op:'set', key, val, ex} | {op:'del', key} | {op:'zadd', key, score, member, ex} | {op:'zrem', key, member}
 */
const crypto = require('crypto');

const PREFIX = 'wct:';
const MAX_TTL_SEC = 24 * 3600;

function checkKey(key) {
  if (typeof key !== 'string' || key.indexOf(PREFIX) !== 0 || key.length > 200) throw new Error('store: bad key ' + String(key).slice(0, 40));
}
function checkEx(ex) {
  if (typeof ex !== 'number' || !isFinite(ex) || Math.floor(ex) !== ex || ex < 1 || ex > MAX_TTL_SEC) throw new Error('store: TTL must be 1..' + MAX_TTL_SEC + ' s');
}
function checkOps(ops) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('store: empty batch');
  ops.forEach(function (o) {
    checkKey(o.key);
    if (o.op === 'set') { if (typeof o.val !== 'string') throw new Error('store: set needs a string'); checkEx(o.ex); }
    else if (o.op === 'zadd') { checkEx(o.ex); if (typeof o.score !== 'number' || !isFinite(o.score)) throw new Error('store: bad score'); }
    else if (o.op !== 'del' && o.op !== 'zrem') throw new Error('store: bad op ' + o.op);
  });
}
function newToken() { return crypto.randomBytes(12).toString('base64url'); }

/* ================================================================== in-memory */
class MemoryStore {
  constructor(opts) {
    opts = opts || {};
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.map = new Map();          // key -> { t: 'str'|'zset', v, exp (epoch ms) }
    this.ops = 0;                  // command counter (tests / curiosity)
    this.async = opts.async !== false;   // yield to the event loop like a network round trip would
  }
  async _tick(n) {
    this.ops += n || 1;
    if (this.async) await new Promise(function (r) { setImmediate(r); });
  }
  _e(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.exp <= this.now()) { this.map.delete(key); return null; }
    return e;
  }
  _str(key) { const e = this._e(key); return e && e.t === 'str' ? e.v : null; }
  _zset(key, create) {
    let e = this._e(key);
    if (e && e.t !== 'zset') throw new Error('WRONGTYPE');
    if (!e && create) { e = { t: 'zset', v: new Map(), exp: Infinity }; this.map.set(key, e); }
    return e;
  }
  _apply(o) {
    if (o.op === 'set') this.map.set(o.key, { t: 'str', v: o.val, exp: this.now() + o.ex * 1000 });
    else if (o.op === 'del') this.map.delete(o.key);
    else if (o.op === 'zadd') { const z = this._zset(o.key, true); z.v.set(String(o.member), o.score); z.exp = this.now() + o.ex * 1000; }
    else if (o.op === 'zrem') { const z = this._zset(o.key, false); if (z) { z.v.delete(String(o.member)); if (!z.v.size) this.map.delete(o.key); } }
  }
  async get(key) { checkKey(key); await this._tick(); return this._str(key); }
  async mget(keys) { keys.forEach(checkKey); await this._tick(); return keys.map((k) => this._str(k)); }
  async set(key, val, opts) {
    checkKey(key); opts = opts || {};
    const ex = opts.px ? Math.ceil(opts.px / 1000) : opts.ex;
    checkEx(ex);
    await this._tick();
    if (opts.nx && this._e(key)) return false;
    this.map.set(key, { t: 'str', v: String(val), exp: this.now() + (opts.px || opts.ex * 1000) });
    return true;
  }
  async del(key) { checkKey(key); await this._tick(); const had = !!this._e(key); this.map.delete(key); return had ? 1 : 0; }
  async incr(key, ex) {
    checkKey(key); checkEx(ex);
    await this._tick();
    const e = this._e(key);
    const n = (e ? parseInt(e.v, 10) || 0 : 0) + 1;
    this.map.set(key, { t: 'str', v: String(n), exp: e ? e.exp : this.now() + ex * 1000 });
    return n;
  }
  async zadd(key, score, member, ex) { const o = { op: 'zadd', key: key, score: score, member: member, ex: ex }; checkOps([o]); await this._tick(); this._apply(o); return 1; }
  async zrangeByScore(key, min, max) {
    checkKey(key); await this._tick();
    const z = this._zset(key, false);
    if (!z) return [];
    const out = [];
    z.v.forEach(function (s, m) { if (s >= min && s <= max) out.push([s, m]); });
    out.sort(function (a, b) { return a[0] - b[0] || (a[1] < b[1] ? -1 : 1); });
    return out.map(function (x) { return x[1]; });
  }
  async zrem(key, member) { checkKey(key); await this._tick(); const z = this._zset(key, false); if (!z || !z.v.has(String(member))) return 0; this._apply({ op: 'zrem', key: key, member: member }); return 1; }
  async zremrangebyscore(key, min, max) {
    checkKey(key); await this._tick();
    const z = this._zset(key, false);
    if (!z) return 0;
    let n = 0;
    z.v.forEach(function (s, m) { if (s >= min && s <= max) { z.v.delete(m); n++; } });
    if (!z.v.size) this.map.delete(key);
    return n;
  }
  async lock(lockKey, ms, readKey) {
    checkKey(lockKey); if (readKey) checkKey(readKey);
    await this._tick();
    if (this._e(lockKey)) return null;
    const token = newToken();
    this.map.set(lockKey, { t: 'str', v: token, exp: this.now() + ms });
    return { token: token, val: readKey ? this._str(readKey) : null };
  }
  async unlock(lockKey, token) {
    checkKey(lockKey); await this._tick();
    if (this._str(lockKey) !== token) return false;
    this.map.delete(lockKey);
    return true;
  }
  async commit(lockKey, token, ops, release) {
    checkKey(lockKey); checkOps(ops);
    await this._tick();
    if (this._str(lockKey) !== token) return false;
    ops.forEach((o) => this._apply(o));
    if (release) this.map.delete(lockKey);
    return true;
  }
  async batch(ops) { checkOps(ops); await this._tick(); ops.forEach((o) => this._apply(o)); return true; }
  async ping() { await this._tick(); return true; }

  // ---- test helpers (not part of the interface)
  keys() { const out = []; for (const k of Array.from(this.map.keys())) if (this._e(k)) out.push(k); return out; }
  ttlMs(key) { const e = this._e(key); return e ? e.exp - this.now() : -2; }
  raw(key) { return this._e(key); }
}

/* ================================================================== Upstash Redis */
// One Lua interpreter for both fenced (commit) and unfenced (batch) writes. KEYS[first..] carry one key per op;
// ARGV after the header is a flat list: set val ex | del | zadd score member ex | zrem member.
function opsScript(fenced) {
  return [
    fenced ? "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end" : '',
    'local a = ' + (fenced ? 3 : 1),
    'for i = ' + (fenced ? 2 : 1) + ', #KEYS do',
    '  local op = ARGV[a]',
    "  if op == 'set' then redis.call('SET', KEYS[i], ARGV[a + 1], 'EX', ARGV[a + 2]); a = a + 3",
    "  elseif op == 'del' then redis.call('DEL', KEYS[i]); a = a + 1",
    "  elseif op == 'zadd' then redis.call('ZADD', KEYS[i], ARGV[a + 1], ARGV[a + 2]); redis.call('EXPIRE', KEYS[i], ARGV[a + 3]); a = a + 4",
    "  elseif op == 'zrem' then redis.call('ZREM', KEYS[i], ARGV[a + 1]); a = a + 2",
    "  else return redis.error_reply('bad op') end",
    'end',
    fenced ? "if ARGV[2] == '1' then redis.call('DEL', KEYS[1]) end" : '',
    'return 1'
  ].filter(Boolean).join('\n');
}
const SCRIPTS = {
  commit: opsScript(true),
  batch: opsScript(false),
  lock: [
    "if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2]) then return {0} end",
    'if #KEYS < 2 then return {1} end',
    "local v = redis.call('GET', KEYS[2])",
    'if not v then return {1} end',
    'return {1, v}'
  ].join('\n'),
  unlock: "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end\nreturn 0",
  incr: [
    "local n = redis.call('INCR', KEYS[1])",
    "if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end",
    'return n'
  ].join('\n')
};
function opsArgs(ops) {
  const keys = [], args = [];
  ops.forEach(function (o) {
    keys.push(o.key);
    if (o.op === 'set') args.push('set', o.val, String(o.ex));
    else if (o.op === 'del') args.push('del');
    else if (o.op === 'zadd') args.push('zadd', String(o.score), String(o.member), String(o.ex));
    else args.push('zrem', String(o.member));
  });
  return { keys: keys, args: args };
}
function num(x) { return typeof x === 'number' ? x : parseInt(x, 10); }
// JSON has no Infinity (it would be sent as null): Redis spells the open ends of a score range -inf / +inf.
function scoreArg(x) { return x === Infinity ? '+inf' : (x === -Infinity ? '-inf' : x); }

class UpstashStore {
  constructor(cfg) {
    const Redis = cfg.Redis || require('@upstash/redis').Redis;
    this.r = new Redis({
      url: cfg.url, token: cfg.token,
      automaticDeserialization: false,     // we store JSON strings ourselves; never let "123" come back as a number
      enableTelemetry: false,
      retry: { retries: 2, backoff: function (n) { return 40 * (n + 1); } }
    });
    this.ops = 0;
  }
  async get(key) { checkKey(key); this.ops++; const v = await this.r.get(key); return v == null ? null : String(v); }
  async mget(keys) {
    keys.forEach(checkKey);
    if (!keys.length) return [];
    this.ops++;
    const v = await this.r.mget(...keys);
    return (Array.isArray(v) ? v : []).map(function (x) { return x == null ? null : String(x); });
  }
  async set(key, val, opts) {
    checkKey(key); opts = opts || {};
    const o = {};
    if (opts.px) { checkEx(Math.ceil(opts.px / 1000)); o.px = opts.px; } else { checkEx(opts.ex); o.ex = opts.ex; }
    if (opts.nx) o.nx = true;
    this.ops++;
    return (await this.r.set(key, String(val), o)) === 'OK';
  }
  async del(key) { checkKey(key); this.ops++; return num(await this.r.del(key)) || 0; }
  async incr(key, ex) { checkKey(key); checkEx(ex); this.ops++; return num(await this.r.eval(SCRIPTS.incr, [key], [String(ex)])); }
  async zadd(key, score, member, ex) { return this.batch([{ op: 'zadd', key: key, score: score, member: member, ex: ex }]); }
  async zrangeByScore(key, min, max) {
    checkKey(key); this.ops++;
    const v = await this.r.zrange(key, scoreArg(min), scoreArg(max), { byScore: true });
    return (Array.isArray(v) ? v : []).map(String);
  }
  async zrem(key, member) { checkKey(key); this.ops++; return num(await this.r.zrem(key, String(member))) || 0; }
  async zremrangebyscore(key, min, max) { checkKey(key); this.ops++; return num(await this.r.zremrangebyscore(key, scoreArg(min), scoreArg(max))) || 0; }
  async lock(lockKey, ms, readKey) {
    checkKey(lockKey); if (readKey) checkKey(readKey);
    const token = newToken();
    this.ops++;
    const res = await this.r.eval(SCRIPTS.lock, readKey ? [lockKey, readKey] : [lockKey], [token, String(Math.max(1, Math.floor(ms)))]);
    if (!Array.isArray(res) || num(res[0]) !== 1) return null;
    return { token: token, val: res.length > 1 && res[1] != null ? String(res[1]) : null };
  }
  async unlock(lockKey, token) { checkKey(lockKey); this.ops++; return num(await this.r.eval(SCRIPTS.unlock, [lockKey], [String(token)])) === 1; }
  async commit(lockKey, token, ops, release) {
    checkKey(lockKey); checkOps(ops);
    const x = opsArgs(ops);
    this.ops++;
    const res = await this.r.eval(SCRIPTS.commit, [lockKey].concat(x.keys), [String(token), release ? '1' : '0'].concat(x.args));
    return num(res) === 1;
  }
  async batch(ops) {
    checkOps(ops);
    const x = opsArgs(ops);
    this.ops++;
    return num(await this.r.eval(SCRIPTS.batch, x.keys, x.args)) === 1;
  }
  async ping() { this.ops++; const v = await this.r.ping(); return String(v).toUpperCase() === 'PONG'; }
}

/* ================================================================== configuration */
// Pairs are taken whole (never a URL from one pair and a token from the other).
function configFromEnv(env) {
  env = env || process.env;
  const pairs = [['KV_REST_API_URL', 'KV_REST_API_TOKEN'], ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']];
  for (const p of pairs) {
    const url = String(env[p[0]] || '').trim(), token = String(env[p[1]] || '').trim();
    if (url && token) return { url: url, token: token, source: p[0] };
  }
  return null;
}
let envStore;   // undefined = not resolved yet; null = not configured
function storeFromEnv() {
  if (envStore === undefined) {
    const cfg = configFromEnv(process.env);
    envStore = cfg ? new UpstashStore(cfg) : null;
  }
  return envStore;
}

module.exports = {
  PREFIX: PREFIX, MAX_TTL_SEC: MAX_TTL_SEC, SCRIPTS: SCRIPTS,
  MemoryStore: MemoryStore, UpstashStore: UpstashStore,
  configFromEnv: configFromEnv, storeFromEnv: storeFromEnv
};
