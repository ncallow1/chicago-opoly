'use strict';
/* Store conformance: MemoryStore and UpstashStore (real @upstash/redis client against a private redis-server
 * through tests/server-upstash-fake.js) must behave the same.   node tests/server-store.test.js */
const assert = require('assert');
const { MemoryStore, UpstashStore, configFromEnv, MAX_TTL_SEC } = require('../server/lib/store');
const { startUpstashFake } = require('./server-upstash-fake');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + (e && e.stack || e)); process.exitCode = 1; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function conformance(label, store, ttlOf) {
  console.log('[' + label + ']');
  await check('get/set/del with TTL', async () => {
    assert.strictEqual(await store.get('wct:t:a'), null);
    assert.strictEqual(await store.set('wct:t:a', '{"x":1}', { ex: 60 }), true);
    assert.strictEqual(await store.get('wct:t:a'), '{"x":1}');
    const ttl = await ttlOf('wct:t:a');
    assert.ok(ttl > 55000 && ttl <= 60000, 'ttl ' + ttl);
    assert.strictEqual(await store.set('wct:t:n', '123', { ex: 60 }), true);
    assert.strictEqual(await store.get('wct:t:n'), '123', 'numbers stay strings');
    assert.strictEqual(await store.del('wct:t:a'), 1);
    assert.strictEqual(await store.get('wct:t:a'), null);
  });
  await check('set NX / PX', async () => {
    assert.strictEqual(await store.set('wct:t:nx', 'one', { ex: 30, nx: true }), true);
    assert.strictEqual(await store.set('wct:t:nx', 'two', { ex: 30, nx: true }), false);
    assert.strictEqual(await store.get('wct:t:nx'), 'one');
    assert.strictEqual(await store.set('wct:t:px', 'p', { px: 1500 }), true);
    const ttl = await ttlOf('wct:t:px');
    assert.ok(ttl > 0 && ttl <= 1500, 'px ttl ' + ttl);
  });
  await check('mget', async () => {
    await store.set('wct:t:m1', 'a', { ex: 30 }); await store.set('wct:t:m2', 'b', { ex: 30 });
    assert.deepStrictEqual(await store.mget(['wct:t:m1', 'wct:t:missing', 'wct:t:m2']), ['a', null, 'b']);
    assert.deepStrictEqual(await store.mget([]), []);
  });
  await check('incr sets TTL once', async () => {
    assert.strictEqual(await store.incr('wct:t:c', 120), 1);
    assert.strictEqual(await store.incr('wct:t:c', 120), 2);
    const ttl = await ttlOf('wct:t:c');
    assert.ok(ttl > 100000 && ttl <= 120000, 'incr ttl ' + ttl);
  });
  await check('sorted set: zadd/zrangeByScore/zrem/zremrangebyscore (+/-Infinity)', async () => {
    await store.zadd('wct:t:z', 300, 'C', 90);
    await store.zadd('wct:t:z', 100, 'A', 90);
    await store.zadd('wct:t:z', 200, 'B', 90);
    await store.zadd('wct:t:z', 250, 'A', 90);              // update score
    assert.deepStrictEqual(await store.zrangeByScore('wct:t:z', -Infinity, Infinity), ['B', 'A', 'C']);
    assert.deepStrictEqual(await store.zrangeByScore('wct:t:z', 240, Infinity), ['A', 'C']);
    const ttl = await ttlOf('wct:t:z');
    assert.ok(ttl > 80000 && ttl <= 90000, 'zset ttl ' + ttl);
    assert.strictEqual(await store.zrem('wct:t:z', 'C'), 1);
    assert.strictEqual(await store.zrem('wct:t:z', 'nope'), 0);
    assert.strictEqual(await store.zremrangebyscore('wct:t:z', -Infinity, 220), 1);
    assert.deepStrictEqual(await store.zrangeByScore('wct:t:z', -Infinity, Infinity), ['A']);
    assert.deepStrictEqual(await store.zrangeByScore('wct:t:none', -Infinity, Infinity), []);
  });
  await check('lock: NX + atomic read, owner-only unlock', async () => {
    await store.set('wct:t:room', 'ROOM', { ex: 60 });
    const a = await store.lock('wct:t:lock', 4000, 'wct:t:room');
    assert.ok(a && a.token && a.val === 'ROOM');
    assert.strictEqual(await store.lock('wct:t:lock', 4000, 'wct:t:room'), null, 'second lock must fail');
    const ttl = await ttlOf('wct:t:lock');
    assert.ok(ttl > 0 && ttl <= 4000, 'lock ttl ' + ttl);
    assert.strictEqual(await store.unlock('wct:t:lock', 'not-mine'), false);
    assert.strictEqual(await store.unlock('wct:t:lock', a.token), true);
    const b = await store.lock('wct:t:lock', 4000, 'wct:t:missing');
    assert.ok(b && b.val === null);
    const c = await store.lock('wct:t:lock2', 4000);
    assert.ok(c && c.val === null);
    await store.unlock('wct:t:lock', b.token); await store.unlock('wct:t:lock2', c.token);
  });
  await check('commit is fenced by the lock token and releases it', async () => {
    const lk = await store.lock('wct:t:L', 4000);
    const ops = [
      { op: 'set', key: 'wct:t:k1', val: 'v1', ex: 50 },
      { op: 'zadd', key: 'wct:t:zz', score: 5, member: 'm', ex: 70 },
      { op: 'set', key: 'wct:t:k2', val: 'v2', ex: 50 }
    ];
    assert.strictEqual(await store.commit('wct:t:L', 'wrong-token', ops, true), false);
    assert.strictEqual(await store.get('wct:t:k1'), null, 'nothing written without the lock');
    assert.strictEqual(await store.commit('wct:t:L', lk.token, ops, true), true);
    assert.deepStrictEqual(await store.mget(['wct:t:k1', 'wct:t:k2']), ['v1', 'v2']);
    assert.deepStrictEqual(await store.zrangeByScore('wct:t:zz', -Infinity, Infinity), ['m']);
    assert.ok((await ttlOf('wct:t:zz')) > 60000);
    assert.strictEqual(await store.get('wct:t:L'), null, 'released');
    const lk2 = await store.lock('wct:t:L', 4000);
    assert.strictEqual(await store.commit('wct:t:L', lk2.token, [{ op: 'del', key: 'wct:t:k1' }, { op: 'zrem', key: 'wct:t:zz', member: 'm' }], false), true);
    assert.strictEqual(await store.get('wct:t:k1'), null);
    assert.ok(await store.get('wct:t:L'), 'kept when release=false');
    assert.strictEqual(await store.unlock('wct:t:L', lk2.token), true);
  });
  await check('batch (unfenced)', async () => {
    assert.strictEqual(await store.batch([{ op: 'zadd', key: 'wct:t:b', score: 1, member: 'x', ex: 30 }, { op: 'set', key: 'wct:t:bs', val: 'y', ex: 30 }]), true);
    assert.strictEqual(await store.get('wct:t:bs'), 'y');
  });
  await check('large JSON values round-trip byte-exactly', async () => {
    const big = JSON.stringify({ s: 'Ünïcødé ✓ 🎲 "quotes" \\ back', arr: Array.from({ length: 3000 }, (_, i) => i) });
    await store.set('wct:t:big', big, { ex: 30 });
    assert.strictEqual(await store.get('wct:t:big'), big);
    const lk = await store.lock('wct:t:BL', 4000);
    await store.commit('wct:t:BL', lk.token, [{ op: 'set', key: 'wct:t:big2', val: big, ex: 30 }], true);
    assert.strictEqual(await store.get('wct:t:big2'), big);
  });
  await check('guards: wct: prefix and 1 s..24 h TTL enforced', async () => {
    await assert.rejects(() => store.get('other:key'));
    await assert.rejects(() => store.set('wct:t:x', 'v', { ex: MAX_TTL_SEC + 1 }));
    await assert.rejects(() => store.set('wct:t:x', 'v', {}));
    await assert.rejects(() => store.batch([{ op: 'set', key: 'nope', val: 'v', ex: 5 }]));
    await assert.rejects(() => store.zadd('wct:t:z9', 1, 'm', 0));
  });
  await check('ping', async () => { assert.strictEqual(await store.ping(), true); });
}

