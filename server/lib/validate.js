'use strict';
/* Input validation for the online-play API. Everything that arrives over HTTP passes through here first.
 * Limits mirror js/net.js so both online modes accept the same names, codes, rules and actions. */
const crypto = require('crypto');
const game = require('./game');

const CODE_ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-HJ-NP-Z2-9]{4,5}$/;
const CODE_LEN = 4;
const CID_RE = /^c[a-z0-9]{8,24}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{20,64}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PID_RE = /^p[1-9]$/;
const NAME_MAX = 14;
const SAY_MAX = 80;
// control chars, zero-width/bidi controls, line/paragraph separators, BOM, interlinear annotation marks
const CTRL_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g;
const LONE_SURR_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }
function isInt(x, lo, hi) { return typeof x === 'number' && isFinite(x) && Math.floor(x) === x && x >= lo && x <= hi; }
function toIntLoose(v) { return (typeof v === 'string' && /^-?\d{1,9}$/.test(v)) ? parseInt(v, 10) : v; }

function cleanText(s, max) {
  if (typeof s !== 'string') return '';
  s = s.replace(CTRL_RE, ' ').replace(LONE_SURR_RE, '$1').replace(/\s+/g, ' ').trim();
  const cps = Array.from(s);
  if (cps.length > max) s = cps.slice(0, max).join('').trim();
  return s;
}

function normalizeCode(s) {
  if (typeof s !== 'string' || s.length > 16) return null;
  s = s.toUpperCase().replace(/[\s\-_.]/g, '');
  return CODE_RE.test(s) ? s : null;
}
function newCode() {
  const b = crypto.randomBytes(CODE_LEN);
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) s += CODE_ALPHA.charAt(b[i] % CODE_ALPHA.length);   // 256 % 32 == 0: unbiased
  return s;
}
function validCid(c) { return typeof c === 'string' && CID_RE.test(c); }
function validSecret(s) { return typeof s === 'string' && SECRET_RE.test(s); }
function newCid() { return 'c' + BigInt('0x' + crypto.randomBytes(8).toString('hex')).toString(36).padStart(12, '0').slice(-12); }
function newSecret() { return crypto.randomBytes(24).toString('base64url'); }
function hashSecret(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function secretMatches(secret, hash) {
  if (!validSecret(secret) || typeof hash !== 'string' || hash.length !== 64) return false;
  const a = Buffer.from(hashSecret(secret), 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sanitizeProfile(p) {
  p = isObj(p) ? p : {};
  const D = game.data(), tokens = D.TOKENS.map(function (t) { return t.id; });
  return {
    name: cleanText(p.name, NAME_MAX) || 'Player',
    color: typeof p.color === 'string' && COLOR_RE.test(p.color) ? p.color.toLowerCase() : null,
    token: typeof p.token === 'string' && tokens.indexOf(p.token) >= 0 ? p.token : null
  };
}
function sanitizeRules(r) {
  r = isObj(r) ? r : {};
  const rl = toIntLoose(r.roundLimit), tl = toIntLoose(r.timeLimitMin);
  return {
    freeParking: r.freeParking === true || r.freeParking === 'true' || r.freeParking === 1,
    roundLimit: isInt(rl, 0, 500) ? rl : 0,
    timeLimitMin: isInt(tl, 0, 1440) ? tl : 0
  };
}

function cleanOffer(o) {
  if (o == null) o = {};
  if (!isObj(o)) return null;
  const cash = o.cash == null ? 0 : toIntLoose(o.cash), jc = o.jailCards == null ? 0 : toIntLoose(o.jailCards);
  const props = o.props == null ? [] : o.props;
  if (!isInt(cash, 0, 1e7) || !isInt(jc, 0, 4) || !Array.isArray(props) || props.length > 28) return null;
  const seen = {}, list = [];
  for (let i = 0; i < props.length; i++) {
    const v = toIntLoose(props[i]);
    if (!isInt(v, 0, 39) || seen[v]) return null;
    seen[v] = 1; list.push(v);
  }
  return { cash: cash, props: list, jailCards: jc };
}
const ACTION_PARAMS = {
  roll: { power: 'unit', spin: 'signed' }, buy: {}, auction: {}, pass: {}, endTurn: {}, payJail: {}, useJailCard: {},
  cancelTrade: {}, payDebt: { bills: 'bills' }, bankrupt: {},
  breakBill: { denom: 'money' }, tidyBills: {},
  bid: { amount: 'money' },
  build: { idx: 'idx' }, sell: { idx: 'idx' }, mortgage: { idx: 'idx' }, unmortgage: { idx: 'idx' },
  proposeTrade: { to: 'pid', give: 'offer', get: 'offer' },
  respondTrade: { accept: 'bool' },
  endGame: { reason: 'reason' }
};
// A fresh, schema-checked copy of an action, or null. The engine then checks whether it is legal.
function sanitizeAction(a) {
  if (!isObj(a) || typeof a.type !== 'string' || !Object.prototype.hasOwnProperty.call(ACTION_PARAMS, a.type)) return null;
  const out = { type: a.type }, spec = ACTION_PARAMS[a.type];
  for (const k in spec) {
    let v = a[k];
    switch (spec[k]) {
      case 'money': v = toIntLoose(v); if (!isInt(v, 0, 1e7)) return null; out[k] = v; break;
      case 'idx': v = toIntLoose(v); if (!isInt(v, 0, 39)) return null; out[k] = v; break;
      case 'pid': if (typeof v !== 'string' || !PID_RE.test(v)) return null; out[k] = v; break;
      case 'bool': if (typeof v !== 'boolean') return null; out[k] = v; break;
      case 'unit': if (typeof v === 'number' && isFinite(v)) out[k] = Math.max(0, Math.min(1, Math.round(v * 1000) / 1000)); break;   // optional
      case 'signed': if (typeof v === 'number' && isFinite(v)) out[k] = Math.max(-1, Math.min(1, Math.round(v * 1000) / 1000)) || 0; break;
      case 'bills':                                                                                   // optional: 7 bill counts
        if (v === undefined || v === null) break;
        if (!Array.isArray(v) || v.length !== 7) return null;
        for (var bi = 0; bi < 7; bi++) if (!isInt(v[bi], 0, 100000)) return null;
        out[k] = v.slice(); break;
      case 'offer': v = cleanOffer(v); if (!v) return null; out[k] = v; break;
      case 'reason':
        if (v !== undefined && v !== null) { if (v !== 'manual' && v !== 'time' && v !== 'rounds') return null; out[k] = v; }
        break;
    }
  }
  return out;
}

module.exports = {
  CODE_ALPHA: CODE_ALPHA, NAME_MAX: NAME_MAX, SAY_MAX: SAY_MAX,
  isObj: isObj, isInt: isInt, cleanText: cleanText,
  normalizeCode: normalizeCode, newCode: newCode,
  validCid: validCid, validSecret: validSecret, newCid: newCid, newSecret: newSecret,
  hashSecret: hashSecret, secretMatches: secretMatches,
  sanitizeProfile: sanitizeProfile, sanitizeRules: sanitizeRules, sanitizeAction: sanitizeAction
};
