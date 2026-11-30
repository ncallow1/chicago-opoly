'use strict';
/* Test helper: a private redis-server (in-memory, random port) behind a minimal Upstash-REST-compatible HTTP
 * endpoint, so server/lib/store.js's UpstashStore (the real @upstash/redis client + our Lua scripts) can be
 * exercised against real Redis semantics without any credentials or network.
 *   POST /            body ["CMD", ...args]          -> {"result": ...} | 400 {"error": "..."}
 *   POST /pipeline    body [["CMD", ...], ...]       -> [{"result": ...} | {"error": "..."}, ...]
 *   POST /multi-exec  body [["CMD", ...], ...]       -> same, inside MULTI/EXEC
 * Authorization: Bearer <token> is required. Returns null if redis-server is not installed. */
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

function encode(args) {
  const parts = [Buffer.from('*' + args.length + '\r\n')];
  for (const a of args) {
    const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}
// -> { value, end } or null when the buffer does not hold a whole reply yet
function parse(buf, i) {
  if (i >= buf.length) return null;
  const nl = buf.indexOf('\r\n', i);
  if (nl < 0) return null;
  const type = String.fromCharCode(buf[i]), line = buf.toString('utf8', i + 1, nl);
  if (type === '+') return { value: line, end: nl + 2 };
  if (type === '-') return { value: new Error(line), end: nl + 2 };
  if (type === ':') return { value: parseInt(line, 10), end: nl + 2 };
  if (type === '$') {
    const n = parseInt(line, 10);
    if (n < 0) return { value: null, end: nl + 2 };
    if (buf.length < nl + 2 + n + 2) return null;
    return { value: buf.toString('utf8', nl + 2, nl + 2 + n), end: nl + 2 + n + 2 };
  }
  if (type === '*') {
    const n = parseInt(line, 10);
    if (n < 0) return { value: null, end: nl + 2 };
    const arr = [];
    let j = nl + 2;
    for (let k = 0; k < n; k++) { const r = parse(buf, j); if (!r) return null; arr.push(r.value); j = r.end; }
    return { value: arr, end: j };
  }
  throw new Error('bad RESP type ' + type);
}

class RespClient {
  constructor(port) {
    this.queue = [];
    this.buf = Buffer.alloc(0);
    this.sock = net.connect(port, '127.0.0.1');
    this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
    this.sock.on('error', (e) => { while (this.queue.length) this.queue.shift().reject(e); });
    this.ready = new Promise((res, rej) => { this.sock.once('connect', res); this.sock.once('error', rej); });
  }
  drain() {
    while (this.queue.length) {
      const r = parse(this.buf, 0);
      if (!r) return;
      this.buf = this.buf.subarray(r.end);
      this.queue.shift().resolve(r.value);
    }
  }
  command(args) { return new Promise((resolve, reject) => { this.queue.push({ resolve, reject }); this.sock.write(encode(args)); }); }
  close() { this.sock.destroy(); }
}

function toJson(v) {
  if (v instanceof Error) return { error: v.message };
  if (Array.isArray(v)) {
    const out = [];
    for (const x of v) { if (x instanceof Error) return { error: x.message }; out.push(x); }
    return { result: out };
  }
  return { result: v };
}

async function waitPort(port, ms) {
  const t0 = Date.now();
  for (;;) {
    try { await new Promise((res, rej) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); res(); }); s.on('error', rej); }); return; }
    catch (e) { if (Date.now() - t0 > ms) throw new Error('redis-server did not start'); await new Promise((r) => setTimeout(r, 50)); }
  }
}

async function startUpstashFake(opts) {
  opts = opts || {};
  if (spawnSync('redis-server', ['--version']).status !== 0) return null;
  const rport = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn('redis-server', ['--port', String(rport), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no', '--protected-mode', 'no'], { stdio: 'ignore' });
  await waitPort(rport, 5000);
  const resp = new RespClient(rport);
  await resp.ready;
  const token = 'test-token-' + Math.random().toString(36).slice(2);
  const stats = { requests: 0, commands: 0, byName: {} };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const reply = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.method !== 'POST') return reply(405, { error: 'POST only' });
      if (req.headers.authorization !== 'Bearer ' + token) return reply(401, { error: 'Unauthorized' });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return reply(400, { error: 'bad json' }); }
      stats.requests++;
      const run = async (cmd) => {
        if (!Array.isArray(cmd) || !cmd.length) return { error: 'ERR bad command' };
        stats.commands++;
        const name = String(cmd[0]).toLowerCase();
        stats.byName[name] = (stats.byName[name] || 0) + 1;
        if (opts.onCommand) opts.onCommand(cmd);
        return toJson(await resp.command(cmd.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))));
      };
      try {
        const path = (req.url || '/').split('?')[0];
        if (path === '/pipeline' || path === '/multi-exec') {
          const out = [];
          if (path === '/multi-exec') await resp.command(['MULTI']);
          for (const c of body) out.push(path === '/multi-exec' ? await resp.command(c.map(String)).then(() => null) : await run(c));
          if (path === '/multi-exec') { const ex = await resp.command(['EXEC']); return reply(200, ex.map((v) => toJson(v))); }
          return reply(200, out);
        }
        const r = await run(body);
        return reply(r.error ? 400 : 200, r);
      } catch (e) { return reply(500, { error: String(e.message || e) }); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  return {
    url: url, token: token, stats: stats,
    redis: (...args) => resp.command(args.map(String)),
    flush: () => resp.command(['FLUSHALL']),
    stop: async () => { server.close(); resp.close(); proc.kill('SIGKILL'); }
  };
}

module.exports = { startUpstashFake: startUpstashFake };