(async function main() {
  // Memory store with a controllable clock
  let clock = 1e12;
  const mem = new MemoryStore({ now: () => clock });
  await conformance('MemoryStore', mem, async (k) => mem.ttlMs(k));
  await check('MemoryStore: keys expire on the clock', async () => {
    await mem.set('wct:t:exp', 'v', { ex: 10 });
    clock += 9999; assert.strictEqual(await mem.get('wct:t:exp'), 'v');
    clock += 2; assert.strictEqual(await mem.get('wct:t:exp'), null);
    const lk = await mem.lock('wct:t:LX', 4000);
    clock += 4001;
    assert.ok(await mem.lock('wct:t:LX', 4000), 'expired lock can be retaken');
    assert.strictEqual(await mem.commit('wct:t:LX', lk.token, [{ op: 'set', key: 'wct:t:q', val: '1', ex: 5 }], true), false, 'stale owner is fenced out');
  });

  await check('configFromEnv picks whole pairs only', async () => {
    assert.strictEqual(configFromEnv({}), null);
    assert.strictEqual(configFromEnv({ KV_REST_API_URL: 'https://a', UPSTASH_REDIS_REST_TOKEN: 't' }), null);
    assert.deepStrictEqual(configFromEnv({ KV_REST_API_URL: ' https://a ', KV_REST_API_TOKEN: 't1', UPSTASH_REDIS_REST_URL: 'https://b', UPSTASH_REDIS_REST_TOKEN: 't2' }),
      { url: 'https://a', token: 't1', source: 'KV_REST_API_URL' });
    assert.strictEqual(configFromEnv({ UPSTASH_REDIS_REST_URL: 'https://b', UPSTASH_REDIS_REST_TOKEN: 't2' }).url, 'https://b');
  });

  const fake = await startUpstashFake();
  if (!fake) { console.log('[UpstashStore] skipped: redis-server not installed'); }
  else {
    try {
      const up = new UpstashStore({ url: fake.url, token: fake.token });
      await conformance('UpstashStore via @upstash/redis -> real redis-server', up, async (k) => fake.redis('PTTL', k));
      await check('UpstashStore: wrong token is an error, not a silent miss', async () => {
        const bad = new UpstashStore({ url: fake.url, token: 'wrong' });
        await assert.rejects(() => bad.get('wct:t:a'));
      });
      await check('UpstashStore: every key written by the tests has a TTL', async () => {
        const keys = await fake.redis('KEYS', '*');
        assert.ok(keys.length > 5);
        for (const k of keys) {
          assert.ok(k.indexOf('wct:') === 0, 'prefix ' + k);
          const t = await fake.redis('TTL', k);
          assert.ok(t > 0 && t <= MAX_TTL_SEC, k + ' ttl ' + t);
        }
      });
    } finally { await fake.stop(); }
  }
  console.log(process.exitCode ? 'server-store: FAILED' : 'server-store: all ' + passed + ' checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
