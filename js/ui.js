/* CHI.UI — the game's whole user interface (title text always comes from CHI.DATA.TITLE)
   Every pixel and every click. Reads CHI.DATA and the read-only CHI.Engine helpers.
   Never calls Engine.applyAction: user intent leaves through handlers.onAction(pid, action).
   All dynamic text (player names come from network peers) is written with textContent;
   innerHTML is used only for static, hand-drawn SVG markup defined in this file. */
(function (root) {
  'use strict';
  var CHI = root.CHI = root.CHI || {};
  var UI = {};
  CHI.UI = UI;
  if (typeof module !== 'undefined' && module.exports) module.exports = UI;
  var doc = root.document;
  if (!doc) return;                       // required from Node: nothing to draw

  var DATA = CHI.DATA || {};
  var SPACES = DATA.SPACES || [];
  var GROUPS = DATA.GROUPS || {};
  var RULES = DATA.RULES || {};
  var CARDS = DATA.CARDS || { chance: [], chest: [] };
  var TOKENS = DATA.TOKENS || [];
  var COLORS = DATA.COLORS || ['#e4002b'];
  var DECK_NAMES = DATA.DECK_NAMES || { chance: 'Chance', chest: 'Chest' };
  var GROUP_ORDER = ['brown', 'lblue', 'pink', 'orange', 'red', 'yellow', 'green', 'dblue', 'rail', 'util'];
  var BOT_NAMES = ['Maya', 'Joe', 'Rosa', 'Dev', 'Ines', 'Walt', 'Tasha', 'Marco'];
  var INK = '#0c2233', CITY_BLUE = '#41B6E6', CITY_RED = '#E4002B';
  var ONLINE_HOST = 'chicago-opoly.vercel.app';           // where the online-capable copy of the game is served
  var LINE_COLORS = { 5: '#0c2233', 15: '#e4002b', 25: '#1d8fd6', 35: '#8a6a2f' };
  var SOFT = { Andersonville: 'Ander­son­ville', Streeterville: 'Streeter­ville', Wrigleyville: 'Wrigley­ville',
    Ravenswood: 'Ravens­wood', Community: 'Commu­nity', Millennium: 'Millen­nium', Magnificent: 'Magnif­icent' };

  // The game title lives in exactly one place: CHI.DATA.TITLE.
  function TITLE() { return String((CHI.DATA && CHI.DATA.TITLE) || ''); }
  function titleParts() {                 // 'Two Word Title' -> Two Word / Title;  'Chicago-opoly' -> Chicago- / opoly
    var t = TITLE().trim(), words = t.split(/\s+/).filter(Boolean);
    if (words.length >= 2) return { main: words.slice(0, -1).join(' '), accent: words[words.length - 1] };
    var k = t.lastIndexOf('-');
    if (k > 0 && k < t.length - 1) return { main: t.slice(0, k + 1), accent: t.slice(k + 1) };
    return { main: t, accent: '' };
  }
  try { if (TITLE()) doc.title = TITLE(); } catch (e) { /* ignore */ }

  // ------------------------------------------------------------------ DOM helpers
  function h(tag, props) {
    var el = doc.createElement(tag);
    if (props) setProps(el, props);
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function setProps(el, props) {
    for (var k in props) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
      var v = props[k];
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'html') el.innerHTML = v;                  // static markup only
      else if (k === 'style') {
        for (var s in v) {
          if (!Object.prototype.hasOwnProperty.call(v, s)) continue;
          if (s.charAt(0) === '-') el.style.setProperty(s, v[s]); else el.style[s] = v[s];
        }
      } else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  function add(el, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { for (var i = 0; i < kid.length; i++) add(el, kid[i]); return; }
    if (typeof kid === 'string' || typeof kid === 'number') el.appendChild(doc.createTextNode(String(kid)));
    else el.appendChild(kid);
  }
  function clear(el) { if (el) while (el.firstChild) el.removeChild(el.firstChild); return el; }
  function icon(name, cls) { return h('span', { class: 'ico' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', html: ICONS[name] || '' }); }
  function money(n) {
    n = Math.round(+n || 0);
    return (n < 0 ? '−$' : '$') + Math.abs(n).toLocaleString('en-US');
  }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function nextFrame() { return new Promise(function (r) { (root.requestAnimationFrame || setTimeout)(function () { r(); }); }); }
  var mqReduce = root.matchMedia ? root.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function reduced() { return !!(mqReduce && mqReduce.matches); }
  function log() { try { console.error.apply(console, ['[UI]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ } }
  function guard(label, fn) {                          // never let one bad section blank the page
    try { return fn(); } catch (e) { log(label + ' failed:', e); return undefined; }
  }
  var store = {
    get: function (k) { try { var v = root.localStorage.getItem(k); return v ? JSON.parse(v) : null; } catch (e) { return null; } },
    set: function (k, v) { try { root.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sandboxed */ } }
  };
  function soft(name) { return String(name).split(' ').map(function (w) { return SOFT[w] || w; }).join(' '); }

  // ------------------------------------------------------------------ colour helpers
  function rgb(hex) {
    var m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(hex || '').trim());
    if (!m) return [12, 34, 51];
    var s = m[1]; if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }
  function toHex(c) { return '#' + c.map(function (v) { v = Math.max(0, Math.min(255, Math.round(v))); return (v < 16 ? '0' : '') + v.toString(16); }).join(''); }
  function lum(hex) {
    var c = rgb(hex).map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrast(a, b) { var x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
  function mix(a, b, t) { var x = rgb(a), y = rgb(b); return toHex([0, 1, 2].map(function (i) { return x[i] + (y[i] - x[i]) * t; })); }
  function legible(hex, bg, min) {
    var c = hex, target = lum(bg) > 0.4 ? '#000000' : '#ffffff';
    for (var i = 0; i < 12 && contrast(c, bg) < (min || 4.5); i++) c = mix(c, target, 0.16);
    return c;
  }
  function onColor(hex) { return contrast(hex, '#ffffff') >= contrast(hex, INK) ? '#ffffff' : INK; }
  // Page theme: data-theme on <html> wins; without it the system preference applies (same rule as style.css).
  // The board itself always stays light; this only matters for text drawn on sidebar/modal surfaces.
  var mqDark = root.matchMedia ? root.matchMedia('(prefers-color-scheme: dark)') : null;
  function isDark() {
    var t = doc.documentElement.getAttribute('data-theme');
    if (t === 'dark') return true;
    if (t === 'light') return false;
    return !!(mqDark && mqDark.matches);
  }
  function nameColor(hex) { return legible(hex, isDark() ? '#0f2539' : '#ffffff'); }
  function safeColor(c) { return /^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : INK; }

  // ------------------------------------------------------------------ icons (static SVG)
  function star6(cx, cy, R, r) {
    var pts = [];
    for (var i = 0; i < 12; i++) {
      var a = Math.PI / 6 * i - Math.PI / 2, rad = i % 2 ? r : R;
      pts.push((cx + Math.cos(a) * rad).toFixed(2) + ',' + (cy + Math.sin(a) * rad).toFixed(2));
    }
    return pts.join(' ');
  }
  var S24 = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">';
  var ICONS = {
    close: S24 + '<path d="M6 6l12 12M18 6L6 18"/></svg>',
    copy: S24 + '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    check: S24 + '<path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    info: S24 + '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
    warn: S24 + '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.5v.3"/></svg>',
    help: S24 + '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.6 2.6 0 0 1 5 .9c0 1.8-2.5 2.2-2.5 4M12 17.3v.2"/></svg>',
    dice: S24 + '<rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="9" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="15" r="1.1" fill="currentColor" stroke="none"/></svg>',
    trade: S24 + '<path d="M4 8h13l-3.5-3.5M20 16H7l3.5 3.5"/></svg>',
    manage: S24 + '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
    leave: S24 + '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4"/><path d="M10 8l-4 4 4 4M6 12h10"/></svg>',
    flag: S24 + '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg>',
    chat: S24 + '<path d="M4 5h16v11H9l-5 4z"/></svg>',
    send: S24 + '<path d="M4 12l16-8-6 16-2.5-6.5z"/></svg>',
    trophy: S24 + '<path d="M8 4h8v5a4 4 0 0 1-8 0zM8 6H4.5a3.5 3.5 0 0 0 3.8 4M16 6h3.5a3.5 3.5 0 0 1-3.8 4M12 13v4M8.5 20h7M9.5 17h5"/></svg>',
    bot: S24 + '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 4v4M9 13v1M15 13v1M2.5 13v2M21.5 13v2"/></svg>',
    person: S24 + '<circle cx="12" cy="8" r="3.6"/><path d="M5 20c.8-3.8 3.7-5.6 7-5.6s6.2 1.8 7 5.6"/></svg>',
    hourglass: S24 + '<path d="M7 3h10M7 21h10M8 3c0 5 8 5 8 9s-8 4-8 9M16 3c0 5-8 5-8 9s8 4 8 9"/></svg>',
    clock: S24 + '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    rounds: S24 + '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.5v4h-4"/></svg>',
    coin: S24 + '<ellipse cx="12" cy="7" rx="7" ry="3"/><path d="M5 7v5c0 1.7 3.1 3 7 3s7-1.3 7-3V7M5 12v5c0 1.7 3.1 3 7 3s7-1.3 7-3v-5"/></svg>',
    bars: S24 + '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 4v16M15 4v16"/></svg>',
    card: S24 + '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h6M7 14h4"/></svg>',
    plus: S24 + '<path d="M12 5v14M5 12h14"/></svg>',
    minus: S24 + '<path d="M5 12h14"/></svg>',
    users: S24 + '<circle cx="9" cy="8.5" r="3.2"/><path d="M3 19c.6-3.3 3-5 6-5s5.4 1.7 6 5"/><path d="M15.5 5.6a3.2 3.2 0 0 1 0 6M17.5 14.4c1.8.6 3 2.2 3.5 4.6"/></svg>',
    house: '<svg viewBox="0 0 24 24"><path d="M3 11.5L12 4l9 7.5V20H3z" fill="currentColor"/></svg>',
    lock: S24 + '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>',
    wifi: S24 + '<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.3" r=".6" fill="currentColor"/></svg>',
    star: '<svg viewBox="0 0 24 24"><polygon points="' + star6(12, 12, 11, 4.6) + '" fill="currentColor"/></svg>',
    keyboard: S24 + '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/></svg>',
    eye: S24 + '<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
    sound: S24 + '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11"/></svg>',
    mute: S24 + '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>',
    table: S24 + '<path d="M3 10.5l4-5h10l4 5z"/><path d="M5 10.5v7M19 10.5v7M3 10.5h18"/></svg>',
    timer: S24 + '<circle cx="12" cy="13" r="7.5"/><path d="M12 9v4l2.5 1.5M9.5 2.5h5"/></svg>'
  };

  // ---------------------------------------------------------------- board glyphs (multi-colour)
  function trainGlyph(stripe) {
    return '<svg viewBox="0 0 64 44" aria-hidden="true">' +
      '<path d="M4 37h56" stroke="' + INK + '" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M10 37l7 6M24 37l-7 6M40 37l7 6M54 37l-7 6" stroke="' + INK + '" stroke-width="2" stroke-linecap="round"/>' +
      '<rect x="6" y="7" width="52" height="25" rx="5" fill="#dfe7ee" stroke="' + INK + '" stroke-width="2.4"/>' +
      '<rect x="6" y="23" width="52" height="4.5" fill="' + stripe + '"/>' +
      '<rect x="11" y="11.5" width="9" height="8" rx="1.5" fill="' + INK + '"/>' +
      '<rect x="23.5" y="11.5" width="7" height="14" rx="1" fill="#ffffff" stroke="' + INK + '" stroke-width="1.6"/>' +
      '<rect x="33.5" y="11.5" width="7" height="14" rx="1" fill="#ffffff" stroke="' + INK + '" stroke-width="1.6"/>' +
      '<rect x="44" y="11.5" width="9" height="8" rx="1.5" fill="' + INK + '"/>' +
      '<circle cx="15" cy="33.5" r="3" fill="' + INK + '"/><circle cx="49" cy="33.5" r="3" fill="' + INK + '"/>' +
      '<path d="M22 7l4-5h12l4 5" fill="none" stroke="' + INK + '" stroke-width="1.8"/></svg>';
  }
  var GLYPH = {
    bolt: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M27 3L9 27h13l-4 18 21-27H25z" fill="#f5c518" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/></svg>',
    drop: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 4C18 14 10 21 10 30a14 14 0 0 0 28 0c0-9-8-16-14-26z" fill="' + CITY_BLUE + '" stroke="' + INK + '" stroke-width="2.4"/><path d="M17 30a7 7 0 0 0 5 7" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round"/></svg>',
    gust: '<svg viewBox="0 0 64 48" aria-hidden="true" fill="none" stroke-linecap="round" stroke-linejoin="round">' +   // Chance: a question mark
      '<path d="M22 15a10 9 0 1 1 14 8c-3 2-4 4-4 8" stroke="#ffffff" stroke-width="6"/>' +
      '<circle cx="32" cy="42" r="3.6" fill="#ffffff" stroke="none"/></svg>',
    twoflat: '<svg viewBox="0 0 48 52" aria-hidden="true">' +   // Community Chest: a treasure chest
      '<path d="M7 22c0-9 7-13 17-13s17 4 17 13z" fill="#c4643d" stroke="' + INK + '" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<rect x="7" y="22" width="34" height="22" rx="2" fill="#a9512f" stroke="' + INK + '" stroke-width="2.2"/>' +
      '<path d="M7 29h34M15 10v34M33 10v34" stroke="#f5c518" stroke-width="2.4"/>' +
      '<rect x="20.5" y="25" width="7" height="9" rx="1.5" fill="#f5c518" stroke="' + INK + '" stroke-width="1.6"/></svg>',
    courthouse: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M24 4L5 14h38z" fill="' + CITY_BLUE + '" stroke="' + INK + '" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<rect x="7" y="14" width="34" height="4" fill="' + INK + '"/><path d="M11 19v17M19 19v17M29 19v17M37 19v17" stroke="' + INK + '" stroke-width="3.4"/>' +
      '<rect x="6" y="36" width="36" height="4" fill="' + INK + '"/><rect x="3" y="41" width="42" height="4" rx="1" fill="' + INK + '"/></svg>',
    ticket: '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M10 4h28v40l-4.7-3-4.6 3-4.7-3-4.7 3-4.6-3-4.7 3z" fill="#fff4c4" stroke="' + INK + '" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<rect x="14" y="9" width="20" height="6" fill="' + CITY_RED + '"/><path d="M15 21h18M15 26.5h18M15 32h11" stroke="' + INK + '" stroke-width="2.2" stroke-linecap="round"/></svg>',
    car: '<svg viewBox="0 0 72 44" aria-hidden="true"><path d="M8 30v-7l7-2 8-10h22l10 10 8 2v7z" fill="' + CITY_RED + '" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M25 13h8v8H18zM37 13h7l7 8H37z" fill="#d6f0fb" stroke="' + INK + '" stroke-width="1.8" stroke-linejoin="round"/>' +
      '<circle cx="20" cy="31" r="6" fill="' + INK + '"/><circle cx="20" cy="31" r="2.3" fill="#dfe7ee"/><circle cx="52" cy="31" r="6" fill="' + INK + '"/><circle cx="52" cy="31" r="2.3" fill="#dfe7ee"/>' +
      '<path d="M2 40h68" stroke="' + INK + '" stroke-width="2" stroke-linecap="round"/></svg>',
    chair: '<svg viewBox="0 0 40 44" aria-hidden="true" fill="none" stroke="' + INK + '" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M2 40c6-4 30-4 36 0" stroke="#bfe6f7" stroke-width="4"/><path d="M11 6l4 20M11 6h12l-2 20"/><path d="M9 26h20M12 26l-4 14M27 26l4 14M14 31h12"/></svg>',
    beacon: '<svg viewBox="0 0 56 48" aria-hidden="true"><path d="M8 13l-6-4M48 13l6-4M6 24H0M50 24h6M12 4l-3-3M44 4l3-3" stroke="' + INK + '" stroke-width="2.4" stroke-linecap="round"/>' +
      '<path d="M16 34V22a12 12 0 0 1 24 0v12z" fill="' + CITY_RED + '" stroke="' + INK + '" stroke-width="2.4"/><path d="M22 20a6 6 0 0 1 6-5" stroke="#ffffff" stroke-width="2.6" fill="none" stroke-linecap="round"/>' +
      '<rect x="10" y="34" width="36" height="8" rx="2" fill="' + INK + '"/><rect x="6" y="42" width="44" height="4" rx="1.5" fill="#1d6fd1"/></svg>',
    arrow: '<svg viewBox="0 0 120 30" preserveAspectRatio="none" aria-hidden="true"><path d="M118 10H36V2L2 15l34 13v-8h82z" fill="' + CITY_RED + '" stroke="' + INK + '" stroke-width="2" stroke-linejoin="round"/></svg>',
    redstar: '<svg viewBox="0 0 48 48" aria-hidden="true"><polygon points="' + star6(24, 24, 23, 9.4) + '" fill="' + CITY_RED + '"/></svg>'
  };

  // ---------------------------------------------------------------- tokens (original pictograms, 64x64)
  var TOKEN_ART = {
    hotdog: '<g transform="rotate(-24 32 32)">' +
      '<rect x="5" y="25" width="54" height="13" rx="6.5" fill="#c2412d" stroke="' + INK + '" stroke-width="2.4"/>' +
      '<path d="M8 33h48a6 6 0 0 1 0 12H8a6 6 0 0 1 0-12z" fill="#e6a34f" stroke="' + INK + '" stroke-width="2.4"/>' +
      '<path d="M11 30.5l4.5-3 4.5 3 4.5-3 4.5 3 4.5-3 4.5 3 4.5-3 4.5 3 4.5-3" fill="none" stroke="#ffd21f" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M14 22.5h20" stroke="' + INK + '" stroke-width="7.6" stroke-linecap="round"/><path d="M14 22.5h20" stroke="#3fae3a" stroke-width="4.2" stroke-linecap="round"/>' +
      '<circle cx="42" cy="23.5" r="3.6" fill="#e5442f" stroke="' + INK + '" stroke-width="1.8"/>' +
      '<circle cx="18" cy="40" r="1" fill="' + INK + '"/><circle cx="27" cy="41" r="1" fill="' + INK + '"/><circle cx="36" cy="40" r="1" fill="' + INK + '"/><circle cx="45" cy="41" r="1" fill="' + INK + '"/></g>',
    pizza: '<path d="M7 17Q32 3 57 17L57 24L32 61L7 24Z" fill="#d08a35" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M11 21.5Q32 10 53 21.5L32 54Z" fill="#d7362b" stroke="' + INK + '" stroke-width="1.8" stroke-linejoin="round"/>' +
      '<path d="M7 17Q32 3 57 17" fill="none" stroke="#f0bb6a" stroke-width="2.4"/>' +
      '<circle cx="24" cy="23" r="3.2" fill="#ffd76a"/><circle cx="38" cy="26" r="3.6" fill="#ffd76a"/><circle cx="31" cy="36" r="3" fill="#ffd76a"/>' +
      '<circle cx="32" cy="18.5" r="2.4" fill="#9b1f17"/><circle cx="25" cy="31" r="2" fill="#9b1f17"/><circle cx="40" cy="34" r="2" fill="#9b1f17"/><circle cx="31" cy="45" r="1.8" fill="#9b1f17"/>',
    train: '<path d="M3 51h58" stroke="' + INK + '" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M10 51l7 8M24 51l-7 8M40 51l7 8M54 51l-7 8" stroke="' + INK + '" stroke-width="2.2" stroke-linecap="round"/>' +
      '<rect x="5" y="17" width="54" height="29" rx="6" fill="#dfe7ee" stroke="' + INK + '" stroke-width="2.6"/>' +
      '<rect x="5" y="36" width="54" height="5" fill="' + CITY_RED + '"/>' +
      '<rect x="10" y="22" width="10" height="9" rx="1.6" fill="' + CITY_BLUE + '" stroke="' + INK + '" stroke-width="1.8"/>' +
      '<rect x="24" y="22" width="7.5" height="18" rx="1" fill="#ffffff" stroke="' + INK + '" stroke-width="1.8"/><rect x="32.5" y="22" width="7.5" height="18" rx="1" fill="#ffffff" stroke="' + INK + '" stroke-width="1.8"/>' +
      '<rect x="44" y="22" width="10" height="9" rx="1.6" fill="' + CITY_BLUE + '" stroke="' + INK + '" stroke-width="1.8"/>' +
      '<circle cx="15" cy="47" r="3.2" fill="' + INK + '"/><circle cx="49" cy="47" r="3.2" fill="' + INK + '"/><path d="M24 17l5-7h7l4 7" fill="none" stroke="' + INK + '" stroke-width="2"/>',
    tower: '<path d="M6 59h52" stroke="' + INK + '" stroke-width="3" stroke-linecap="round"/>' +
      '<path d="M18 58V26h6V16h7V11h8v5h5v42z" fill="' + INK + '"/>' +
      '<path d="M33 11V2M38 11V4" stroke="' + INK + '" stroke-width="2.4" stroke-linecap="round"/>' +
      '<path d="M12 58V40h6v18z" fill="#3c5a72"/><path d="M44 58V34h7v24z" fill="#3c5a72"/>' +
      '<g fill="#ffd66b"><rect x="21" y="30" width="2.4" height="3.2"/><rect x="27" y="20" width="2.4" height="3.2"/><rect x="34" y="16" width="2.4" height="3.2"/><rect x="39" y="25" width="2.4" height="3.2"/>' +
      '<rect x="27" y="36" width="2.4" height="3.2"/><rect x="34" y="42" width="2.4" height="3.2"/><rect x="21" y="48" width="2.4" height="3.2"/><rect x="39" y="50" width="2.4" height="3.2"/><rect x="34" y="29" width="2.4" height="3.2"/></g>',
    sail: '<path d="M34 6v38h22z" fill="#ffffff" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M30 12v32H10z" fill="' + CITY_BLUE + '" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M32 4v42" stroke="' + INK + '" stroke-width="2.4" stroke-linecap="round"/>' +
      '<path d="M7 46h50l-7 8H14z" fill="' + CITY_RED + '" stroke="' + INK + '" stroke-width="2.4" stroke-linejoin="round"/>' +
      '<path d="M4 60c4-3 8-3 12 0s8 3 12 0 8-3 12 0 8 3 12 0 8-3 8-1" fill="none" stroke="' + CITY_BLUE + '" stroke-width="2.6" stroke-linecap="round"/>',
    star: '<polygon points="' + star6(32, 32, 29, 12.4) + '" fill="' + CITY_RED + '" stroke="' + INK + '" stroke-width="2.2" stroke-linejoin="round"/>' +
      '<polygon points="' + star6(32, 32, 9, 4.2) + '" fill="#ffffff" opacity=".85"/>',
    bike: '<circle cx="15" cy="41" r="11" fill="none" stroke="' + INK + '" stroke-width="3"/><circle cx="49" cy="41" r="11" fill="none" stroke="' + INK + '" stroke-width="3"/>' +
      '<circle cx="15" cy="41" r="2" fill="' + INK + '"/><circle cx="49" cy="41" r="2" fill="' + INK + '"/>' +
      '<path d="M15 41l10-18h17l7 18M25 23l8 18h-18M33 41l9-18" fill="none" stroke="' + CITY_RED + '" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<path d="M20 18h10M42 23l-2-8h6" fill="none" stroke="' + INK + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>',
    gust: '<g fill="none" stroke-linecap="round"><path d="M5 22h32a9 9 0 1 0-9-9" stroke="' + INK + '" stroke-width="4.4"/>' +
      '<path d="M5 34h44a9 9 0 1 1-9 9" stroke="' + CITY_BLUE + '" stroke-width="4.4"/>' +
      '<path d="M13 46h14" stroke="' + INK + '" stroke-width="4.4"/><path d="M41 22h12" stroke="' + CITY_BLUE + '" stroke-width="4.4"/></g>'
  };
  function tokenSVG(id) {
    return '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false">' + (TOKEN_ART[id] || TOKEN_ART.star) + '</svg>';
  }
  function tokenName(id) { for (var i = 0; i < TOKENS.length; i++) if (TOKENS[i].id === id) return TOKENS[i].name; return id; }
  // a token disc in a player's colour (used everywhere outside the board too)
  function tokenDisc(tok, color, cls) {
    return h('span', { class: 'tdisc' + (cls ? ' ' + cls : ''), style: { '--pc': safeColor(color) }, 'aria-hidden': 'true', html: tokenSVG(tok) });
  }

  // ---------------------------------------------------------------- skyline scene (menu)
  function rng(seed) {
    return function () {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function sceneSVG() {
    var R = rng(1871);                       // the year the city rebuilt itself
    var o = [];
    var BASE = 788;
    o.push('<svg class="scene-svg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">');
    o.push('<defs>' +
      '<linearGradient id="skyDay" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2aa6dd"/><stop offset=".62" stop-color="#8fd4f1"/><stop offset="1" stop-color="#d9f2fb"/></linearGradient>' +
      '<linearGradient id="skyNight" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#040d18"/><stop offset=".6" stop-color="#0e2b45"/><stop offset="1" stop-color="#1f4a6b"/></linearGradient>' +
      '<linearGradient id="lakeDay" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#36b3e6"/><stop offset="1" stop-color="#1679b3"/></linearGradient>' +
      '<linearGradient id="lakeNight" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#173f5f"/><stop offset="1" stop-color="#071a2b"/></linearGradient>' +
      '</defs>');
    o.push('<rect class="sky-day" width="1600" height="900" fill="url(#skyDay)"/><rect class="sky-night" width="1600" height="900" fill="url(#skyNight)"/>');
    // night stars
    var st = [];
    for (var i = 0; i < 70; i++) st.push('<circle cx="' + (R() * 1600).toFixed(0) + '" cy="' + (R() * 620).toFixed(0) + '" r="' + (R() * 1.4 + 0.5).toFixed(1) + '"/>');
    o.push('<g class="sk-stars">' + st.join('') + '</g>');
    o.push('<circle class="sk-sun-glow" cx="985" cy="205" r="112"/><circle class="sk-sun" cx="985" cy="205" r="58"/>');
    // wind gusts (it is the Windy City, after all)
    o.push('<g class="sk-gust" transform="translate(0 190)" fill="none" stroke-linecap="round">' +
      '<path d="M90 120h260a34 34 0 1 0-34-34" stroke-width="7"/><path d="M170 160h330" stroke-width="7"/>' +
      '<path d="M720 82h300a30 30 0 1 1-30 30" stroke-width="6"/><path d="M640 120h170" stroke-width="6"/>' +
      '<path d="M1380 250h170a26 26 0 1 0-26-26" stroke-width="5"/></g>');
    o.push('<g class="sk-cloud" transform="translate(0 200)"><path d="M380 230a26 26 0 0 1 48-14 34 34 0 0 1 62 16 22 22 0 0 1 4 44H386a24 24 0 0 1-6-46z"/>' +
      '<path d="M1010 200a20 20 0 0 1 37-11 27 27 0 0 1 49 13 17 17 0 0 1 3 34h-85a19 19 0 0 1-4-36z"/></g>');
    // far + mid layers
    function layer(cls, count, x0, x1, hMin, hMax, wMin, wMax, base) {
      var s = [], x = x0;
      while (x < x1) {
        var w = wMin + R() * (wMax - wMin), hh = hMin + R() * (hMax - hMin);
        if (x + w > x1) w = x1 - x;
        if (w < 12) break;
        var top = base - hh;
        if (R() < 0.25) s.push('<rect x="' + (x + w * 0.42).toFixed(0) + '" y="' + (top - 18).toFixed(0) + '" width="3" height="20"/>');
        if (R() < 0.35) s.push('<rect x="' + (x + w * 0.15).toFixed(0) + '" y="' + (top - 10).toFixed(0) + '" width="' + (w * 0.7).toFixed(0) + '" height="12"/>');
        s.push('<rect x="' + x.toFixed(0) + '" y="' + top.toFixed(0) + '" width="' + (w + 1).toFixed(0) + '" height="' + (hh + 30).toFixed(0) + '"/>');
        x += w + (R() < 0.3 ? 4 + R() * 10 : 0);
      }
      return '<g class="' + cls + '">' + s.join('') + '</g>';
    }
    o.push(layer('sk-far', 0, 0, 1150, 70, 210, 28, 64, BASE - 6));
    o.push(layer('sk-mid', 0, 20, 1140, 60, 250, 34, 70, BASE - 2));
    // front layer: hand-placed silhouettes
    var F = [], W = [];
    function win(x, y, w, hh, step) {
      for (var yy = y + 8; yy < y + hh - 6; yy += 11) {
        for (var xx = x + 5; xx < x + w - 6; xx += step || 8) {
          var r = R();
          if (r < 0.09) W.push('<rect class="w" x="' + xx.toFixed(0) + '" y="' + yy.toFixed(0) + '" width="3.4" height="5"/>');
          else if (r < 0.36) W.push('<rect class="w n" x="' + xx.toFixed(0) + '" y="' + yy.toFixed(0) + '" width="3.4" height="5"/>');
        }
      }
    }
    function rect(x, w, hh) { F.push('<rect x="' + x + '" y="' + (BASE - hh) + '" width="' + w + '" height="' + (hh + 40) + '"/>'); win(x, BASE - hh, w, hh); }
    rect(30, 58, 118); rect(92, 40, 168);
    // art-deco stepped tower
    F.push('<path d="M140 ' + (BASE + 40) + 'V' + (BASE - 150) + 'h10v-16h10v-14h22v14h10v16h10V' + (BASE + 40) + 'z"/>');
    F.push('<rect x="169" y="' + (BASE - 206) + '' + '" width="4" height="28"/>'); win(140, BASE - 150, 62, 150);
    rect(206, 44, 196); F.push('<rect x="226" y="' + (BASE - 236) + '" width="4" height="42"/>');
    rect(254, 62, 150); rect(318, 34, 116);
    // the big black stepped tower with two antennas
    F.push('<path d="M356 ' + (BASE + 40) + 'V' + (BASE - 218) + 'h16v-64h28v-58h22v58h20v64h8V' + (BASE + 40) + 'z"/>');
    F.push('<rect x="380" y="' + (BASE - 404) + '" width="4" height="66"/><rect x="408" y="' + (BASE - 392) + '" width="4" height="54"/>');
    win(356, BASE - 218, 94, 218); win(372, BASE - 282, 70, 64); win(400, BASE - 340, 22, 58);
    rect(454, 50, 236);
    // slim ribbed tower
    F.push('<rect x="508" y="' + (BASE - 300) + '" width="54" height="340"/>'); win(508, BASE - 300, 54, 300, 7);
    // slanted-top tower with a notch
    F.push('<path d="M568 ' + (BASE + 40) + 'V' + (BASE - 196) + 'L632 ' + (BASE - 248) + 'V' + (BASE + 40) + 'z"/>');
    F.push('<path class="sk-cut" d="M600 ' + (BASE - 222) + 'l12 14" stroke-width="3"/>'); win(568, BASE - 196, 64, 196);
    // twin corncob towers by the river
    [640, 678].forEach(function (cx) {
      F.push('<path d="M' + cx + ' ' + (BASE + 40) + 'V' + (BASE - 160) + 'a16 9 0 0 1 32 0V' + (BASE + 40) + 'z"/>');
      for (var yy = BASE - 150; yy < BASE - 40; yy += 9) F.push('<path class="sk-scallop" d="M' + (cx + 2) + ' ' + yy + 'q7 5 14 0q7 5 14 0"/>');
    });
    rect(714, 64, 186);
    // tapered tower with x-bracing and twin masts
    F.push('<path d="M786 ' + (BASE + 40) + 'L798 ' + (BASE - 316) + 'H846L858 ' + (BASE + 40) + 'z"/>');
    F.push('<rect x="808" y="' + (BASE - 386) + '" width="4" height="72"/><rect x="832" y="' + (BASE - 386) + '" width="4" height="72"/>');
    F.push('<path class="sk-cut" d="M797 ' + (BASE - 20) + 'L847 ' + (BASE - 100) + 'M847 ' + (BASE - 20) + 'L797 ' + (BASE - 100) + 'M799 ' + (BASE - 100) + 'L845 ' + (BASE - 180) + 'M845 ' + (BASE - 100) + 'L799 ' + (BASE - 180) + 'M801 ' + (BASE - 180) + 'L843 ' + (BASE - 260) + 'M843 ' + (BASE - 180) + 'L801 ' + (BASE - 260) + '" stroke-width="2.2"/>');
    // clock tower
    F.push('<path d="M866 ' + (BASE + 40) + 'V' + (BASE - 176) + 'h16v-34h8l6-26 6 26h8v34h16V' + (BASE + 40) + 'z"/>');
    F.push('<circle class="sk-clock" cx="896" cy="' + (BASE - 190) + '" r="7"/>'); win(866, BASE - 176, 60, 176);
    rect(932, 70, 140); rect(1006, 42, 206); F.push('<rect x="1025" y="' + (BASE - 246) + '" width="4" height="42"/>');
    rect(1052, 78, 112);
    // water tower (castle) in the foreground
    F.push('<path d="M226 ' + (BASE + 40) + 'V' + (BASE - 40) + 'h6v-10h6v10h6v-10h6v10h6V' + (BASE + 40) + 'z" class="sk-castle"/>');
    o.push('<g class="sk-front">' + F.join('') + '</g>');
    o.push('<g class="sk-win">' + W.join('') + '</g>');
    // lake
    o.push('<rect class="lake-day" x="1150" y="' + (BASE - 64) + '" width="480" height="300" fill="url(#lakeDay)"/><rect class="lake-night" x="1150" y="' + (BASE - 64) + '" width="480" height="300" fill="url(#lakeNight)"/>');
    var waves = [];
    for (var wy = BASE - 44; wy < 900; wy += 22) {
      for (var wx = 1140 + (wy % 44 ? 0 : 30); wx < 1600; wx += 90) waves.push('<path d="M' + wx + ' ' + wy + 'q10 -6 20 0t20 0"/>');
    }
    o.push('<g class="sk-waves" fill="none" stroke-width="2.4" stroke-linecap="round">' + waves.join('') + '</g>');
    // pier + wheel
    o.push('<g class="sk-pier"><rect x="1150" y="' + (BASE - 22) + '" width="290" height="8"/><rect x="1180" y="' + (BASE - 48) + '" width="70" height="28"/><rect x="1380" y="' + (BASE - 40) + '" width="50" height="20"/>' +
      '<path d="M1300 ' + (BASE - 22) + 'l-26-74M1300 ' + (BASE - 22) + 'l26-74" stroke-width="5" fill="none"/></g>');
    var spokes = [], cars = [];
    for (var k = 0; k < 12; k++) {
      var a = Math.PI * 2 / 12 * k, ex = 1300 + Math.cos(a) * 64, ey = (BASE - 108) + Math.sin(a) * 64;
      spokes.push('M1300 ' + (BASE - 108) + 'L' + ex.toFixed(1) + ' ' + ey.toFixed(1));
      cars.push('<rect x="' + (ex - 5).toFixed(1) + '" y="' + (ey - 2).toFixed(1) + '" width="10" height="9" rx="2"/>');
    }
    o.push('<g class="sk-wheel"><circle cx="1300" cy="' + (BASE - 108) + '" r="64" fill="none" stroke-width="4"/><circle cx="1300" cy="' + (BASE - 108) + '" r="40" fill="none" stroke-width="1.6"/>' +
      '<path d="' + spokes.join('') + '" stroke-width="1.8"/>' + '<g class="sk-cars">' + cars.join('') + '</g><circle cx="1300" cy="' + (BASE - 108) + '" r="6"/></g>');
    // sailboats
    function boat(x, y, s) {
      return '<g class="sk-boat" transform="translate(' + x + ' ' + y + ') scale(' + s + ')"><path class="sail" d="M0-46V0h30z"/><path class="sail2" d="M-4-38V0h-20z"/><path class="hull" d="M-28 2h62l-8 9h-46z"/></g>';
    }
    o.push(boat(1500, BASE + 30, 1) + boat(1405, BASE + 86, 0.75));
    // river with bascule bridges, then the riverwalk
    o.push('<rect class="sk-river" x="0" y="' + (BASE + 12) + '" width="1130" height="44"/>');
    var rl = [];
    for (var rx = 30; rx < 1100; rx += 120) rl.push('<path d="M' + rx + ' ' + (BASE + 28 + (rx % 240 ? 0 : 12)) + 'h46"/>');
    o.push('<g class="sk-river-lines" fill="none" stroke-width="2.4" stroke-linecap="round">' + rl.join('') + '</g>');
    [300, 760].forEach(function (bx) {
      o.push('<g class="sk-bridge"><rect x="' + bx + '" y="' + (BASE + 6) + '" width="120" height="9"/><rect x="' + (bx - 8) + '" y="' + (BASE - 16) + '" width="18" height="34"/><rect x="' + (bx + 110) + '" y="' + (BASE - 16) + '" width="18" height="34"/>' +
        '<path d="M' + (bx + 10) + ' ' + (BASE + 15) + 'q50 22 100 0" fill="none" stroke-width="3"/></g>');
    });
    o.push('<rect class="sk-bank" x="0" y="' + (BASE + 56) + '" width="1600" height="120"/>');
    var lamps = [];
    for (var lx = 60; lx < 1560; lx += 140) lamps.push('<rect x="' + lx + '" y="' + (BASE + 40) + '" width="3" height="18"/><circle class="lamp" cx="' + (lx + 1.5) + '" cy="' + (BASE + 39) + '" r="4"/>');
    o.push('<g class="sk-lamps">' + lamps.join('') + '</g>');
    o.push('</svg>');
    return o.join('');
  }

  // ================================================================== SOUND (synthesized WebAudio, no files)
  // The AudioContext is only created or resumed inside user-gesture handlers (pointerdown / keydown / the
  // mute toggle). Every call is wrapped: missing or blocked audio silently does nothing.
  var SFX = (function () {
    var ac = null, out = null, noiseBuf = null, lastAt = {};
    var muted = store.get('wct.mute') === true;
    function AC() { return root.AudioContext || root.webkitAudioContext || null; }
    function unlock() {
      if (muted || !AC()) return;
      try {
        if (!ac) {
          var C = AC();
          ac = new C();
          out = ac.createGain();
          out.gain.value = 0.24;                        // modest master volume
          var comp = ac.createDynamicsCompressor ? ac.createDynamicsCompressor() : null;
          if (comp) { out.connect(comp); comp.connect(ac.destination); } else out.connect(ac.destination);
        }
        if (ac.state === 'suspended' && ac.resume) { var pr = ac.resume(); if (pr && pr.catch) pr.catch(function () { /* blocked */ }); }
      } catch (e) { ac = null; out = null; }
    }
    function live() { return !muted && !!ac && !!out && ac.state === 'running'; }
    function env(g, t, a, peak, d) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + a);
      g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    }
    function tone(type, f0, t, a, d, peak, f1, dest) {
      var o = ac.createOscillator(), g = ac.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f0, t);
      if (f1) o.frequency.exponentialRampToValueAtTime(f1, t + a + d);
      env(g, t, a, peak, d);
      o.connect(g); g.connect(dest || out);
      o.start(t); o.stop(t + a + d + 0.05);
    }
    function noise(t, d, peak, type, freq, q, dest) {
      if (!noiseBuf) {
        noiseBuf = ac.createBuffer(1, Math.floor(ac.sampleRate * 0.6), ac.sampleRate);
        var ch = noiseBuf.getChannelData(0);
        for (var i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
      }
      var src = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
      src.buffer = noiseBuf;
      f.type = type || 'bandpass'; f.frequency.setValueAtTime(freq || 2000, t); f.Q.value = q || 1;
      env(g, t, 0.003, peak, d);
      src.connect(f); f.connect(g); g.connect(dest || out);
      src.start(t, Math.random() * 0.35); src.stop(t + d + 0.06);
      return f;
    }
    var FX = {
      dice: function (t) {                                // rattle in the cup, then two clacks on the table
        for (var i = 0; i < 8; i++) {
          var at = t + i * 0.052 + Math.random() * 0.025, k = 1 - i / 10;
          noise(at, 0.03, 0.42 * k, 'bandpass', 2300 + Math.random() * 2000, 2.4);
          tone('triangle', 800 + Math.random() * 700, at, 0.002, 0.025, 0.05 * k);
        }
        noise(t + 0.5, 0.05, 0.34, 'bandpass', 1700, 3); tone('triangle', 420, t + 0.5, 0.002, 0.05, 0.08, 300);
        noise(t + 0.57, 0.04, 0.22, 'bandpass', 2100, 3);
      },
      rattle: function (t) {                              // dice knocking together in a cupped hand
        for (var i = 0; i < 4; i++) {
          var at = t + i * 0.045 + Math.random() * 0.02, k = 0.8 - i * 0.12;
          noise(at, 0.025, 0.3 * k, 'bandpass', 2400 + Math.random() * 1800, 2.6);
          tone('triangle', 900 + Math.random() * 600, at, 0.002, 0.02, 0.035 * k);
        }
      },
      clack: function (t) { noise(t, 0.05, 0.36, 'bandpass', 1700, 3); tone('triangle', 420, t, 0.002, 0.05, 0.09, 300); noise(t + 0.09, 0.03, 0.16, 'bandpass', 2300, 3); },
      clack2: function (t) { noise(t, 0.04, 0.24, 'bandpass', 2100, 3); tone('triangle', 470, t, 0.002, 0.04, 0.06, 330); noise(t + 0.12, 0.025, 0.1, 'bandpass', 2600, 3); },
      bill: function (t) { noise(t, 0.09, 0.07, 'highpass', 2600, 0.7); noise(t + 0.05, 0.07, 0.05, 'bandpass', 4200, 1.2); },
      cashIn: function (t) { tone('triangle', 1046.5, t, 0.004, 0.08, 0.2); tone('triangle', 1568, t + 0.07, 0.004, 0.24, 0.18); tone('sine', 3136, t + 0.07, 0.002, 0.14, 0.04); },
      cashOut: function (t) { tone('triangle', 784, t, 0.004, 0.08, 0.16); tone('triangle', 523.25, t + 0.08, 0.004, 0.2, 0.14); },
      card: function (t) {
        var f = noise(t, 0.13, 0.26, 'highpass', 900, 0.7);
        f.frequency.exponentialRampToValueAtTime(5600, t + 0.13);
        tone('sine', 520, t + 0.07, 0.005, 0.09, 0.04, 900);
      },
      jail: function (t) {                                // iron door: inharmonic partials + thud
        [196, 311, 467, 683, 941].forEach(function (f, k) { tone(k % 2 ? 'square' : 'triangle', f, t, 0.002, 0.36 - k * 0.045, 0.075 - k * 0.011); });
        noise(t, 0.07, 0.3, 'bandpass', 900, 1.2);
        tone('triangle', 140, t + 0.15, 0.002, 0.3, 0.12, 110);
      },
      build: function (t) { for (var k = 0; k < 2; k++) { var at = t + k * 0.15; tone('sine', 200, at, 0.002, 0.09, 0.3, 70); noise(at, 0.028, 0.26, 'bandpass', 3200, 2); } },
      gavel: function (t) { for (var k = 0; k < 2; k++) { var at = t + k * 0.17; tone('triangle', 330, at, 0.002, 0.07, 0.28, 170); noise(at, 0.04, 0.32, 'bandpass', 1300, 4); } },
      fanfare: function (t) {
        [523.25, 659.25, 783.99, 1046.5].forEach(function (f, k) {
          var at = t + k * 0.13, d = k === 3 ? 0.75 : 0.14;
          tone('triangle', f, at, 0.01, d, 0.18); tone('square', f / 2, at, 0.01, d, 0.03);
        });
      },
      hop: function (t, v) {                              // each player's token has its own little step
        var k = (v || 0) % 6, f = [1350, 1120, 1580, 980, 1760, 1240][k] + Math.random() * 120;
        tone(['sine', 'triangle', 'sine', 'triangle', 'sine', 'square'][k], f, t, 0.002, 0.035, k === 5 ? 0.025 : 0.06);
        if (k % 2) noise(t, 0.02, 0.05, 'bandpass', f * 2, 3);
      },
      land: function (t) { tone('sine', 190, t, 0.002, 0.09, 0.16, 110); noise(t, 0.03, 0.1, 'lowpass', 700, 0.8); },
      register: function (t) {                            // rent changing hands: the till rings
        noise(t, 0.05, 0.2, 'bandpass', 3000, 2);
        tone('triangle', 2093, t + 0.06, 0.002, 0.35, 0.12); tone('sine', 2637, t + 0.06, 0.002, 0.45, 0.07); tone('sine', 4186, t + 0.08, 0.002, 0.2, 0.03);
      },
      sad: function (t) { [392, 370, 349.2, 329.6].forEach(function (f, k) { var d = k === 3 ? 0.8 : 0.26; tone('sawtooth', f / 2, t + k * 0.3, 0.02, d, 0.05, k === 3 ? f / 2.2 : 0); tone('triangle', f, t + k * 0.3, 0.02, d, 0.06); }); },
      whoosh: function (t) { var f = noise(t, 0.28, 0.12, 'bandpass', 400, 1.4); f.frequency.exponentialRampToValueAtTime(2600, t + 0.28); },
      stamp: function (t) { noise(t, 0.07, 0.34, 'lowpass', 900, 0.8); tone('sine', 170, t, 0.002, 0.13, 0.24, 85); noise(t + 0.012, 0.03, 0.12, 'bandpass', 2600, 2); },
      rise: function (t) { var o = noise(t, 0.5, 0.05, 'bandpass', 500, 2.5); o.frequency.exponentialRampToValueAtTime(1800, t + 0.5); tone('sine', 392, t + 0.05, 0.08, 0.35, 0.05, 523.25); },
      topout: function (t) { [783.99, 987.77, 1174.66, 1567.98].forEach(function (f, k) { tone('sine', f, t + k * 0.07, 0.004, 0.5 - k * 0.06, 0.09); }); tone('triangle', 196, t, 0.01, 0.3, 0.06); },
      plonk: function (t) { tone('sine', 260, t, 0.002, 0.1, 0.22, 120); tone('triangle', 660, t, 0.002, 0.05, 0.05, 420); noise(t, 0.035, 0.18, 'bandpass', 1500, 2.5); },
      blip: function (t) { tone('sine', 880, t, 0.004, 0.09, 0.12); tone('sine', 1320, t + 0.06, 0.004, 0.1, 0.08); }
    };
    function play(name, delayMs, arg) {
      if (!FX[name] || !live()) return;
      try {
        var t = ac.currentTime + 0.01 + (delayMs || 0) / 1000;
        if (lastAt[name] && t - lastAt[name] < (name === 'hop' ? 0.03 : 0.09)) return;   // de-dupe bursts
        lastAt[name] = t;
        FX[name](t, arg);
      } catch (e) { /* sound must never break the game */ }
    }

    function setMuted(m) {
      muted = !!m;
      store.set('wct.mute', muted);
      try {
        if (!muted) { unlock(); setTimeout(function () { play('blip'); }, 40); }
        if (muted && ac && ac.suspend) { var pr = ac.suspend(); if (pr && pr.catch) pr.catch(function () { /* ignore */ }); }
      } catch (e) { /* ignore */ }
    }
    return { unlock: unlock, play: play, setMuted: setMuted, muted: function () { return muted; }, supported: function () { return !!AC(); } };
  })();
  function muteButton(extra) {
    var b = h('button', { class: 'btn icon ghost mute-btn' + (extra ? ' ' + extra : ''), type: 'button',
      onclick: function () { SFX.setMuted(!SFX.muted()); syncMuteButtons(); } });
    paintMute(b);
    return b;
  }
  function paintMute(b) {
    var on = !SFX.muted();
    clear(b);
    b.appendChild(icon(on ? 'sound' : 'mute'));
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.setAttribute('aria-label', 'Sound effects');
    b.title = !SFX.supported() ? 'Sound isn’t available in this browser' : on ? 'Sound on — click to mute' : 'Sound off — click to turn on';
  }
  function syncMuteButtons() { [].forEach.call(doc.querySelectorAll('.mute-btn'), paintMute); }

  // ================================================================== UI state
  var G = {
    handlers: {}, inited: false, root: null, screen: null,
    online: 'checking', openGames: [], canResume: false,
    state: null, ctx: null, gameKey: null, busy: false, animating: false,
    queue: [], pumping: false, tokenPos: {}, cashShown: {}, cashAnim: {}, el: {}, modals: [],
    stageKind: null, stage: null, card: null, gameOverFor: null, lastLogKey: '',
    lobbyInfo: null, lobbyRules: null, setup: null, connecting: null, tick: null, chatTab: 'log', chatSeen: 0
  };
  // ------------------------------------------------------------------ read-only engine access
  // The UI only ever calls the engine's pure query helpers (never applyAction). Every call is guarded so a
  // missing or throwing helper degrades to a sensible default instead of blanking the page.
  function ENG() { return CHI.Engine || null; }
  function ecall(name, args, dflt) {
    var e = ENG(), f = e && e[name];
    if (typeof f !== 'function') return dflt;
    try { var r = f.apply(e, args); return r === undefined ? dflt : r; } catch (err) { log('Engine.' + name + ' threw', err); return dflt; }
  }
  function playerOf(st, pid) {
    var ps = (st && Array.isArray(st.players)) ? st.players : [];
    for (var i = 0; i < ps.length; i++) if (ps[i] && ps[i].id === pid) return ps[i];
    return null;
  }
  function seatOf(st, pid) { var k = -1; (st && st.players || []).some(function (p, i) { if (p.id === pid) { k = i; return true; } return false; }); return Math.max(0, k); }
  function curPlayer(st) { return (st && Array.isArray(st.players) && st.players[st.turn]) || null; }
  var NO_PROP = { owner: null, houses: 0, mortgaged: false };
  function propOf(st, idx) { return (st && st.props && st.props[idx]) || NO_PROP; }
  function mustAct(st) {
    if (!st || st.phase === 'gameOver') return null;
    var r = ecall('whoMustAct', [st], undefined);
    if (r !== undefined) return r;
    if (st.trade) return st.trade.to;
    if (st.phase === 'auction' && st.auction) return st.auction.bidders[st.auction.cur] || null;
    if (st.phase === 'debt' && st.debt) return st.debt.pid;
    var c = curPlayer(st); return c ? c.id : null;
  }
  // legal() is the most expensive query (it probes possible trades), and one render asks it several times
  // for the same immutable state, so it is memoised per state object.
  var legalMemo = typeof WeakMap === 'function' ? new WeakMap() : null;
  function legal(st, pid) {
    if (!st || !pid) return [];
    var box = legalMemo && legalMemo.get(st);
    if (box && Object.prototype.hasOwnProperty.call(box, pid)) return box[pid];
    var r = ecall('legal', [st, pid], []);
    r = Array.isArray(r) ? r : [];
    if (legalMemo) { if (!box) { box = {}; legalMemo.set(st, box); } box[pid] = r; }
    return r;
  }
  // Other players' money shows as a rough band; your own stays exact. In a shared-screen game the exact
  // figure follows whichever person is playing right now.
  function exactFor(st, pid) {
    if (!st || st.phase === 'gameOver') return true;
    if (!isCtl(pid)) return false;
    if (humansHere() <= 1 || (G.ctx && G.ctx.mode !== 'local')) return true;
    var a = mustAct(st), cur = curPlayer(st);
    var who = isCtl(a) ? a : (cur && isCtl(cur.id)) ? cur.id : G.lastHuman || null;
    if (who) G.lastHuman = who;
    return who === pid;
  }
  function roughCash(n) {
    n = Math.round(+n || 0);
    if (n < 0) return 'In debt';
    var cuts = [5000, 3000, 2000, 1500, 1000, 750, 500, 250, 100];
    for (var i = 0; i < cuts.length; i++) if (n >= cuts[i]) return (cuts[i] >= 1000 ? '$' + (cuts[i] / 1000) + 'K' : '$' + cuts[i]) + '+';
    return 'Under $100';
  }
  function roughWorth(n) {
    n = Math.round(+n || 0);
    var step = n >= 2000 ? 500 : n >= 500 ? 250 : 100, r = Math.round(n / step) * step;
    return '~' + (r >= 1000 ? '$' + (r / 1000).toFixed(r % 1000 ? 1 : 0).replace(/\.0$/, '') + 'K' : '$' + r);
  }
  function cashTxt(st, p) { return exactFor(st, p.id) ? money(p.cash) : roughCash(p.cash); }
  function worthTxt(st, p) { var w = netWorth(st, p.id); return exactFor(st, p.id) ? money(w) : roughWorth(w); }
  function netWorth(st, pid) {
    var r = ecall('netWorth', [st, pid], null);
    if (typeof r === 'number') return r;
    var p = playerOf(st, pid); if (!p) return 0;
    var w = p.cash || 0;
    (DATA.OWNABLE || []).forEach(function (i) {
      var pr = propOf(st, i), s = SPACES[i]; if (pr.owner !== pid || !s) return;
      w += pr.mortgaged ? s.price / 2 : s.price;
      w += (pr.houses || 0) * (((GROUPS[s.group] || {}).houseCost) || 0);
    });
    return w;
  }

  function H(name) { var f = G.handlers && G.handlers[name]; return typeof f === 'function' ? f : null; }
  function fire(name) {
    var f = H(name), args = [].slice.call(arguments, 1);
    if (!f) { toast('That is not available right now.', 'error'); return false; }
    try { f.apply(null, args); return true; } catch (e) { log('handler ' + name + ' threw', e); toast('Something went wrong. Please try again.', 'error'); return false; }
  }
  function defaultRules() { return { freeParking: false, roundLimit: 0, timeLimitMin: 0 }; }
  function cleanRules(r) {
    r = r || {};
    return { freeParking: !!r.freeParking, roundLimit: Math.max(0, parseInt(r.roundLimit, 10) || 0), timeLimitMin: Math.max(0, parseInt(r.timeLimitMin, 10) || 0) };
  }

  function ensureRoot() {
    if (G.root) return;
    G.root = doc.getElementById('app');
    if (!G.root) { G.root = h('div', { id: 'app' }); doc.body.appendChild(G.root); }
    G.root.className = 'app';
    clear(G.root);
    G.connBanner = h('div', { class: 'conn-banner', role: 'status', hidden: true });
    G.modalRoot = h('div', { class: 'modal-root' });
    G.toastBox = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    G.tip = h('div', { class: 'tip', 'aria-hidden': 'true' });
    [G.connBanner, G.modalRoot, G.toastBox, G.tip].forEach(function (n) { doc.body.appendChild(n); });
    doc.addEventListener('keydown', onKey);
    doc.addEventListener('keydown', walkKey, true);
    doc.addEventListener('click', walkClick, true);
    doc.addEventListener('keyup', function (e) { if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Enter') { if (G.shake && G.shake.src === 'key') e.preventDefault(); throwHeld('key'); } });
    doc.addEventListener('pointerup', function () { throwHeld('pointer'); }, true);
    doc.addEventListener('pointermove', function (e) {
      var s = G.shake;
      if (s && !s.released && s.src === 'pointer' && s.x0 !== null && !s.keySpin) s.spin = Math.max(-1, Math.min(1, Math.round((e.clientX - s.x0) / 90 * 10) / 10));
    }, true);
    doc.addEventListener('pointercancel', function () { throwHeld('pointer'); }, true);
    root.addEventListener('blur', function () { throwHeld('key'); throwHeld('pointer'); });
    applyView();
    doc.addEventListener('pointerdown', SFX.unlock, true);          // audio may only start from a user gesture
    doc.addEventListener('keydown', SFX.unlock, true);
    var diceTimer = null;
    root.addEventListener('resize', function () {
      hideTip(); fitNamesSoon(150);
      if (diceTimer) clearTimeout(diceTimer);
      diceTimer = setTimeout(function () { if (G.screen === 'game' && !G.animating) guard('dice-resize', placeDiceStatic); }, 200);
    });
    try { if (doc.fonts && doc.fonts.addEventListener) doc.fonts.addEventListener('loadingdone', function () { fitNamesSoon(50); }); } catch (e) { /* ignore */ }
    var onTheme = function () { if (G.screen === 'game' && G.state) guard('theme', function () { G.lastLogKey = ''; renderSidebar(G.state, G.ctx); }); };
    if (root.MutationObserver) new root.MutationObserver(onTheme).observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    if (mqDark) { try { mqDark.addEventListener('change', onTheme); } catch (e) { try { mqDark.addListener(onTheme); } catch (e2) { /* ignore */ } } }
  }
  function setScreen(name, el) {
    closeAllModals(); hideTip(); setHostGone(false);
    if (name !== 'game') leaveGameScreen();
    clear(G.root);
    G.root.appendChild(el);
    G.screen = name;
    doc.documentElement.setAttribute('data-screen', name);
    try { root.scrollTo(0, 0); } catch (e) { /* ignore */ }
  }
  function screenHead(title, onBack, extra) {
    return h('header', { class: 'screen-head' },
      onBack ? h('button', { class: 'btn ghost back', type: 'button', onclick: onBack }, h('span', { class: 'ico flip', 'aria-hidden': 'true', html: S24 + '<path d="M15 5l-7 7 7 7"/></svg>' }), 'Back') : null,
      h('h1', { class: 'screen-title', text: title }), extra || null);
  }

  // ================================================================== MENU
  function showMenu(opts) {
    ensureRoot();
    opts = opts || {};
    G.canResume = !!opts.canResume;
    G.resume = (opts.resume && typeof opts.resume === 'object') ? opts.resume : null;
    if (opts.online) G.online = opts.online;
    if (Array.isArray(opts.openGames)) G.openGames = opts.openGames;
    G.connecting = null;
    setScreen('menu', buildMenu());
    updateOnlineUI();
    renderOpenGames();
  }
  function logoNode(cls) {
    var tp = titleParts();
    return h('h1', { class: 'logo' + (cls ? ' ' + cls : ''), 'aria-label': TITLE() },
      h('span', { class: 'logo-main', 'aria-hidden': 'true', text: tp.main }),
      tp.accent ? h('span', { class: 'logo-accent', 'aria-hidden': 'true' }, h('span', { text: tp.accent })) : null);
  }
  function starRow(n) {
    var s = '';
    for (var i = 0; i < n; i++) s += '<svg viewBox="0 0 48 48"><polygon points="' + star6(24, 24, 23, 9.4) + '"/></svg>';
    return h('div', { class: 'star-row', 'aria-hidden': 'true', html: s });
  }
  function buildMenu() {
    var scr = h('section', { class: 'screen menu-screen' });
    scr.appendChild(h('div', { class: 'scene', html: sceneSVG() }));
    var brand = h('div', { class: 'menu-brand' }, starRow(4), logoNode(),
      h('p', { class: 'tagline', text: 'Buy the blocks. Ride the L. Build the skyline.' }),
      h('p', { class: 'tagline sub', text: 'The classic property-trading board game, played across Chicago’s neighborhoods — with friends on this screen, online, or against the computer.' }));
    var card = h('nav', { class: 'menu-card', 'aria-label': 'Main menu' });
    card.appendChild(h('button', { class: 'btn primary xl', type: 'button', onclick: openSetup }, icon('users'), 'New local game'));
    if (G.canResume) {
      var rl = G.resume && G.resume.label ? String(G.resume.label) : '';
      card.appendChild(h('button', { class: 'btn secondary xl resume-btn', type: 'button', onclick: function () { fire('onResume'); } }, icon('rounds'),
        h('span', { class: 'btn-stack' }, h('span', { text: 'Resume saved game' }), rl ? h('span', { class: 'btn-sub', text: rl }) : null)));
    }
    card.appendChild(h('div', { class: 'menu-sep' }, h('span', { text: 'Play online' })));
    G.el.hostBtn = h('button', { class: 'btn secondary xl', type: 'button', onclick: function () { openProfile('host'); } }, icon('wifi'), 'Host online game');
    card.appendChild(G.el.hostBtn);
    G.el.joinInput = h('input', { class: 'input code-input', type: 'text', maxlength: '8', placeholder: 'Room code', 'aria-label': 'Room code to join', autocomplete: 'off', spellcheck: 'false',
      oninput: function (e) { var v = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); if (v !== e.target.value) e.target.value = v; updateOnlineUI(); },
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); joinFromInput(); } } });
    G.el.joinBtn = h('button', { class: 'btn secondary', type: 'button', onclick: joinFromInput }, 'Join');
    card.appendChild(h('div', { class: 'join-row' }, G.el.joinInput, G.el.joinBtn));
    G.el.onlineNote = h('p', { class: 'online-note', role: 'status' });
    card.appendChild(G.el.onlineNote);
    G.el.openList = h('div', { class: 'open-games' });
    card.appendChild(G.el.openList);
    card.appendChild(h('div', { class: 'menu-foot' },
      h('button', { class: 'btn ghost', type: 'button', onclick: showHowTo }, icon('help'), 'How to play'), muteButton()));
    scr.appendChild(h('div', { class: 'menu-wrap' }, brand, card));
    return scr;
  }
  function joinFromInput() {
    if (G.online !== 'available') return;
    var code = (G.el.joinInput && G.el.joinInput.value || '').trim().toUpperCase();
    if (code.length < 4) { toast('Enter the room code your host shared.', 'info'); if (G.el.joinInput) G.el.joinInput.focus(); return; }
    openProfile('join', code);
  }
  function updateOnlineUI() {
    if (G.screen !== 'menu' || !G.el.hostBtn) return;
    var st = G.online, ok = st === 'available';
    G.el.hostBtn.disabled = !ok;
    G.el.joinInput.disabled = !ok;
    var code = (G.el.joinInput.value || '').trim();
    G.el.joinBtn.disabled = !ok || code.length < 4;
    var note = G.el.onlineNote;
    clear(note);
    note.className = 'online-note ' + st;
    if (st === 'unavailable') {
      note.appendChild(icon('lock'));
      note.appendChild(h('span', null, 'Online play isn’t available on this copy of the game — play it at ',
        h('a', { href: 'https://' + ONLINE_HOST, target: '_blank', rel: 'noopener noreferrer', text: ONLINE_HOST }), '.'));
    }
    else if (st === 'checking') { note.appendChild(h('span', { class: 'spinner', 'aria-hidden': 'true' })); note.appendChild(h('span', { text: 'Connecting to the game server…' })); }
    else note.appendChild(h('span', { text: 'Host a room and share its code, or join a friend’s game.' }));
  }
  function renderOpenGames() {
    var box = G.el.openList;
    if (G.screen !== 'menu' || !box) return;
    clear(box);
    var list = (G.openGames || []).filter(function (g) { return g && g.code; });
    if (G.online !== 'available') return;
    box.appendChild(h('h2', { class: 'mini-h', text: list.length ? 'Open games' : 'No open games right now' }));
    if (!list.length) return;
    var ul = h('ul', { class: 'og-list' });
    list.slice(0, 6).forEach(function (g) {
      var full = (+g.seats || 0) >= (+g.max || 6);
      ul.appendChild(h('li', { class: 'og' },
        h('span', { class: 'og-host' }, h('b', { text: String(g.hostName || 'Someone') }), h('span', { class: 'og-sub', text: '’s table · ' + (+g.seats || 0) + '/' + (+g.max || 6) + ' seats' })),
        h('span', { class: 'og-code', text: String(g.code) }),
        h('button', { class: 'btn secondary sm', type: 'button', disabled: full, 'aria-label': 'Join ' + String(g.hostName || '') + '’s game', onclick: function () { openProfile('join', String(g.code)); } }, full ? 'Full' : 'Join')));
    });
    box.appendChild(ul);
  }

  // ================================================================== shared pickers
  function tokenPicker(current, taken, onPick, label) {
    var row = h('div', { class: 'tok-pick', role: 'radiogroup', 'aria-label': label || 'Token' });
    TOKENS.forEach(function (t) {
      var used = taken.indexOf(t.id) >= 0 && t.id !== current;
      row.appendChild(h('button', { class: 'tok-opt' + (t.id === current ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': t.id === current ? 'true' : 'false',
        'aria-label': t.name + (used ? ' (taken)' : ''), title: t.name + (used ? ' — taken' : ''), disabled: used, 'data-fk': 'tok-' + t.id,
        onclick: function () { onPick(t.id); } }, h('span', { class: 'tok-art', html: tokenSVG(t.id) })));
    });
    return row;
  }
  var COLOR_NAMES = { '#e4002b': 'Red', '#1d6fd1': 'Blue', '#1f9d55': 'Green', '#f08a24': 'Orange', '#8e44ad': 'Violet', '#111111': 'Black' };
  function colorPicker(current, taken, onPick, label) {
    var row = h('div', { class: 'col-pick', role: 'radiogroup', 'aria-label': label || 'Colour' });
    COLORS.forEach(function (c) {
      var used = taken.indexOf(c) >= 0 && c !== current, nm = COLOR_NAMES[c.toLowerCase()] || c;
      row.appendChild(h('button', { class: 'col-opt' + (c === current ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': c === current ? 'true' : 'false',
        'aria-label': nm + (used ? ' (taken)' : ''), title: nm + (used ? ' — taken' : ''), disabled: used, style: { '--sw': c }, 'data-fk': 'col-' + c,
        onclick: function () { onPick(c); } }));
    });
    return row;
  }
  function segmented(options, value, onPick, label, readOnly) {
    var row = h('div', { class: 'seg' + (readOnly ? ' ro' : ''), role: 'radiogroup', 'aria-label': label });
    options.forEach(function (o) {
      row.appendChild(h('button', { class: 'seg-opt' + (o.v === value ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': o.v === value ? 'true' : 'false',
        disabled: readOnly && o.v !== value, 'aria-disabled': readOnly ? 'true' : null, 'data-fk': label + '-' + o.v,
        onclick: function () { if (!readOnly) onPick(o.v); } }, o.icon ? icon(o.icon) : null, o.t));
    });
    return row;
  }
  function refocus(container, key) {
    if (!key || !container) return;
    var el = container.querySelector('[data-fk="' + key.replace(/"/g, '') + '"]');
    if (el && !el.disabled) el.focus();
  }

  // house rules editor (local setup + host lobby; read-only for guests)
  function rulesEditor(rules, onChange, readOnly) {
    rules = cleanRules(rules);
    var box = h('div', { class: 'rules' + (readOnly ? ' ro' : '') });
    function set(k, v) { var n = cleanRules(rules); n[k] = v; onChange(n); }
    var sw = h('button', { class: 'switch' + (rules.freeParking ? ' on' : ''), type: 'button', role: 'switch', 'aria-checked': rules.freeParking ? 'true' : 'false',
      'aria-label': 'Free Parking jackpot', disabled: readOnly, 'data-fk': 'rule-fp', onclick: function () { if (!readOnly) set('freeParking', !rules.freeParking); } },
      h('span', { class: 'knob' }));
    box.appendChild(h('div', { class: 'rule' },
      h('div', { class: 'rule-txt' }, h('b', { text: 'Free Parking jackpot' }), h('span', { text: 'Taxes, fines and card payments pile up on Free Parking. Land there to scoop the lot.' })),
      readOnly ? h('span', { class: 'rule-val', text: rules.freeParking ? 'On' : 'Off' }) : sw));
    box.appendChild(h('div', { class: 'rule' },
      h('div', { class: 'rule-txt' }, h('b', { text: 'Round limit' }), h('span', { text: 'After the last round, the richest player by net worth wins.' })),
      segmented([{ v: 0, t: 'Off' }, { v: 20, t: '20' }, { v: 30, t: '30' }, { v: 50, t: '50' }], rules.roundLimit, function (v) { set('roundLimit', v); }, 'Round limit', readOnly)));
    box.appendChild(h('div', { class: 'rule' },
      h('div', { class: 'rule-txt' }, h('b', { text: 'Time limit' }), h('span', { text: 'When time runs out the game ends at the next turn change.' })),
      segmented([{ v: 0, t: 'Off' }, { v: 30, t: '30 min' }, { v: 60, t: '60 min' }, { v: 90, t: '90 min' }], rules.timeLimitMin, function (v) { set('timeLimitMin', v); }, 'Time limit', readOnly)));
    return box;
  }
  function rulesSummary(rules) {
    rules = cleanRules(rules);
    var bits = [];
    if (rules.freeParking) bits.push('Free Parking jackpot');
    if (rules.roundLimit) bits.push(rules.roundLimit + ' rounds');
    if (rules.timeLimitMin) bits.push(rules.timeLimitMin + ' min');
    return bits.length ? bits.join(' · ') : 'Classic rules';
  }

  // ================================================================== LOCAL SETUP
  function loadProfile() {
    var p = store.get('wct.profile') || {};
    var tok = TOKENS.some(function (t) { return t.id === p.token; }) ? p.token : (TOKENS[0] && TOKENS[0].id);
    var col = COLORS.indexOf(p.color) >= 0 ? p.color : COLORS[0];
    return { name: typeof p.name === 'string' ? p.name.slice(0, 16) : '', token: tok, color: col };
  }
  function saveProfile(p) { store.set('wct.profile', { name: p.name, token: p.token, color: p.color }); }
  function freeToken(seats, skip) {
    var used = seats.filter(function (s, i) { return i !== skip; }).map(function (s) { return s.token; });
    for (var i = 0; i < TOKENS.length; i++) if (used.indexOf(TOKENS[i].id) < 0) return TOKENS[i].id;
    return TOKENS[0].id;
  }
  function freeColor(seats, skip) {
    var used = seats.filter(function (s, i) { return i !== skip; }).map(function (s) { return s.color; });
    for (var i = 0; i < COLORS.length; i++) if (used.indexOf(COLORS[i]) < 0) return COLORS[i];
    return COLORS[0];
  }
  function botName(seats) {
    var used = seats.map(function (s) { return (s.name || '').toLowerCase(); });
    for (var i = 0; i < BOT_NAMES.length; i++) if (used.indexOf(BOT_NAMES[i].toLowerCase()) < 0) return BOT_NAMES[i];
    return 'Bot ' + (seats.length + 1);
  }
  function openSetup() {
    var saved = store.get('wct.setup');
    if (!G.setup) {
      if (saved && Array.isArray(saved.seats) && saved.seats.length >= 2) {
        G.setup = { seats: [], rules: cleanRules(saved.rules) };
        saved.seats.slice(0, RULES.maxPlayers || 6).forEach(function (s) {
          var seat = { name: String(s.name || '').slice(0, 16), isBot: !!s.isBot, token: s.token, color: s.color };
          if (!TOKENS.some(function (t) { return t.id === seat.token; }) || G.setup.seats.some(function (o) { return o.token === seat.token; })) seat.token = freeToken(G.setup.seats.concat([seat]), G.setup.seats.length);
          if (COLORS.indexOf(seat.color) < 0 || G.setup.seats.some(function (o) { return o.color === seat.color; })) seat.color = freeColor(G.setup.seats.concat([seat]), G.setup.seats.length);
          G.setup.seats.push(seat);
        });
      } else {
        var p = loadProfile(), seats = [{ name: p.name || 'Player 1', isBot: false, token: p.token, color: p.color }];
        for (var i = 0; i < 2; i++) seats.push({ name: botName(seats), isBot: true, token: freeToken(seats.concat([{}]), seats.length), color: freeColor(seats.concat([{}]), seats.length) });
        G.setup = { seats: seats, rules: defaultRules() };
      }
    }
    setScreen('setup', buildSetup());
  }
  function buildSetup() {
    var scr = h('section', { class: 'screen setup-screen' });
    scr.appendChild(screenHead('New local game', function () { showMenu({ canResume: G.canResume, online: G.online, openGames: G.openGames }); }));
    var body = h('div', { class: 'setup-body' });
    G.el.seatGrid = h('div', { class: 'seat-grid' });
    body.appendChild(h('section', { class: 'setup-sec' }, h('h2', { class: 'sec-h', text: 'Players' }), h('p', { class: 'sec-sub', text: 'Two to six seats. Pass the mouse around for human players, or let the computer take a seat.' }), G.el.seatGrid));
    G.el.setupRules = h('div', { class: 'rules-wrap' });
    body.appendChild(h('section', { class: 'setup-sec card rules-card' }, h('h2', { class: 'sec-h', text: 'House rules' }), h('p', { class: 'sec-sub', text: 'Everything off plays the classic rules.' }), G.el.setupRules));
    scr.appendChild(body);
    G.el.setupHint = h('p', { class: 'setup-hint', role: 'status' });
    scr.appendChild(h('footer', { class: 'setup-foot' }, G.el.setupHint,
      h('button', { class: 'btn primary xl', type: 'button', onclick: startLocal }, icon('dice'), 'Start game')));
    renderSeats();
    renderSetupRules();
    return scr;
  }
  function renderSetupRules(fk) {
    clear(G.el.setupRules);
    G.el.setupRules.appendChild(rulesEditor(G.setup.rules, function (r) {
      var key = doc.activeElement && doc.activeElement.getAttribute('data-fk');
      G.setup.rules = r; renderSetupRules(key); setupHint();
    }, false));
    refocus(G.el.setupRules, fk);
  }
  function renderSeats(fk) {
    var grid = G.el.seatGrid, seats = G.setup.seats;
    clear(grid);
    seats.forEach(function (seat, i) { grid.appendChild(seatCard(seat, i)); });
    if (seats.length < (RULES.maxPlayers || 6)) {
      grid.appendChild(h('button', { class: 'seat-add', type: 'button', 'data-fk': 'add-seat', onclick: function () {
        seats.push({ name: botName(seats), isBot: true, token: freeToken(seats.concat([{}]), seats.length), color: freeColor(seats.concat([{}]), seats.length) });
        renderSeats('add-seat');
      } }, icon('plus'), h('span', { text: 'Add a seat' })));
    }
    setupHint();
    refocus(grid, fk);
  }
  function setupHint() {
    if (!G.el.setupHint || !G.setup) return;
    var seats = G.setup.seats, humans = seats.filter(function (s) { return !s.isBot; }).length;
    G.el.setupHint.textContent = seats.length + ' players · ' + (humans ? plural(humans, 'human') : 'computer only — sit back and watch') + ' · ' + rulesSummary(G.setup.rules);
  }
  function seatCard(seat, i) {
    var seats = G.setup.seats;
    var takenT = seats.filter(function (s, j) { return j !== i; }).map(function (s) { return s.token; });
    var takenC = seats.filter(function (s, j) { return j !== i; }).map(function (s) { return s.color; });
    var card = h('div', { class: 'seat-card', style: { '--pc': seat.color } });
    var nameIn = h('input', { class: 'input', type: 'text', value: seat.name, maxlength: '16', placeholder: 'Player ' + (i + 1), 'aria-label': 'Name for seat ' + (i + 1),
      oninput: function (e) { seat.name = e.target.value; } });
    card.appendChild(h('div', { class: 'seat-head' },
      tokenDisc(seat.token, seat.color, 'lg'),
      h('div', { class: 'seat-title' }, h('span', { class: 'seat-no', text: 'Seat ' + (i + 1) }), nameIn),
      seats.length > (RULES.minPlayers || 2) ? h('button', { class: 'btn icon ghost', type: 'button', title: 'Remove seat', 'aria-label': 'Remove seat ' + (i + 1),
        onclick: function () { seats.splice(i, 1); renderSeats('add-seat'); } }, icon('close')) : null));
    var seg = segmented([{ v: false, t: 'Human', icon: 'person' }, { v: true, t: 'Computer', icon: 'bot' }], seat.isBot, function (v) {
      seat.isBot = v;
      if (v && !seat.name.trim()) seat.name = botName(seats);
      renderSeats('s' + i + '-Player type-' + v);
    }, 'Player type');
    [].forEach.call(seg.querySelectorAll('[data-fk]'), function (b) { b.setAttribute('data-fk', 's' + i + '-' + b.getAttribute('data-fk')); });
    card.appendChild(seg);
    var tp = tokenPicker(seat.token, takenT, function (t) { seat.token = t; renderSeats('s' + i + '-tok-' + t); }, 'Token for seat ' + (i + 1));
    var cp = colorPicker(seat.color, takenC, function (c) { seat.color = c; renderSeats('s' + i + '-col-' + c); }, 'Colour for seat ' + (i + 1));
    [tp, cp].forEach(function (row) { [].forEach.call(row.querySelectorAll('[data-fk]'), function (b) { b.setAttribute('data-fk', 's' + i + '-' + b.getAttribute('data-fk')); }); });
    card.appendChild(h('div', { class: 'pick-label', text: 'Token · ' + tokenName(seat.token) }));
    card.appendChild(tp);
    card.appendChild(h('div', { class: 'pick-label', text: 'Colour' }));
    card.appendChild(cp);
    return card;
  }
  function startLocal() {
    var seats = G.setup.seats, names = {};
    var players = seats.map(function (s, i) {
      var n = String(s.name || '').trim().slice(0, 16) || (s.isBot ? botName(seats) : 'Player ' + (i + 1));
      var base = n, k = 2;
      while (names[n.toLowerCase()]) n = base.slice(0, 13) + ' ' + (k++);
      names[n.toLowerCase()] = 1;
      return { name: n, color: s.color, token: s.token, isBot: !!s.isBot };
    });
    if (players.length < (RULES.minPlayers || 2)) { toast('You need at least two players.', 'error'); return; }
    store.set('wct.setup', { seats: seats, rules: G.setup.rules });
    var firstHuman = seats.filter(function (s) { return !s.isBot; })[0];
    if (firstHuman) { var p = loadProfile(); saveProfile({ name: String(firstHuman.name || p.name).trim().slice(0, 16), token: firstHuman.token, color: firstHuman.color }); }
    fire('onStartLocal', { players: players, rules: cleanRules(G.setup.rules) });
  }

  // ================================================================== ONLINE PROFILE
  function openProfile(mode, code) {
    if (G.online !== 'available') { toast(G.online === 'checking' ? 'Still connecting to the game server…' : 'Online play isn’t available on this copy of the game.', 'info'); return; }
    var prof = loadProfile();
    if (!prof.name) prof.name = '';
    var scr = h('section', { class: 'screen profile-screen' });
    scr.appendChild(screenHead(mode === 'host' ? 'Host an online game' : 'Join room ' + code, function () { showMenu({ canResume: G.canResume, online: G.online, openGames: G.openGames }); }));
    var card = h('div', { class: 'profile-card card' });
    var preview = h('div', { class: 'profile-preview' });
    function drawPreview() { clear(preview); preview.appendChild(tokenDisc(prof.token, prof.color, 'xl')); preview.appendChild(h('span', { class: 'pv-name', text: prof.name.trim() || 'Your name' })); }
    var nameIn = h('input', { class: 'input lg', type: 'text', maxlength: '16', value: prof.name, placeholder: 'Your name', 'aria-label': 'Your name', autocomplete: 'nickname',
      oninput: function (e) { prof.name = e.target.value; drawPreview(); },
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); go(); } } });
    var tokBox = h('div'), colBox = h('div');
    function drawPickers(fk) {
      clear(tokBox); clear(colBox);
      tokBox.appendChild(tokenPicker(prof.token, [], function (t) { prof.token = t; drawPreview(); drawPickers('tok-' + t); }, 'Your token'));
      colBox.appendChild(colorPicker(prof.color, [], function (c) { prof.color = c; drawPreview(); drawPickers('col-' + c); }, 'Your colour'));
      refocus(card, fk);
    }
    var goBtn = h('button', { class: 'btn primary xl', type: 'button', onclick: go }, icon(mode === 'host' ? 'wifi' : 'users'), mode === 'host' ? 'Create room' : 'Join room');
    var note = h('p', { class: 'profile-note', role: 'status', text: mode === 'host' ? 'You’ll get a room code to share. Up to six players; fill empty seats with computer players.' : 'Your host will see you join the lobby.' });
    function go() {
      var name = prof.name.trim().slice(0, 16);
      if (!name) { toast('Pick a name first.', 'info'); nameIn.focus(); return; }
      var p = { name: name, token: prof.token, color: prof.color };
      saveProfile(p);
      goBtn.disabled = true;
      clear(goBtn); goBtn.appendChild(h('span', { class: 'spinner', 'aria-hidden': 'true' })); goBtn.appendChild(doc.createTextNode(mode === 'host' ? 'Creating room…' : 'Joining…'));
      G.connecting = setTimeout(function () {
        if (G.screen !== 'profile') return;
        goBtn.disabled = false; clear(goBtn); goBtn.appendChild(icon(mode === 'host' ? 'wifi' : 'users')); goBtn.appendChild(doc.createTextNode(mode === 'host' ? 'Create room' : 'Join room'));
      }, 12000);
      if (mode === 'host') fire('onHostOnline', p); else fire('onJoinOnline', code, p);
    }
    card.appendChild(preview);
    card.appendChild(h('label', { class: 'field' }, h('span', { class: 'pick-label', text: 'Name' }), nameIn));
    card.appendChild(h('div', { class: 'pick-label', text: 'Token' })); card.appendChild(tokBox);
    card.appendChild(h('div', { class: 'pick-label', text: 'Colour' })); card.appendChild(colBox);
    card.appendChild(h('div', { class: 'profile-go' }, note, goBtn));
    scr.appendChild(h('div', { class: 'profile-body' }, card));
    setScreen('profile', scr);
    drawPreview(); drawPickers();
    setTimeout(function () { try { nameIn.focus(); } catch (e) { /* ignore */ } }, 30);
  }

  // ================================================================== LOBBY
  function showLobby(info) {
    ensureRoot();
    info = info || {};
    if (G.screen !== 'lobby') { setScreen('lobby', buildLobby()); G.lobbyRules = null; G.lobbyEcho = []; }
    G.lobbyInfo = info;
    guard('lobby', function () { updateLobby(info); });
  }
  function buildLobby() {
    var scr = h('section', { class: 'screen lobby-screen' });
    scr.appendChild(screenHead('Lobby', function () { askLeave(); }));
    G.el.lbCode = h('div', { class: 'room-code', 'aria-label': 'Room code' });
    G.el.lbCopy = h('button', { class: 'btn secondary', type: 'button', onclick: copyCode }, icon('copy'), h('span', { text: 'Copy code' }));
    var codeCard = h('div', { class: 'card code-card' }, h('div', { class: 'mini-h', text: 'Room code' }), G.el.lbCode, G.el.lbCopy,
      G.el.lbNote = h('p', { class: 'lb-note', role: 'status' }));
    G.el.lbSeats = h('ul', { class: 'lb-seats', 'aria-label': 'Seats' });
    G.el.lbCtl = h('div', { class: 'lb-ctl' });
    var seatsCard = h('div', { class: 'card seats-card' }, h('h2', { class: 'sec-h', text: 'Players' }), G.el.lbSeats, G.el.lbCtl);
    G.el.lbRules = h('div', { class: 'rules-wrap' });
    var rulesCard = h('div', { class: 'card rules-card' }, h('h2', { class: 'sec-h', text: 'House rules' }), G.el.lbRulesSub = h('p', { class: 'sec-sub' }), G.el.lbRules);
    G.el.lbChat = h('ol', { class: 'chat-lines', 'aria-live': 'polite' });
    var chatIn = chatInput();
    var chatCard = h('div', { class: 'card chat-card' }, h('h2', { class: 'sec-h', text: 'Table talk' }), G.el.lbChat, chatIn);
    scr.appendChild(h('div', { class: 'lobby-body' }, h('div', { class: 'lb-col' }, codeCard, rulesCard), h('div', { class: 'lb-col' }, seatsCard), h('div', { class: 'lb-col lb-chat' }, chatCard)));
    return scr;
  }
  function copyCode() {
    var code = (G.lobbyInfo && G.lobbyInfo.code) || (G.ctx && G.ctx.code) || '';
    if (!code) return;
    var done = function () { toast('Room code ' + code + ' copied.', 'good'); };
    var fail = function () { toast('Couldn’t reach the clipboard — the code is ' + code + '.', 'info'); };
    try {
      if (root.navigator && root.navigator.clipboard && root.navigator.clipboard.writeText) root.navigator.clipboard.writeText(String(code)).then(done, fail);
      else fail();
    } catch (e) { fail(); }
  }
  function updateLobby(info) {
    G.el.lbCode.textContent = String(info.code || '…');
    G.el.lbCopy.disabled = !info.code;
    G.el.lbNote.textContent = info.note ? String(info.note) : (info.isHost ? 'Share this code with friends so they can join from their own screens.' : 'You’re in! The host will start the game when everyone’s seated.');
    // seats
    clear(G.el.lbSeats);
    var seats = Array.isArray(info.seats) ? info.seats : [];
    seats.forEach(function (s, i) {
      var tags = [];
      if (s.you) tags.push(h('span', { class: 'tag you', text: 'You' }));
      if (i === 0 && !s.bot) tags.push(h('span', { class: 'tag', text: 'Host' }));
      if (s.bot) tags.push(h('span', { class: 'tag bot' }, icon('bot'), 'Computer'));
      var conn = s.bot ? null : h('span', { class: 'conn-dot ' + (s.connected === false ? 'off' : 'on'), title: s.connected === false ? 'Disconnected' : 'Connected' },
        h('span', { class: 'sr', text: s.connected === false ? 'Disconnected' : 'Connected' }));
      var rm = (info.isHost && !s.you) ? h('button', { class: 'btn icon ghost', type: 'button', title: 'Remove from table', 'aria-label': 'Remove ' + String(s.name || 'seat'),
        onclick: function () { fire('onLobbyCmd', { type: 'removeSeat', seat: s.seat }); } }, icon('close')) : null;
      G.el.lbSeats.appendChild(h('li', { class: 'lb-seat' + (s.connected === false ? ' away' : '') },
        tokenDisc(s.token, s.color, 'md'), h('span', { class: 'lb-name', text: String(s.name || 'Player') }), h('span', { class: 'lb-tags' }, tags), conn, rm));
    });
    var max = RULES.maxPlayers || 6;
    for (var k = seats.length; k < max; k++) G.el.lbSeats.appendChild(h('li', { class: 'lb-seat empty' }, h('span', { class: 'tdisc md empty', 'aria-hidden': 'true' }), h('span', { class: 'lb-name', text: 'Open seat' })));
    // controls
    clear(G.el.lbCtl);
    if (info.isHost) {
      G.el.lbCtl.appendChild(h('button', { class: 'btn secondary', type: 'button', disabled: seats.length >= max, onclick: function () { fire('onLobbyCmd', { type: 'addBot' }); } }, icon('bot'), 'Add computer player'));
      G.el.lbCtl.appendChild(h('button', { class: 'btn primary', type: 'button', disabled: !info.canStart, title: info.canStart ? '' : 'Need at least two players', onclick: function () { fire('onLobbyCmd', { type: 'start' }); } }, icon('dice'), 'Start game'));
    } else {
      G.el.lbCtl.appendChild(h('p', { class: 'waiting' }, icon('hourglass'), h('span', { text: 'Waiting for host…' })));
    }
    // rules
    var rules = cleanRules(info.rules || G.lobbyRules || defaultRules());
    G.el.lbRulesSub.textContent = info.isHost ? 'Everyone at the table sees what you pick.' : 'Chosen by the host: ' + rulesSummary(rules) + '.';
    var key = doc.activeElement && G.el.lbRules.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-fk') : null;
    clear(G.el.lbRules);
    G.el.lbRules.appendChild(rulesEditor(rules, function (r) {
      G.lobbyRules = r;
      var inf = Object.assign({}, G.lobbyInfo, { rules: r });
      updateLobby(inf);
      fire('onLobbyCmd', { type: 'rules', rules: r });
    }, !info.isHost));
    refocus(G.el.lbRules, key);
    // chat (optional: info.chat = [{name|pid|seat, text}])
    renderChatLines(G.el.lbChat, Array.isArray(info.chat) ? info.chat : (G.lobbyEcho || []), function (line) {
      if (line.name) {
        var byName = line.color ? null : seats.filter(function (x) { return x && String(x.name) === String(line.name); })[0];
        return { name: String(line.name), color: line.color || (byName && byName.color) };
      }
      var s = seats.filter(function (x) { return (line.seat !== undefined && x.seat === line.seat) || (line.pid && x.pid === line.pid); })[0];
      return s ? { name: String(s.name), color: s.color } : { name: 'Player', color: INK };
    });
  }
  function chatInput() {
    var input = h('input', { class: 'input', type: 'text', maxlength: '80', placeholder: 'Say something…', 'aria-label': 'Chat message',
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); send(); } e.stopPropagation(); } });
    function send() {
      var t = input.value.trim().slice(0, 80);
      if (!t) return;
      if (fire('onSay', t)) {
        input.value = '';
        if (G.screen === 'lobby' && G.lobbyInfo && !Array.isArray(G.lobbyInfo.chat)) {
          var me = (G.lobbyInfo.seats || []).filter(function (x) { return x && x.you; })[0];
          (G.lobbyEcho = G.lobbyEcho || []).push({ name: me ? String(me.name) : 'You', color: me ? me.color : INK, text: t });
          guard('lobby', function () { updateLobby(G.lobbyInfo); });
        }
      }
    }
    return h('div', { class: 'chat-in' }, input, h('button', { class: 'btn secondary icon', type: 'button', 'aria-label': 'Send', title: 'Send', onclick: send }, icon('send')));
  }
  function renderChatLines(list, lines, who) {
    if (!list) return;
    var atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
    clear(list);
    if (!lines.length) { list.appendChild(h('li', { class: 'chat-empty', text: 'No messages yet.' })); return; }
    lines.slice(-40).forEach(function (line) {
      var w = who(line) || { name: 'Player', color: INK };
      list.appendChild(h('li', { class: 'chat-line' }, h('b', { style: { color: nameColor(safeColor(w.color)) }, text: w.name + ': ' }), h('span', { text: String(line.text || '').slice(0, 80) })));
    });
    if (atBottom) list.scrollTop = list.scrollHeight;
  }

  // ================================================================== HOW TO PLAY
  function showHowTo() {
    var go = (RULES.goSalary || 200), fine = (RULES.jailFine || 50);
    openModal({
      title: 'How to play', cls: 'howto',
      render: function (body) {
        var items = [
          ['Get around', 'Roll two dice and move clockwise. Pass GO to collect ' + money(go) + '. Doubles roll again — but three doubles in a row sends you to jail.'],
          ['Throw with feel', 'Hold Roll (or Space) and let go as the power meter swings: a soft throw leans low, a hard one leans high. Slide sideways, or tap ← →, for spin: topspin makes doubles a bit likelier, backspin a bit rarer. It only nudges the dice.'],
          ['Pay in cash', 'Rent, taxes and fines are yours to hand over: pick bills from your wallet, or let it count them for you. Change comes back from the bank. Money you’re owed lands by itself.'],
          ['Buy the blocks', 'Land on an unowned neighborhood, transit line or utility to buy it at its price. Pass, and it goes to auction for everyone.'],
          ['Collect rent', 'Anyone landing on your property pays you rent. Own a full colour set to double the base rent and start building.'],
          ['Build the skyline', 'Build houses evenly across a set; four houses on every lot unlock a hotel. The bank has a limited supply.'],
          ['Draw cards', DECK_NAMES.chance + ' and ' + DECK_NAMES.chest + ' cards can move you, pay you, or cost you.'],
          ['Jail', 'Pay ' + money(fine) + ', use a Get Out of Jail Free card, or try for doubles. After three misses you pay and move.'],
          ['Raise cash', 'Short on money? Sell buildings back at half price or mortgage properties. If you still can’t pay, you’re bankrupt.'],
          ['Make deals', 'On your turn, trade properties, cash and jail cards with any player.'],
          ['Win', 'Be the last player standing — or the richest by net worth when a round or time limit ends the game.']
        ];
        var grid = h('div', { class: 'howto-grid' });
        items.forEach(function (it, i) {
          grid.appendChild(h('div', { class: 'howto-item' }, h('span', { class: 'howto-n', text: String(i + 1) }), h('div', null, h('h3', { text: it[0] }), h('p', { text: it[1] }))));
        });
        body.appendChild(grid);
        var keys = [['Space / Enter', 'Roll (hold to shake, let go on the power you want), or end your turn'], ['← → while holding', 'Add spin to the throw'], ['WASD / Arrows', 'After your roll, step your token along the board'], ['V', 'Switch between the 3D table and the flat board'], ['B', 'Buy'], ['A', 'Auction'], ['M', 'Manage properties'], ['T', 'Trade'], ['Esc', 'Close a dialog']];
        var kt = h('div', { class: 'keys' }, h('h3', null, icon('keyboard'), 'Keyboard'));
        keys.forEach(function (k) { kt.appendChild(h('div', { class: 'key-row' }, h('kbd', { text: k[0] }), h('span', { text: k[1] }))); });
        body.appendChild(kt);
      },
      actions: [{ label: 'Got it', cls: 'primary', close: true }]
    });
  }

  // ================================================================== BOARD GEOMETRY
  // The inner board is 100% x 100%: corners are D% deep, the nine edge spaces U% wide.
  var D = 13, U = (100 - 2 * D) / 9;
  function sideOf(i) { return (i % 10 === 0) ? 'c' : i < 10 ? 'b' : i < 20 ? 'l' : i < 30 ? 't' : 'r'; }
  function gridPos(i) {
    if (i <= 10) return { row: 11, col: 11 - i };
    if (i < 20) return { row: 21 - i, col: 1 };
    if (i <= 30) return { row: 1, col: i - 19 };
    return { row: i - 29, col: 11 };
  }
  function anchor(i) {
    var s = sideOf(i);
    if (i === 0) return { x: 100 - D / 2, y: 100 - D / 2 };
    if (i === 10) return { x: D / 2, y: 100 - D / 2 };
    if (i === 20) return { x: D / 2, y: D / 2 };
    if (i === 30) return { x: 100 - D / 2, y: D / 2 };
    if (s === 'b') return { x: 100 - D - (i - 0.5) * U, y: 100 - 0.42 * D };
    if (s === 'l') return { x: 0.42 * D, y: 100 - D - (i - 10 - 0.5) * U };
    if (s === 't') return { x: D + (i - 20 - 0.5) * U, y: 0.42 * D };
    return { x: 100 - 0.42 * D, y: D + (i - 30 - 0.5) * U };
  }
  var STACK = {
    1: [[0, 0]], 2: [[-0.21, 0], [0.21, 0]], 3: [[-0.21, -0.16], [0.21, -0.16], [0, 0.17]],
    4: [[-0.21, -0.16], [0.21, -0.16], [-0.21, 0.17], [0.21, 0.17]],
    5: [[-0.21, -0.27], [0.21, -0.27], [-0.21, 0.02], [0.21, 0.02], [0, 0.3]],
    6: [[-0.21, -0.27], [0.21, -0.27], [-0.21, 0.02], [0.21, 0.02], [-0.21, 0.3], [0.21, 0.3]]
  };
  var JAIL_VISIT = [[0.15, 0.86], [0.42, 0.86], [0.15, 0.6], [0.68, 0.86], [0.15, 0.34], [0.9, 0.86]];
  var JAIL_IN = [[0.5, 0.2], [0.82, 0.2], [0.5, 0.48], [0.82, 0.48], [0.66, 0.34], [0.66, 0.6]];
  function tokenXY(i, k, n, jailed) {
    n = Math.max(1, Math.min(6, n || 1));
    if (i === 10) {
      var p = (jailed && n === 1) ? [0.66, 0.34] : (jailed ? JAIL_IN : JAIL_VISIT)[k % 6];
      return { x: p[0] * D, y: 100 - D + p[1] * D };
    }
    var a = anchor(i), off = STACK[n][k] || [0, 0], s = sideOf(i), A = off[0], B = off[1];
    if (s === 'c') return { x: a.x + A * D * 1.15, y: a.y + B * D * 1.1 };
    if (s === 'b') return { x: a.x + A * U, y: a.y + B * D };
    if (s === 't') return { x: a.x - A * U, y: a.y - B * D };
    if (s === 'l') return { x: a.x - B * D, y: a.y - A * U };
    return { x: a.x + B * D, y: a.y + A * U };
  }

  // ================================================================== BOARD DOM
  function spaceLabel(i) {
    var s = SPACES[i] || {};
    if (s.price) return s.name + ', ' + money(s.price);
    if (s.type === 'tax') return s.name + ', pay ' + money(s.amount);
    if (s.type === 'chance' || s.type === 'chest') return DECK_NAMES[s.type] + ' card';
    return s.name;
  }
  // Every name must fit its space without a mid-word break. The soft hyphens in SOFT handle the long names;
  // if a font fallback or a renamed street still doesn't fit, tighten the tracking and then scale the type
  // down (CSS keeps it at 11px or more). Runs after fonts load and on resize.
  function fitNames() {
    if (G.screen !== 'game' || !G.el.spaces) return;
    G.el.spaces.forEach(function (sp) {
      var nm = sp.querySelector('.nm');
      if (!nm) return;
      nm.classList.remove('squeeze');
      nm.style.removeProperty('--fit');
      nm.style.overflowWrap = 'normal';
      if (nm.scrollWidth > nm.clientWidth + 0.5) {
        nm.classList.add('squeeze');
        for (var f = 0.95; f > 0.79 && nm.scrollWidth > nm.clientWidth + 0.5; f -= 0.05) nm.style.setProperty('--fit', f.toFixed(2));
      }
      nm.style.overflowWrap = '';
    });
  }
  var fitTimer = null;
  function fitNamesSoon(ms) { if (fitTimer) clearTimeout(fitTimer); fitTimer = setTimeout(function () { fitTimer = null; guard('fit', fitNames); }, ms || 0); }
  function buildBoard() {
    var board = h('div', { class: 'board', role: 'group', 'aria-label': 'Game board. Use the arrow keys to move between spaces and Enter for details.' });
    var grid = h('div', { class: 'board-grid' });
    G.el.spaces = [];
    G.focusIdx = 0;
    for (var i = 0; i < 40; i++) { var sp = buildSpace(i); G.el.spaces.push(sp); grid.appendChild(sp); }
    grid.appendChild(buildCenter());
    grid.appendChild(buildSkyline());
    grid.appendChild(buildRelief());
    grid.appendChild(buildDiceLayer());
    G.el.tokens = h('div', { class: 'token-layer', 'aria-hidden': 'true' });
    grid.appendChild(G.el.tokens);
    board.appendChild(grid);
    G.el.board = board;
    board.addEventListener('pointerdown', flickDown);
    G.el.overlay = buildOverlay();
    return board;
  }
  function buildSpace(i) {
    var s = SPACES[i] || { type: 'blank', name: '' }, pos = gridPos(i), side = sideOf(i);
    var el = h('div', { class: 'sp t-' + s.type + ' side-' + side, 'data-idx': String(i), role: 'button', tabindex: i === 0 ? '0' : '-1', 'aria-label': spaceLabel(i),
      style: { gridRow: String(pos.row), gridColumn: String(pos.col) } });
    el.addEventListener('mouseenter', function () { showTip(i, el); });
    el.addEventListener('mouseleave', hideTip);
    el.addEventListener('focus', function () { showTip(i, el); });
    el.addEventListener('blur', hideTip);
    el.addEventListener('click', function () { if (G.flickedAt && Date.now() - G.flickedAt < 500) return; hideTip(); openSpace(i); });
    el.addEventListener('keydown', function (e) { spaceKey(e, i); });
    el.appendChild(side === 'c' ? buildCorner(i, s) : buildEdge(i, s));
    return el;
  }
  function spaceKey(e, i) {
    var k = e.key, next = null;
    if (k === 'ArrowRight' || k === 'ArrowDown') next = (i + 1) % 40;
    else if (k === 'ArrowLeft' || k === 'ArrowUp') next = (i + 39) % 40;
    else if (k === 'Home') next = 0;
    else if (k === 'End') next = 39;
    else if (k === 'Enter' || k === ' ') { e.preventDefault(); e.stopPropagation(); hideTip(); openSpace(i); return; }
    if (next === null) return;
    e.preventDefault();
    G.el.spaces[i].setAttribute('tabindex', '-1');
    G.el.spaces[next].setAttribute('tabindex', '0');
    G.focusIdx = next;
    G.el.spaces[next].focus();
  }
  function buildEdge(i, s) {
    var inn = h('div', { class: 'sp-in' });
    var nm = function (t, extra) { return h('div', { class: 'nm' + (extra ? ' ' + extra : ''), text: soft(t) }); };
    if (s.type === 'street') {
      var g = GROUPS[s.group] || {};
      inn.appendChild(h('div', { class: 'band', style: { background: g.color || INK } }, h('div', { class: 'bld' })));
      inn.appendChild(nm(s.short || s.name));
      inn.appendChild(h('div', { class: 'pr', text: money(s.price) }));
    } else if (s.type === 'rail') {
      inn.appendChild(nm(s.short || s.name));
      inn.appendChild(h('div', { class: 'gl gl-rail', html: trainGlyph(LINE_COLORS[i] || INK) }));
      inn.appendChild(h('div', { class: 'pr', text: money(s.price) }));
    } else if (s.type === 'util') {
      inn.appendChild(nm(s.short || s.name));
      inn.appendChild(h('div', { class: 'gl gl-util', html: /water/i.test(s.name) ? GLYPH.drop : GLYPH.bolt }));
      inn.appendChild(h('div', { class: 'pr', text: money(s.price) }));
    } else if (s.type === 'chance') {
      inn.appendChild(nm(DECK_NAMES.chance, 'deck'));
      inn.appendChild(h('div', { class: 'gl gl-gust', html: GLYPH.gust }));
    } else if (s.type === 'chest') {
      inn.appendChild(nm(DECK_NAMES.chest, 'deck'));
      inn.appendChild(h('div', { class: 'gl gl-flat', html: GLYPH.twoflat }));
    } else if (s.type === 'tax') {
      inn.appendChild(nm(s.short || s.name));
      inn.appendChild(h('div', { class: 'gl gl-tax', html: /ticket/i.test(s.name) ? GLYPH.ticket : GLYPH.courthouse }));
      inn.appendChild(h('div', { class: 'pr', text: 'Pay ' + money(s.amount) }));
    } else {
      inn.appendChild(nm(s.short || s.name || ''));
    }
    inn.appendChild(h('div', { class: 'own' }));
    return inn;
  }
  function buildCorner(i, s) {
    var c = h('div', { class: 'cn cn-' + s.type });
    if (s.type === 'go') {
      c.appendChild(h('div', { class: 'cn-rot' }, h('span', { class: 'go-small', text: 'Collect ' + money(RULES.goSalary || 200) }), h('span', { class: 'go-big', text: 'GO' })));
      c.appendChild(h('div', { class: 'go-arrow', html: GLYPH.arrow }));
    } else if (s.type === 'jail') {
      c.appendChild(h('div', { class: 'jail-cell' }, h('div', { class: 'jail-bars' }), h('span', { class: 'jail-lbl', text: 'In jail' })));
      c.appendChild(h('span', { class: 'jv jv-l', text: 'Just' }));
      c.appendChild(h('span', { class: 'jv jv-b', text: 'Visiting' }));
    } else if (s.type === 'parking') {
      G.el.pot = h('div', { class: 'pot', hidden: true, title: 'Free Parking jackpot' }, h('span', { class: 'pot-k', text: 'Jackpot' }), G.el.potAmt = h('span', { class: 'pot-v' }));
      c.appendChild(h('div', { class: 'cn-rot' }, h('span', { class: 'cn-txt', text: 'Free' }), h('div', { class: 'cn-gl', html: GLYPH.car }), G.el.pot, h('span', { class: 'cn-txt', text: 'Parking' })));
    } else if (s.type === 'gotojail') {
      c.appendChild(h('div', { class: 'cn-rot' }, h('span', { class: 'cn-txt', text: 'Go to' }), h('div', { class: 'cn-gl', html: GLYPH.beacon }), h('span', { class: 'cn-txt', text: 'Jail' })));
    }
    return c;
  }

  // ---------------------------------------------------------------- centre: flag field, title, decks
  var PIPS = { 1: [5], 2: [3, 7], 3: [3, 5, 7], 4: [1, 3, 7, 9], 5: [1, 3, 5, 7, 9], 6: [1, 3, 4, 6, 7, 9] };
  var FACE_ROT = { 1: [0, 0], 2: [-90, 0], 3: [0, -90], 4: [0, 90], 5: [90, 0], 6: [0, 180] };
  var TILT = 'rotateX(-17deg) rotateY(21deg) ';
  function buildCenter() {
    var tp = titleParts(), len = (tp.main + ' ' + tp.accent).trim().length;
    var c = h('div', { class: 'center' });
    c.appendChild(h('div', { class: 'flag-band fb1' }));
    c.appendChild(h('div', { class: 'flag-band fb2' }));
    c.appendChild(h('div', { class: 'c-title', 'aria-hidden': 'true', style: { '--tl': String(Math.min(1, 17 / Math.max(6, len))) } },
      h('span', { class: 'ct-main', text: tp.main }), tp.accent ? h('span', { class: 'ct-accent', text: tp.accent }) : null));
    for (var k = 1; k <= 4; k++) c.appendChild(h('div', { class: 'c-star cs' + k, 'aria-hidden': 'true', html: GLYPH.redstar }));
    c.appendChild(h('div', { class: 'decks', 'aria-hidden': 'true' }, deckPile('chance'), deckPile('chest')));
    return c;
  }
  // Panels (buy / auction / debt / trade), drawn cards and the dice note sit on an untilted overlay above the
  // board's centre, so they stay readable when the board is shown as a tilted table.
  function buildOverlay() {
    var o = h('div', { class: 'board-overlay' });
    G.el.diceNote = h('div', { class: 'dice-note', 'aria-live': 'polite' });
    o.appendChild(G.el.diceNote);
    G.el.flickHint = h('div', { class: 'flick-hint', 'aria-hidden': 'true' }, h('span', { class: 'fh-hand' }), h('span', { text: 'Flick the board to roll' }));
    o.appendChild(G.el.flickHint);
    G.el.walkHint = h('div', { class: 'walk-hint', 'aria-live': 'polite' });
    o.appendChild(G.el.walkHint);
    G.el.tmFill = h('i', { class: 'tm-fill' });
    G.el.tmDot = h('i', { class: 'tm-dot' });
    G.el.throwMeter = h('div', { class: 'tmeter', 'aria-hidden': 'true' },
      h('div', { class: 'tm-row' }, h('span', { class: 'tm-l', text: 'Soft' }), h('span', { class: 'tm-bar' }, G.el.tmFill), h('span', { class: 'tm-l', text: 'Hard' })),
      h('div', { class: 'tm-row' }, h('span', { class: 'tm-l', text: 'Back' }), h('span', { class: 'tm-track' }, h('i', { class: 'tm-mid' }), G.el.tmDot), h('span', { class: 'tm-l', text: 'Top' })));
    o.appendChild(G.el.throwMeter);
    G.el.stage = h('div', { class: 'stage' });
    o.appendChild(G.el.stage);
    G.el.cardLayer = h('div', { class: 'card-layer' });
    o.appendChild(G.el.cardLayer);
    return o;
  }
  function deckPile(deck) {
    return h('div', { class: 'deck deck-' + deck }, h('div', { class: 'deck-card d3' }), h('div', { class: 'deck-card d2' }),
      h('div', { class: 'deck-card d1' }, h('div', { class: 'deck-gl', html: deck === 'chance' ? GLYPH.gust : GLYPH.twoflat }), h('span', { class: 'deck-nm', text: DECK_NAMES[deck] })));
  }

  // ---------------------------------------------------------------- table view and pace (per browser)
  var PACE = { relaxed: 1.45, normal: 1, fast: 0.55 };
  function viewName() { return store.get('wct.view') === 'flat' ? 'flat' : 'table'; }
  function isTable() { return doc.documentElement.getAttribute('data-view') !== 'flat'; }
  function paceName() { var p = store.get('wct.pace'); return PACE[p] ? p : 'normal'; }
  // how long an animation takes: the player's pace, sped up when the screen is catching up on a backlog
  function paceK(mode) { return mode === 'fast' ? Math.min(0.45, PACE[paceName()]) : PACE[paceName()]; }
  function applyView() { doc.documentElement.setAttribute('data-view', viewName()); }
  function setView(v) {
    store.set('wct.view', v === 'flat' ? 'flat' : 'table');
    applyView();
    guard('dice-view', placeDiceStatic);
    fitNamesSoon(120);
  }
  function openTableSettings() {
    openModal({ title: 'Table', cls: 'table-m', render: function (body, m) {
      body.appendChild(h('div', { class: 'ts-row' }, h('div', { class: 'ts-l' }, h('b', { text: 'View' }), h('span', { text: 'A tilted 3D table, or the board laid flat. Press V to switch.' })),
        segmented([{ v: 'table', t: '3D table' }, { v: 'flat', t: 'Flat' }], viewName(), function (v) { setView(v); m.refresh(); }, 'View')));
      body.appendChild(h('div', { class: 'ts-row' }, h('div', { class: 'ts-l' }, h('b', { text: 'Pace' }), h('span', { text: 'How quickly dice, tokens and cards move.' })),
        segmented([{ v: 'relaxed', t: 'Relaxed' }, { v: 'normal', t: 'Normal' }, { v: 'fast', t: 'Fast' }], paceName(), function (v) { store.set('wct.pace', v); m.refresh(); }, 'Pace')));
      body.appendChild(h('div', { class: 'ts-row' }, h('div', { class: 'ts-l' }, h('b', { text: 'Table talk' }), h('span', { text: 'Computer players chat as they play. Messages from people always show.' })),
        segmented([{ v: 'on', t: 'On' }, { v: 'off', t: 'Off' }], talkOn() ? 'on' : 'off', function (v) { store.set('wct.talk', v); if (v === 'off') hushTalk(); m.refresh(); }, 'Table talk')));
      body.appendChild(h('p', { class: 'ts-tip' }, icon('dice'), h('span', { text: 'Flick the dice across the board with your mouse, or hold Roll dice (or Space) to shake them, then let go to throw.' })));
    }, actions: [{ label: 'Done', cls: 'primary', close: true }] });
  }

  // ---------------------------------------------------------------- dice on the table
  // Two real 3D dice live on a layer over the whole board (in board %). Between rolls they rest where they
  // landed; a roll gathers them into the roller's hand at their seat, shakes them and throws them across
  // the table. A human can hold the Roll button (or Space) to shake for as long as they like.
  function buildDiceLayer() {
    G.el.dice = h('div', { class: 'dice dice-layer idle', role: 'img', 'aria-label': 'Dice' }, buildDie(0), buildDie(1));
    G.diceRest = [{ x: 45.5, y: 75, yaw: -9 }, { x: 54.5, y: 75.6, yaw: 12 }];
    placeDiceStatic();
    return G.el.dice;
  }
  function buildDie(k) {
    var die = h('div', { class: 'die' });
    for (var v = 1; v <= 6; v++) {
      var face = h('div', { class: 'face f' + v });
      for (var p = 1; p <= 9; p++) face.appendChild(h('span', { class: PIPS[v].indexOf(p) >= 0 ? 'pip on' : 'pip' }));
      die.appendChild(face);
    }
    var wrap = h('div', { class: 'die-wrap', 'data-k': String(k) }, h('div', { class: 'die-shadow' }), h('div', { class: 'die-lift' }, die));
    wrap.setAttribute('data-v', String(1 + Math.floor(Math.random() * 6)));
    return wrap;
  }
  function dieOf(wrap) { return wrap.querySelector('.die'); }
  function liftOf(wrap) { return wrap.querySelector('.die-lift'); }
  function shadowOf(wrap) { return wrap.querySelector('.die-shadow'); }
  function dsPx() { var w = G.el.dice && G.el.dice.querySelector('.die-wrap'); return (w && w.offsetWidth) || 30; }
  // the cube's orientation: face v up (on the table) or toward the viewer (flat board), turned by yaw
  function dieT(v, yaw, sx, sy) {
    var r = FACE_ROT[v] || FACE_ROT[1];
    var rot = 'rotateX(' + (r[0] + (sx || 0)) + 'deg) rotateY(' + (r[1] + (sy || 0)) + 'deg)';
    return isTable() ? 'rotateZ(' + (yaw || 0) + 'deg) translateZ(' + (dsPx() / 2).toFixed(1) + 'px) ' + rot
      : 'rotateZ(' + ((yaw || 0) * 0.4) + 'deg) ' + TILT + rot;
  }
  // height above the table, in die sizes
  function liftT(hgt) {
    var px = (hgt * dsPx()).toFixed(1);
    return isTable() ? 'translateZ(' + px + 'px)' : 'translateY(' + (-hgt * dsPx() * 0.9).toFixed(1) + 'px) scale(' + (1 + hgt * 0.12).toFixed(3) + ')';
  }
  function shadowT(hgt) { return 'scale(' + Math.max(0.45, 1 - hgt * 0.22).toFixed(3) + ')'; }
  function setDie(wrap, v, pos) {
    var die = dieOf(wrap);
    wrap.setAttribute('data-v', String(v));
    if (pos) { wrap.style.left = pos.x.toFixed(2) + '%'; wrap.style.top = pos.y.toFixed(2) + '%'; wrap.setAttribute('data-yaw', String(pos.yaw || 0)); }
    die.style.transform = dieT(v, +(wrap.getAttribute('data-yaw') || 0));
    liftOf(wrap).style.transform = liftT(0);
    shadowOf(wrap).style.transform = shadowT(0);
    shadowOf(wrap).style.opacity = '';
    markFront(wrap, v);
  }
  // the face showing the rolled number is drawn at full strength; the others are dimmed so the dice read
  // unambiguously at rest
  function markFront(wrap, v) {
    [].forEach.call(wrap.querySelectorAll('.face'), function (f) { f.classList.toggle('front', f.classList.contains('f' + v)); });
    wrap.classList.remove('spin');
  }
  function placeDiceStatic() {
    if (!G.el.dice || G.shake) return;
    [].forEach.call(G.el.dice.querySelectorAll('.die-wrap'), function (w, k) { cancelAnims(w); setDie(w, +w.getAttribute('data-v') || 1, G.diceRest[k]); });
  }
  function cancelAnims(wrap) {
    [wrap, liftOf(wrap), dieOf(wrap), shadowOf(wrap)].forEach(function (n) {
      try { if (n && n.getAnimations) n.getAnimations().forEach(function (a) { a.cancel(); }); } catch (e) { /* ignore */ }
    });
  }
  function showDiceStatic(d) {
    if (!G.el.dice) return;
    var wraps = G.el.dice.querySelectorAll('.die-wrap');
    if (d && d.length === 2 && !G.shake) {
      if (wraps[0].getAttribute('data-v') !== String(d[0])) setDie(wraps[0], d[0]);
      if (wraps[1].getAttribute('data-v') !== String(d[1])) setDie(wraps[1], d[1]);
      G.el.dice.setAttribute('aria-label', 'Dice show ' + d[0] + ' and ' + d[1]);
    }
    G.el.dice.classList.toggle('idle', !d && !G.shake);
    noteDice(d);
  }
  function noteDice(d) {
    if (!G.el.diceNote) return;
    if (!d || d.length !== 2) { G.el.diceNote.textContent = ''; G.el.diceNote.classList.remove('dbl', 'show'); return; }
    G.el.diceNote.textContent = (d[0] === d[1] ? 'Doubles · ' : 'Rolled ') + (d[0] + d[1]);
    G.el.diceNote.classList.toggle('dbl', d[0] === d[1]);
    G.el.diceNote.classList.add('show');
  }
  // where a player sits: the first player this screen controls sits at the near edge, everyone else around
  // the table in turn order (clockwise, like play on the board)
  function seatPoint(pid) {
    var st = G.state, ps = (st && st.players) || [], n = Math.max(1, ps.length);
    var ix = function (id) { for (var i = 0; i < ps.length; i++) if (ps[i].id === id) return i; return 0; };
    var me = (G.ctx && G.ctx.controllable && G.ctx.controllable[0]) || (ps[0] && ps[0].id);
    var k = (ix(pid) - ix(me) + n) % n, a = Math.PI / 2 + k * 2 * Math.PI / n;
    return { x: 50 + Math.cos(a) * 31, y: 50 + Math.sin(a) * 30 };
  }
  function handPos(pid, k) {
    var s = seatPoint(pid), dx = s.x - 50, dy = s.y - 50, l = Math.sqrt(dx * dx + dy * dy) || 1;
    var side = (k ? 1 : -1) * 3.4;               // the two dice sit side by side across the throw direction
    return { x: s.x - dy / l * side, y: s.y + dx / l * side, yaw: (k ? 14 : -11) };
  }
  // ---- hold to shake
  // The power meter swings soft -> hard -> soft while the dice are held; spin comes from sliding sideways
  // (or the arrow keys). Both are sent with the roll and only nudge the odds (see the engine).
  function shakePower(s) { var ph = ((Date.now() - s.t0) / 1500) % 1; return ph < 0.5 ? ph * 2 : 2 - ph * 2; }
  function meterTick() {
    var s = G.shake, m = G.el.throwMeter;
    if (!s || !m) { if (m) m.classList.remove('on'); return; }
    var pw = s.released ? (s.skill ? s.skill.power : shakePower(s)) : shakePower(s), sp = s.released && s.skill ? s.skill.spin : (s.spin || 0);
    if (s.src === 'flick' && !s.released) pw = 0.5;
    G.el.tmFill.style.width = Math.round(pw * 100) + '%';
    G.el.tmDot.style.left = Math.round((sp + 1) * 50) + '%';
    m.classList.toggle('locked', !!s.released);
    if (!s.released) requestAnimationFrame(meterTick);
  }
  function addSpin(d) {
    var s = G.shake;
    if (!s || s.released) return false;
    s.spin = Math.max(-1, Math.min(1, Math.round(((s.spin || 0) + d) * 10) / 10));
    s.keySpin = true;
    return true;
  }
  function startShake(pid, src, x0) {
    if (!G.el.dice || G.shake || reduced()) return;
    var wraps = G.el.dice.querySelectorAll('.die-wrap');
    G.shake = { pid: pid, src: src, t0: Date.now(), released: false, anims: [], spin: 0, x0: typeof x0 === 'number' ? x0 : null };
    if (G.el.throwMeter && src !== 'flick') { G.el.throwMeter.classList.add('on'); requestAnimationFrame(meterTick); }
    G.el.dice.classList.remove('idle');
    G.el.dice.classList.add('in-hand');
    [].forEach.call(wraps, function (w, k) {
      cancelAnims(w);
      var to = handPos(pid, k), from = { x: parseFloat(w.style.left) || 50, y: parseFloat(w.style.top) || 75 };
      w.style.left = to.x.toFixed(2) + '%'; w.style.top = to.y.toFixed(2) + '%';
      w.classList.add('spin');
      try {
        w.animate([{ left: from.x + '%', top: from.y + '%' }, { left: to.x + '%', top: to.y + '%' }], { duration: 260, easing: 'ease-out' });
        liftOf(w).style.transform = liftT(1.5);
        shadowOf(w).style.transform = shadowT(1.5);
        G.shake.anims.push(liftOf(w).animate([
          { transform: liftT(1.5) }, { transform: liftT(1.8) + ' translate(' + (k ? 3 : -3) + 'px, -2px)' },
          { transform: liftT(1.35) + ' translate(' + (k ? -2 : 2) + 'px, 2px)' }, { transform: liftT(1.5) }
        ], { duration: 190 + k * 23, iterations: Infinity }));
        G.shake.anims.push(dieOf(w).animate([
          { transform: dieT(1 + k, 0, 0, 0) }, { transform: dieT(1 + k, 120, 180, 90) }, { transform: dieT(1 + k, 240, 360, 180) }
        ], { duration: 330 + k * 40, iterations: Infinity }));
      } catch (e) { /* ignore */ }
    });
    SFX.play('rattle');
    G.shake.sound = setInterval(function () { SFX.play('rattle'); }, 240);
    G.shake.safety = setTimeout(function () { if (G.shake && !G.shake.released) releaseShake(); }, 12000);
  }
  // let go: the throw itself plays when the roll comes back (straight away in a local game)
  function releaseShake() {
    var s = G.shake;
    if (!s || s.released) return null;
    s.released = true;
    var r2 = function (x) { return Math.round(x * 100) / 100; };
    if (s.src === 'flick') s.skill = { power: r2(Math.max(0, Math.min(1, ((s.flickPower || 0.6) - 0.3) / 0.7))), spin: r2(s.flickSpin || 0) };
    else if (Date.now() - s.t0 >= 220 || s.keySpin) s.skill = { power: r2(shakePower(s)), spin: r2(s.spin || 0) };
    else s.skill = null;                                   // a quick tap is a plain, fair throw
    s.power = s.skill ? 0.3 + 0.7 * s.skill.power : (s.flickPower || 0.6);
    meterTick();
    clearTimeout(s.safety);
    s.safety = setTimeout(function () { endShake(true); }, 7000);      // the roll never came (refused, or lost)
    return s;
  }
  function endShake(backToRest) {
    var s = G.shake;
    if (!s) return;
    G.shake = null;
    clearInterval(s.sound); clearTimeout(s.safety);
    if (G.el.throwMeter) { var tm = G.el.throwMeter; setTimeout(function () { if (!G.shake) tm.classList.remove('on', 'locked'); }, backToRest ? 0 : 700); }
    s.anims.forEach(function (a) { try { a.cancel(); } catch (e) { /* ignore */ } });
    if (G.el.dice) G.el.dice.classList.remove('in-hand');
    if (backToRest) placeDiceStatic();
  }
  // ---- the throw
  function animDice(d, mode, pid, evPower) {
    if (!G.el.dice || !d || d.length !== 2) return Promise.resolve();
    var wraps = G.el.dice.querySelectorAll('.die-wrap');
    G.el.dice.classList.remove('idle');
    G.el.dice.setAttribute('aria-label', 'Dice show ' + d[0] + ' and ' + d[1]);
    var held = G.shake, power = held && held.power ? held.power : (typeof evPower === 'number' ? 0.3 + 0.7 * evPower : 0.6);
    if (held) endShake(false);
    if (mode === 'skip' || reduced()) {
      if (mode !== 'skip') SFX.play('clack');
      [0, 1].forEach(function (k) { cancelAnims(wraps[k]); setDie(wraps[k], d[k], G.diceRest[k]); });
      noteDice(d);
      return Promise.resolve();
    }
    var K = paceK(mode);
    G.el.diceNote.classList.remove('show');
    // a computer player or someone online picks the dice up and gives them a quick shake first
    var pre = Promise.resolve();
    if (!held && pid) {
      var gather = Math.round(300 * K), shake = Math.round(340 * K);
      [0, 1].forEach(function (k) {
        var w = wraps[k], to = handPos(pid, k), from = { x: parseFloat(w.style.left) || 50, y: parseFloat(w.style.top) || 75 };
        cancelAnims(w);
        w.classList.add('spin');
        try {
          w.animate([{ left: from.x + '%', top: from.y + '%' }, { left: to.x + '%', top: to.y + '%' }], { duration: gather, easing: 'ease-in-out', fill: 'forwards' });
          liftOf(w).animate([{ transform: liftT(0) }, { transform: liftT(1.5) }], { duration: gather, easing: 'ease-out', fill: 'forwards' });
          shadowOf(w).animate([{ transform: shadowT(0) }, { transform: shadowT(1.5) }], { duration: gather, fill: 'forwards' });
        } catch (e) { /* ignore */ }
        w.style.left = to.x.toFixed(2) + '%'; w.style.top = to.y.toFixed(2) + '%';
      });
      SFX.play('rattle', Math.round(gather * 0.6));
      pre = wait(gather).then(function () {
        [0, 1].forEach(function (k) {
          try {
            liftOf(wraps[k]).animate([{ transform: liftT(1.5) }, { transform: liftT(1.8) + ' translate(3px,-2px)' }, { transform: liftT(1.35) + ' translate(-2px,2px)' }, { transform: liftT(1.5) }],
              { duration: Math.round(shake / 2), iterations: 2 });
            dieOf(wraps[k]).animate([{ transform: dieT(3, 0, 0, 0) }, { transform: dieT(3, 200, 300, 160) }], { duration: shake });
          } catch (e) { /* ignore */ }
        });
        SFX.play('rattle', 60);
        return wait(shake);
      });
    }
    return pre.then(function () { return throwDice(wraps, d, K, power); });
  }
  function throwDice(wraps, d, K, power) {
    var dur = Math.round((950 + 300 * power) * K);
    // where they come to rest: somewhere open in the middle of the table, side by side-ish
    var cx = 38 + Math.random() * 24, cy = 50 + Math.random() * 20, ang = Math.random() * Math.PI, gap = 6 + Math.random() * 3;
    var land = [0, 1].map(function (k) {
      var s = k ? 1 : -1;
      return { x: cx + s * Math.cos(ang) * gap / 2, y: cy + s * Math.sin(ang) * gap / 2, yaw: Math.round(Math.random() * 70 - 35) };
    });
    G.diceRest = land;
    SFX.play('clack', Math.round(dur * 0.36));
    SFX.play('clack2', Math.round(dur * 0.42));
    var done = [0, 1].map(function (k) {
      var w = wraps[k], from = { x: parseFloat(w.style.left) || 50, y: parseFloat(w.style.top) || 75 }, to = land[k];
      cancelAnims(w);
      w.classList.add('spin');
      var at = function (f) { return { left: (from.x + (to.x - from.x) * f).toFixed(2) + '%', top: (from.y + (to.y - from.y) * f).toFixed(2) + '%' }; };
      var h0 = 1.5, b = 0.55 + power * 0.5;
      var turns = 2 + Math.round(power * 2) + k;
      var sx = (k ? -1 : 1) * 360 * turns, sy = (k ? 1 : -1) * 360 * (turns - 1), yaw0 = (k ? 1 : -1) * (180 + Math.random() * 180);
      try {
        w.animate([at(0), Object.assign(at(0.66), { offset: 0.36 }), Object.assign(at(0.9), { offset: 0.7 }), at(1)], { duration: dur, easing: 'cubic-bezier(.2,.6,.35,1)' });
        liftOf(w).animate([
          { transform: liftT(h0), offset: 0, easing: 'ease-in' }, { transform: liftT(0), offset: 0.36, easing: 'ease-out' },
          { transform: liftT(b), offset: 0.53, easing: 'ease-in' }, { transform: liftT(0), offset: 0.7, easing: 'ease-out' },
          { transform: liftT(b * 0.3), offset: 0.8, easing: 'ease-in' }, { transform: liftT(0), offset: 0.88 }, { transform: liftT(0), offset: 1 }
        ], { duration: dur });
        shadowOf(w).animate([
          { transform: shadowT(h0), offset: 0 }, { transform: shadowT(0), offset: 0.36 }, { transform: shadowT(b), offset: 0.53 },
          { transform: shadowT(0), offset: 0.7 }, { transform: shadowT(0), offset: 1 }
        ], { duration: dur });
        dieOf(w).animate([
          { transform: dieT(d[k], yaw0, sx, sy), offset: 0 },
          { transform: dieT(d[k], yaw0 * 0.35 + to.yaw, sx * 0.3, sy * 0.3), offset: 0.55 },
          { transform: dieT(d[k], to.yaw + (k ? 6 : -6), 0, 0), offset: 0.82 },
          { transform: dieT(d[k], to.yaw, 0, 0), offset: 1 }
        ], { duration: dur, easing: 'cubic-bezier(.25,.7,.3,1)' });
      } catch (e) { /* ignore */ }
      setDie(w, d[k], to);                               // the final pose the animations settle into
      w.classList.add('spin');
      return wait(dur + 20).then(function () { cancelAnims(w); setDie(w, d[k], to); });
    });
    return Promise.all(done).then(function () { noteDice(d); return wait(Math.round(160 * K)); });
  }

  // ---------------------------------------------------------------- dynamic board state
  function renderBoard(st) {
    var cur = curPlayer(st);
    for (var i = 0; i < 40; i++) {
      var s = SPACES[i], el = G.el.spaces[i];
      if (!s || !el) continue;
      el.classList.toggle('here', !!(cur && !cur.bankrupt && cur.pos === i && st.phase !== 'gameOver'));
      if (s.type !== 'street' && s.type !== 'rail' && s.type !== 'util') continue;
      var jbPid = G.justBought && G.justBought[i], jbP = jbPid ? playerOf(st, jbPid) : null;
      var pr = propOf(st, i), owner = pr.owner ? playerOf(st, pr.owner) : null;
      el.classList.toggle('owned', !!owner);
      el.classList.toggle('mortgaged', !!pr.mortgaged);
      var own = el.querySelector('.own');
      if (own) { own.style.background = owner ? safeColor(owner.color) : ''; }
      el.style.setProperty('--oc', owner ? safeColor(owner.color) : 'transparent');
      var stamped = !!(jbP && pr.owner === jbPid);
      el.setAttribute('aria-label', spaceLabel(i) + (owner ? ', owned by ' + owner.name : '') + (stamped ? ', just bought' : '') + (pr.mortgaged ? ', mortgaged' : '') + (pr.houses ? ', ' + (pr.houses === 5 ? 'hotel' : plural(pr.houses, 'house')) : ''));
      soldStamp(el, stamped ? jbP : null);
      if (s.type === 'street') {
        var bld = el.querySelector('.bld'), hk = String(pr.houses || 0);
        if (bld && bld.getAttribute('data-h') !== hk) {
          var was = +(bld.getAttribute('data-h') || 0);
          bld.setAttribute('data-h', hk);
          fillHouses(i, bld, pr.houses || 0, was);
        }
      }
    }
    // jackpot on the Free Parking corner
    if (G.el.pot) {
      var on = !!(st.options && st.options.freeParking), amt = money(st.pot || 0);
      G.el.pot.hidden = !on;
      var corner = G.el.pot.closest('.cn');
      if (corner) corner.classList.toggle('has-pot', on);
      if (G.el.relief) G.el.relief.classList.toggle('pot-on', on);
      if (on && G.el.potAmt.textContent !== amt) {
        var grew = G.el.potAmt.textContent && (st.pot || 0) > 0;
        G.el.potAmt.textContent = amt;
        if (grew && !reduced()) { G.el.pot.classList.remove('bump'); void G.el.pot.offsetWidth; G.el.pot.classList.add('bump'); }
      }
      G.el.pot.classList.toggle('empty', !(st.pot > 0));
    }
  }


  // ---------------------------------------------------------------- who stands where, and what sold this turn
  // Every space with a token on it gets a ring in the colour of whoever is there (the player whose turn it is
  // first) and a dot per player along its outer edge, so a stack of tokens still tells you who's in it.
  function markOccupied(st) {
    if (!G.el.spaces || !st || !G.tokenPos) return;
    var occ = {}, cur = curPlayer(st), over = st.phase === 'gameOver';
    st.players.forEach(function (p) {
      if (p.bankrupt) return;
      var tp = G.tokenPos[p.id];
      if (!tp) return;
      var list = occ[tp.idx] = occ[tp.idx] || [], c = safeColor(p.color);
      if (cur && cur.id === p.id && !over) list.unshift(c); else list.push(c);
    });
    for (var i = 0; i < 40; i++) {
      var el = G.el.spaces[i];
      if (!el) continue;
      var cols = occ[i] || [], key = cols.join(' ');
      if (el.getAttribute('data-occ') === key) continue;
      el.setAttribute('data-occ', key);
      var m = el.querySelector('.occ');
      if (!m) { m = h('div', { class: 'occ', 'aria-hidden': 'true' }, h('span', { class: 'occ-dots' })); el.appendChild(m); }
      el.classList.toggle('occupied', cols.length > 0);
      el.style.setProperty('--occ', cols[0] || 'transparent');
      var dots = m.firstChild;
      clear(dots);
      cols.forEach(function (c) { dots.appendChild(h('i', { style: { background: c } })); });
    }
  }
  // what each player bought on their latest turn (outright or at auction). A player's stamps stay up while the
  // others play, so you can see what everyone picked up, and clear when that player's next turn starts.
  function trackBuys(st, prev, fresh) {
    var cur = curPlayer(st), key = cur ? cur.id + ':' + (st.round || 0) + ':' + st.turn : '';
    if (!G.justBought) G.justBought = {};
    if (G.jbKey !== key) {
      G.jbKey = key;
      Object.keys(G.justBought).forEach(function (i) { if (!cur || G.justBought[i] === cur.id) delete G.justBought[i]; });
    }
    if (fresh || !prev || !(st.seq > prev.seq)) return;
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      if (ev.type === 'buy' && typeof ev.idx === 'number') G.justBought[ev.idx] = ev.pid;
      else if (ev.type === 'auctionEnd' && ev.winner && typeof ev.idx === 'number') G.justBought[ev.idx] = ev.winner;
    });
  }
  // one-shot flourishes on a space: a ripple where a token lands, a glow on GO, a flip when a deed is mortgaged
  function spaceFx(i, cls, ms) {
    var el = G.el.spaces && G.el.spaces[i];
    if (!el || reduced()) return;
    el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls);
    setTimeout(function () { el.classList.remove(cls); }, ms || 900);
  }
  function boardFx(st) {
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      if (ev.type === 'passGo') spaceFx(0, 'fx-go', 1300);
      else if (ev.type === 'mortgage' && typeof ev.idx === 'number') spaceFx(ev.idx, 'fx-flip', 700);
      else if (ev.type === 'sell' && typeof ev.idx === 'number') spaceFx(ev.idx, 'fx-sell', 700);
    });
  }
  function soldStamp(el, p) {
    var tag = el.querySelector('.sold'), want = p ? p.id : '';
    if ((tag ? tag.getAttribute('data-pid') : '') === want) return;
    if (tag) tag.remove();
    if (!p) return;
    tag = h('div', { class: 'sold' + (G.liveRender && !reduced() ? ' stamp' : ''), 'data-pid': p.id, 'aria-hidden': 'true', style: { '--jb': safeColor(p.color) } },
      h('b', { text: 'Sold' }), h('span', { text: p.name }));
    el.appendChild(tag);
    if (G.liveRender) SFX.play('stamp', Math.round(380 * paceK(backlogMode())));
  }

  // ---------------------------------------------------------------- houses: flat pictures and 3D models
  // The flat board draws a house as a small picture on the colour band. The table view hides those and builds
  // real boxes with pitched roofs on a raised colour band instead; new ones drop out of the air onto the band.
  var BAND = 0.21 * D;
  function bandSpot(i) {
    var a = anchor(i), s = sideOf(i);
    if (s === 'b') return { x: a.x, y: 100 - D + BAND / 2, rot: 0 };
    if (s === 't') return { x: a.x, y: D - BAND / 2, rot: 180 };
    if (s === 'l') return { x: D - BAND / 2, y: a.y, rot: 90 };
    return { x: 100 - D + BAND / 2, y: a.y, rot: -90 };
  }
  function faces(cls, names) {
    var el = h('div', { class: cls });
    names.forEach(function (n) { el.appendChild(h('i', { class: 'hf ' + n })); });
    return el;
  }
  function house3(hotel) {
    return hotel ? faces('h3 hotel3', ['top', 'n', 's', 'w', 'e', 'sign'])
      : faces('h3 house3', ['n', 's', 'w', 'e', 'r1', 'r2', 'g1', 'g2']);
  }
  function buildRelief() {
    var r = h('div', { class: 'relief', 'aria-hidden': 'true' });
    G.el.slabs = {};
    G.el.relief = r;
    for (var i = 0; i < 40; i++) {
      var s = SPACES[i];
      if (!s || s.type !== 'street') continue;
      var g = GROUPS[s.group] || {}, b = bandSpot(i), row = h('div', { class: 'slab-row' });
      var slab = faces('slab-in', ['top', 'n', 's', 'w', 'e']);
      slab.appendChild(row);
      r.appendChild(h('div', { class: 'slab', 'data-idx': String(i), style: { left: b.x.toFixed(3) + '%', top: b.y.toFixed(3) + '%', '--gc': g.color || INK, '--rot': b.rot + 'deg' } }, slab));
      G.el.slabs[i] = row;
    }
    // the jail cell gets real bars on its two open sides; Free Parking's car and Go To Jail's light stand up
    var pc = function (v) { return v.toFixed(3) + '%'; };
    r.appendChild(h('div', { class: 'bars bars-w', style: { left: pc(0.32 * D), top: pc(100 - D), height: pc(0.68 * D) } }));
    r.appendChild(h('div', { class: 'bars bars-s', style: { left: pc(0.32 * D), top: pc(100 - 0.32 * D), width: pc(0.68 * D) } }));
    r.appendChild(standee('car', GLYPH.car, 0.5 * D, 0.5 * D, 0.62 * D));
    r.appendChild(standee('beacon', GLYPH.beacon, 100 - 0.5 * D, 0.5 * D, 0.46 * D));
    return r;
  }
  function standee(cls, svg, x, y, w) {
    return h('div', { class: 'stand st-' + cls, style: { left: x.toFixed(3) + '%', top: y.toFixed(3) + '%', '--sw': 'calc(var(--bs) * ' + (w / 100).toFixed(4) + ')' } },
      h('div', { class: 'stand-sh' }), h('div', { class: 'stand-in', html: svg }));
  }

  // ---------------------------------------------------------------- the skyline in the middle of the board
  // A Chicago skyline along the bottom of the centre that builds itself as the game goes on: towers rise as
  // lots sell, houses go up and rounds pass, and their windows light up as the city fills with houses.
  // Flat on the flat board; on the table it stands up like a pop-up book.
  var SKY = [
    { s: 'castle', w: 5, mh: 0.26 }, { s: 'box', w: 6, mh: 0.42 }, { s: 'crown', w: 6.5, mh: 0.56 }, { s: 'clock', w: 7, mh: 0.47 },
    { s: 'cobs', w: 7.5, mh: 0.5 }, { s: 'spire', w: 7, mh: 0.86 }, { s: 'box', w: 5, mh: 0.35 }, { s: 'willis', w: 9, mh: 1 },
    { s: 'slant', w: 6, mh: 0.63 }, { s: 'hancock', w: 8, mh: 0.92 }, { s: 'box', w: 5.5, mh: 0.49 }, { s: 'wave', w: 6.5, mh: 0.72 },
    { s: 'aon', w: 6.5, mh: 0.81 }, { s: 'box', w: 5, mh: 0.31 }
  ];
  var SKY_ORDER = [0, 3, 6, 2, 5, 11, 1, 13, 8, 12, 4, 10, 9, 7];     // which tower goes up first (0) to last (13)
  var SKY_SHAPES = {
    box: { b: '0,100 0,6 100,6 100,100', wy: 12 },
    castle: { b: '0,100 0,30 12,30 12,18 26,18 26,30 38,30 38,8 50,0 62,8 62,30 74,30 74,18 88,18 88,30 100,30 100,100', wy: 40 },
    crown: { b: '0,100 0,26 14,26 20,12 30,18 50,0 70,18 80,12 86,26 100,26 100,100', wy: 32 },
    clock: { b: '0,100 0,42 28,42 28,14 50,0 72,14 72,42 100,42 100,100', wy: 48, x: '<circle cx="50" cy="26" r="9" fill="#fffdf8"/>' },
    cobs: { b: '0,100 0,12 6,4 18,0 30,4 36,12 36,100 64,100 64,12 70,4 82,0 94,4 100,12 100,100', wy: 10, cobs: true },
    spire: { b: '0,100 0,44 14,44 14,30 28,30 28,18 42,18 47,6 50,0 53,6 58,18 72,18 72,30 86,30 86,44 100,44 100,100', wy: 24 },
    willis: { b: '0,100 0,38 24,38 24,12 76,12 76,28 100,28 100,100', wy: 18, x: '<path d="M38 12V0M62 12V2" stroke="#0c2233" stroke-width="2.5" vector-effect="non-scaling-stroke"/>' },
    slant: { b: '0,100 0,22 100,0 100,100', wy: 26 },
    hancock: { b: '6,100 22,10 78,10 94,100', wy: 18, x: '<path d="M36 10V0M64 10V1" stroke="#0c2233" stroke-width="2.5" vector-effect="non-scaling-stroke"/><path d="M18 40L80 70M82 40L20 70" stroke="#41B6E6" stroke-width="1.4" opacity=".55" vector-effect="non-scaling-stroke"/>' },
    wave: { b: '0,100 0,8 30,2 60,6 100,0 100,100', wy: 12 },
    aon: { b: '0,100 0,4 100,4 100,100', wy: 10, x: '<path d="M0 4h100" stroke="#41B6E6" stroke-width="2" vector-effect="non-scaling-stroke"/>' }
  };
  function skySVG(b) {
    var sh = SKY_SHAPES[b.s] || SKY_SHAPES.box, o = ['<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">'];
    o.push('<polygon class="body" points="' + sh.b + '"/>');
    var cols = Math.max(2, Math.round(b.w / 2.2)), rows = Math.max(2, Math.round(b.mh * 11)), wy = sh.wy + 4;
    var cw = 100 / (cols * 2 + 1), rh = (96 - wy) / (rows * 2 + 1), n = 0;
    for (var r = 0; r < rows; r++) {
      for (var c = 0; c < cols; c++) {
        var x = cw * (c * 2 + 1), y = wy + rh * (r * 2 + 1);
        if (b.s === 'hancock' && (x < 10 + (100 - y) * 0.15 || x + cw > 90 - (100 - y) * 0.15)) continue;
        if (sh.cobs && x > 32 && x < 64) continue;
        n++;
        o.push('<rect class="win" data-l="' + (((r * 7 + c * 5 + b.w * 3) % 3) + 1) + '" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + cw.toFixed(1) + '" height="' + rh.toFixed(1) + '"/>');
      }
    }
    if (sh.x) o.push(sh.x);
    o.push('</svg>');
    return o.join('');
  }
  var CRANE = '<svg viewBox="0 0 40 30" aria-hidden="true"><path d="M8 30V3M2 6h36M8 3l8 3M30 6v9" stroke="#f7a540" stroke-width="2.2" fill="none" stroke-linecap="round"/><rect x="27" y="15" width="6" height="4" fill="#E4002B"/></svg>';
  function buildSkyline() {
    var sky = h('div', { class: 'skyline', 'aria-hidden': 'true', title: 'The skyline grows as lots sell, houses go up and rounds pass' });
    var tot = SKY.reduce(function (a, b) { return a + b.w; }, 0);
    G.el.sky = SKY.map(function (b) {
      var el = h('div', { class: 'tower', style: { width: (b.w / tot * 100).toFixed(2) + '%', height: (b.mh * 100).toFixed(1) + '%', '--g': '0' } },
        h('div', { class: 'tower-in', html: skySVG(b) }), h('div', { class: 'crane', html: CRANE }));
      sky.appendChild(el);
      return el;
    });
    sky.appendChild(h('div', { class: 'sky-ground' }));
    G.el.skyline = sky;
    return sky;
  }
  // how far along the game is, 0..1: lots sold, houses built and rounds played
  function cityProgress(st) {
    var own = DATA.OWNABLE || [], sold = 0, houses = 0;
    own.forEach(function (i) { var pr = propOf(st, i); if (pr.owner) sold++; houses += pr.houses || 0; });
    var p = 0.1 + 0.4 * (own.length ? sold / own.length : 0) + 0.35 * Math.min(1, houses / 60) + 0.2 * Math.min(1, Math.max(0, (st.round || 1) - 1) / 20);
    if (st.phase === 'gameOver') p = Math.max(p, 1);
    return { p: Math.min(1, p), lights: houses ? Math.min(3, 1 + Math.floor(Math.min(1, houses / 45) * 3)) : 0 };
  }
  function renderSkyline(st) {
    if (!G.el.sky) return;
    var cp = cityProgress(st), N = SKY.length, rose = false, topped = false;
    if (st.phase === 'gameOver') cp.lights = 3;
    G.el.sky.forEach(function (el, k) {
      var g = Math.max(0, Math.min(1, cp.p * (N + 1) - SKY_ORDER[k]));
      g = Math.round(g * 20) / 20;
      var old = parseFloat(el.style.getPropertyValue('--g')) || 0;
      if (g === old) return;
      el.style.setProperty('--g', String(g));
      el.classList.toggle('rising', g > 0 && g < 1);
      if (g > old) rose = true;
      if (g === 1 && old < 1 && G.liveRender && !reduced()) {
        topped = true;
        el.classList.remove('topped'); void el.offsetWidth; el.classList.add('topped');
      }
    });
    G.el.skyline.setAttribute('data-lit', String(cp.lights));
    var night = st.phase === 'gameOver';
    if (night !== G.el.skyline.classList.contains('night')) {
      G.el.skyline.classList.toggle('night', night);
      [].forEach.call(G.el.skyline.querySelectorAll('.fw'), function (f) { f.remove(); });
      if (night && !reduced()) for (var k = 0; k < 5; k++) G.el.skyline.appendChild(h('span', { class: 'fw', style: { left: (12 + k * 19) + '%', '--fd': (k * 0.37).toFixed(2) + 's', '--fc': ['#ffd54a', '#E4002B', '#41B6E6', '#fff', '#ffd54a'][k] } }));
    }
    if (G.liveRender && (rose || topped)) SFX.play(topped ? 'topout' : 'rise', 500);
  }
  var HOUSE_SVG = '<svg viewBox="0 0 16 16"><path d="M1.5 15V7L8 1.5 14.5 7v8z"/></svg>';
  var HOTEL_SVG = '<svg viewBox="0 0 30 16"><path d="M2 15V6l13-5 13 5v9z"/></svg>';
  function fillHouses(i, bld, n, was) {
    var row = G.el.slabs && G.el.slabs[i], live = G.liveRender && !reduced() && n > was, K = paceK(backlogMode());
    clear(bld);
    if (row) clear(row);
    var list = n === 5 ? [true] : [];
    for (var k = 0; k < (n === 5 ? 0 : n); k++) list.push(false);
    list.forEach(function (hotel, k) {
      var flat = h('span', { class: hotel ? 'hotel' : 'house', html: hotel ? HOTEL_SVG : HOUSE_SVG });
      var box = house3(hotel);
      if (live && (hotel || k >= was)) {
        var d = Math.round((hotel ? 0 : (k - was)) * 140 * K) + 'ms';
        flat.classList.add('drop'); flat.style.animationDelay = d;
        box.classList.add('drop'); box.style.setProperty('--dd', d);
        SFX.play('plonk', parseInt(d, 10) + 330);
      }
      bld.appendChild(flat);
      if (row) row.appendChild(box);
    });
  }

  // ---------------------------------------------------------------- tokens
  function ensureTokens(st) {
    if (!G.tokEls) G.tokEls = {};
    st.players.forEach(function (p) {
      var el = G.tokEls[p.id];
      if (!el) {
        el = h('div', { class: 'tok', 'data-pid': p.id }, h('div', { class: 'tok-sh' }), h('div', { class: 'tok-lift' }, h('div', { class: 'tok-in' })));
        G.el.tokens.appendChild(el);
        G.tokEls[p.id] = el;
      }
      if (el.getAttribute('data-tok') !== p.token) { el.setAttribute('data-tok', p.token); el.querySelector('.tok-in').innerHTML = tokenSVG(p.token); }
      el.style.setProperty('--pc', safeColor(p.color));
      el.setAttribute('title', p.name);
      if (!G.tokenPos[p.id]) G.tokenPos[p.id] = { idx: p.pos, jailed: !!p.inJail };
    });
  }
  function syncTokenPositions(st) {
    st.players.forEach(function (p) { G.tokenPos[p.id] = { idx: p.pos, jailed: !!p.inJail }; });
  }
  function placeTokens(st) {
    if (!G.tokEls) return;
    var groups = {}, cur = curPlayer(st);
    st.players.forEach(function (p) {
      var el = G.tokEls[p.id];
      if (!el) return;
      el.classList.toggle('gone', !!p.bankrupt);
      el.classList.toggle('cur', !!(cur && cur.id === p.id && st.phase !== 'gameOver'));
      if (p.bankrupt) return;
      var tp = G.tokenPos[p.id] || { idx: p.pos, jailed: p.inJail };
      var key = tp.idx === 10 ? (tp.jailed ? 'J' : 'V') : String(tp.idx);
      (groups[key] = groups[key] || []).push(p.id);
    });
    Object.keys(groups).forEach(function (key) {
      var ids = groups[key];
      ids.forEach(function (pid, k) {
        var tp = G.tokenPos[pid], xy = tokenXY(tp.idx, k, ids.length, tp.jailed);
        var el = G.tokEls[pid];
        el.style.left = xy.x.toFixed(3) + '%';
        el.style.top = xy.y.toFixed(3) + '%';
      });
    });
    markOccupied(st);
  }
  // a hop from one space to the next: up off the table and down again, its shadow shrinking under it
  function hopT(el, f) {
    var px = (el.offsetWidth || 30) * f;
    return isTable() ? 'translateZ(' + (px * 0.95).toFixed(1) + 'px)' : 'translateY(' + (-px * 0.42).toFixed(1) + 'px) scale(' + (1 + f * 0.08).toFixed(3) + ')';
  }
  function hop(el, ms, big) {
    var lift = el.querySelector('.tok-lift'), sh = el.querySelector('.tok-sh'), f = big ? 1 : 0.62;
    if (!lift || !lift.animate) return;
    try {
      lift.animate([{ transform: hopT(el, 0), easing: 'ease-out' }, { transform: hopT(el, f), offset: 0.45, easing: 'ease-in' }, { transform: hopT(el, 0) }], { duration: ms });
      if (sh) sh.animate([{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(.55)', opacity: 0.45, offset: 0.45 }, { transform: 'scale(1)', opacity: 1 }], { duration: ms });
    } catch (e) { /* ignore */ }
  }
  function land(el, ms) {                         // a small settle when the token comes to rest
    var lift = el.querySelector('.tok-lift');
    if (!lift || !lift.animate) return;
    try {
      lift.animate(isTable() ? [{ transform: 'scale(1)' }, { transform: 'scale(1.08, .9)', offset: 0.35 }, { transform: 'scale(1)' }]
        : [{ transform: 'scale(1)' }, { transform: 'scale(1.1, .9)', offset: 0.35 }, { transform: 'scale(1)' }], { duration: ms, easing: 'ease-out' });
    } catch (e) { /* ignore */ }
  }
  function animMove(ev, st, mode) {
    var pid = ev.pid, el = G.tokEls && G.tokEls[pid];
    if (!el || typeof ev.to !== 'number') return Promise.resolve();
    var p = playerOf(st, pid);
    var tp = G.tokenPos[pid] || (G.tokenPos[pid] = { idx: ev.from, jailed: false });
    if (typeof ev.from === 'number' && tp.idx !== ev.from) { tp.idx = ev.from; tp.jailed = false; placeTokens(st); }
    var landJailed = ev.to === 10 && (ev.path === 'jump' || !!(p && p.inJail && ev.path === 'jump'));
    var K = paceK(mode), lift = el.querySelector('.tok-lift');
    if (ev.path === 'jump' || mode === 'skip' || reduced()) {
      if (ev.path === 'jump' && mode !== 'skip' && !reduced() && lift && lift.animate) {
        // picked up and set down somewhere else (Go To Jail): lift off, vanish, reappear and drop
        var up = Math.round(260 * K);
        try { lift.animate([{ transform: hopT(el, 0), opacity: 1 }, { transform: hopT(el, 1.6), opacity: 0 }], { duration: up, easing: 'ease-in', fill: 'forwards' }); } catch (e) { /* ignore */ }
        SFX.play('whoosh');
        return wait(up).then(function () {
          tp.idx = ev.to; tp.jailed = landJailed;
          el.classList.add('snap'); placeTokens(st); void el.offsetWidth; el.classList.remove('snap');
          try {
            lift.getAnimations().forEach(function (a) { a.cancel(); });
            lift.animate([{ transform: hopT(el, 1.6), opacity: 0 }, { transform: hopT(el, 0), opacity: 1 }], { duration: Math.round(300 * K), easing: 'cubic-bezier(.5,0,.75,0)' });
          } catch (e) { /* ignore */ }
          return wait(Math.round(320 * K)).then(function () { land(el, 220); SFX.play('land'); });
        });
      }
      tp.idx = ev.to; tp.jailed = landJailed;
      el.classList.add('snap');
      placeTokens(st);
      void el.offsetWidth;
      el.classList.remove('snap');
      return Promise.resolve();
    }
    var dir = ev.path === 'back' ? -1 : 1;
    var steps = dir > 0 ? (ev.to - tp.idx + 40) % 40 : (tp.idx - ev.to + 40) % 40;
    if (ev.manual && steps > 0) return walkManual(ev, st, el, tp, dir, steps, K);
    var stepMs = Math.round((mode === 'fast' ? 70 : 165) * K);
    el.style.setProperty('--step', stepMs + 'ms');
    el.classList.add('moving');
    tp.jailed = false;
    var n = 0;
    return new Promise(function (resolve) {
      function step() {
        if (n >= steps) { el.classList.remove('moving'); placeTokens(st); land(el, Math.round(240 * Math.max(0.6, K))); SFX.play('land'); spaceFx(ev.to, 'fx-land', 800); setTimeout(resolve, Math.round(120 * K)); return; }
        n++;
        tp.idx = (tp.idx + dir + 40) % 40;
        markOccupied(st);
        var xy = tokenXY(tp.idx, 0, 1, false);
        el.style.left = xy.x.toFixed(3) + '%';
        el.style.top = xy.y.toFixed(3) + '%';
        hop(el, stepMs, n === steps);
        SFX.play('hop', Math.round(stepMs * 0.85), seatOf(st, pid));
        setTimeout(step, stepMs);
      }
      step();
    });
  }

  // ---------------------------------------------------------------- walking your own token
  // After a human player's dice roll on this device, the token waits for them: each press of the arrow key or
  // WASD key that points along the board takes one hop, until it reaches the space the dice gave.
  var WALK_KEYS = { ArrowUp: 'u', ArrowDown: 'd', ArrowLeft: 'l', ArrowRight: 'r', w: 'u', s: 'd', a: 'l', d: 'r', W: 'u', S: 'd', A: 'l', D: 'r' };
  var WALK_ARROW = { u: '↑', d: '↓', l: '←', r: '→' };
  var WALK_LETTER = { u: 'W', d: 'S', l: 'A', r: 'D' };
  function walkCentre(i) {
    var sp = G.el.spaces && G.el.spaces[i];
    if (!sp) return null;
    var b = sp.getBoundingClientRect();
    return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
  }
  function walkDirAt(i, dir) {                 // the way the next hop goes on screen, so tilted views still read right
    var a = walkCentre(i), b = walkCentre((i + dir + 40) % 40);
    if (!a || !b) return 'r';
    var dx = b.x - a.x, dy = b.y - a.y;
    return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'r' : 'l') : (dy > 0 ? 'd' : 'u');
  }
  function walkMark(w) {
    if (!G.el.spaces) return;
    G.el.spaces.forEach(function (sp) { sp.classList.remove('walk-next'); sp.classList.remove('walk-dest'); });
    if (!w || w.done) return;
    var nx = (w.tp.idx + w.dir + 40) % 40;
    if (G.el.spaces[nx]) G.el.spaces[nx].classList.add('walk-next');
    if (G.el.spaces[w.to]) G.el.spaces[w.to].classList.add('walk-dest');
  }
  function walkHint(w) {
    var hint = G.el.walkHint;
    if (!hint) return;
    if (!w || w.done) { hint.classList.remove('show'); clear(hint); return; }
    var d = walkDirAt(w.tp.idx, w.dir), left = w.steps - w.n;
    clear(hint);
    hint.appendChild(h('span', { class: 'wh-key', text: WALK_ARROW[d] }));
    hint.appendChild(h('span', { class: 'wh-or', text: 'or' }));
    hint.appendChild(h('span', { class: 'wh-key', text: WALK_LETTER[d] }));
    hint.appendChild(h('span', { text: left === 1 ? '1 space to go' : left + ' spaces to go' }));
    hint.classList.add('show');
  }
  function walkManual(ev, st, el, tp, dir, steps, K) {
    var stepMs = Math.round(150 * Math.max(0.6, K));
    el.style.setProperty('--step', stepMs + 'ms');
    el.classList.add('moving');
    tp.jailed = false;
    return new Promise(function (resolve) {
      var w = { pid: ev.pid, el: el, tp: tp, to: ev.to, dir: dir, steps: steps, n: 0, st: st, stepMs: stepMs, busyTill: 0, done: false };
      w.finish = function () {
        if (w.done) return;
        w.done = true;
        G.walk = null;
        G.walkCool = Date.now() + 600;           // a press or two too many must not reach Buy or Auction
        if (G.walkGuard) { clearInterval(G.walkGuard); G.walkGuard = null; }
        walkMark(null); walkHint(null);
        el.classList.remove('moving'); placeTokens(st);
        land(el, Math.round(240 * Math.max(0.6, K))); SFX.play('land'); spaceFx(ev.to, 'fx-land', 800);
        setTimeout(resolve, Math.round(120 * K));
      };
      w.abort = function () {                    // the game screen is going away: let the render queue move on
        if (w.done) return;
        w.done = true; G.walk = null;
        if (G.walkGuard) { clearInterval(G.walkGuard); G.walkGuard = null; }
        resolve();
      };
      w.hop = function () {
        if (w.done) return;
        w.n++;
        tp.idx = (tp.idx + dir + 40) % 40;
        markOccupied(st);
        var xy = tokenXY(tp.idx, 0, 1, false);
        el.style.left = xy.x.toFixed(3) + '%';
        el.style.top = xy.y.toFixed(3) + '%';
        hop(el, stepMs, w.n === steps);
        SFX.play('hop', Math.round(stepMs * 0.85), seatOf(st, ev.pid));
        w.busyTill = Date.now() + Math.round(stepMs * 0.55);
        if (w.n >= steps) { setTimeout(w.finish, Math.round(stepMs * 0.9)); walkMark(null); walkHint(null); return; }
        walkMark(w); walkHint(w);
      };
      w.bump = function () {                     // a key that points the wrong way: a little shake, no move
        var lift = el.querySelector('.tok-lift');
        if (lift && lift.animate && !reduced()) {
          try { lift.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(3px)' }, { transform: 'translateX(0)' }], { duration: 220 }); } catch (e) { /* ignore */ }
        }
        if (G.el.walkHint) { G.el.walkHint.classList.remove('nudge'); void G.el.walkHint.offsetWidth; G.el.walkHint.classList.add('nudge'); }
      };
      G.walk = w;
      walkMark(w); walkHint(w);
      // if the game moves on without us (an online turn timer, a reconnect), finish the walk on our own
      G.walkGuard = setInterval(function () {
        if (G.walk !== w) { clearInterval(G.walkGuard); G.walkGuard = null; return; }
        if (G.screen !== 'game' || G.queue.length > 2) { while (!w.done && w.n < w.steps) { w.n++; tp.idx = (tp.idx + dir + 40) % 40; } placeTokens(st); w.finish(); }
      }, 500);
    });
  }
  function walkKey(e) {
    var d = WALK_KEYS[e.key];
    if (!d || (G.shake && !G.shake.released)) return;      // while the dice are held, ← → add spin instead
    var t = e.target, tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable) || e.ctrlKey || e.metaKey || e.altKey) return;
    var w = G.walk;
    if (!w) {
      if (G.walkCool && Date.now() < G.walkCool && G.screen === 'game') { e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (G.modals.length) return;
    e.preventDefault(); e.stopPropagation();
    if (Date.now() < w.busyTill) return;
    if (d === walkDirAt(w.tp.idx, w.dir)) w.hop(); else w.bump();
  }
  function walkClick(e) {                       // a click on the glowing next space takes the hop too
    var w = G.walk;
    if (!w || G.modals.length) return;
    var sp = e.target && e.target.closest && e.target.closest('.sp');
    if (!sp || !G.el.spaces) return;
    var i = G.el.spaces.indexOf(sp);
    if (i < 0) return;
    e.preventDefault(); e.stopPropagation();
    if (i === (w.tp.idx + w.dir + 40) % 40 && Date.now() >= w.busyTill) w.hop(); else w.bump();
  }

  // ================================================================== SIDEBAR
  function buildSidebar() {
    var side = h('aside', { class: 'side', 'aria-label': 'Game controls' });
    G.el.headChips = h('div', { class: 'head-chips' });
    G.el.endBtn = h('button', { class: 'btn ghost sm', type: 'button', title: 'End the game now — richest player wins', 'aria-label': 'End game', onclick: askEndGame, hidden: true },
      icon('flag'), h('span', { class: 'lbl', text: 'End game' }));
    G.el.headBtns = h('div', { class: 'head-btns' },
      h('button', { class: 'btn icon ghost', type: 'button', title: 'How to play', 'aria-label': 'How to play', onclick: showHowTo }, icon('help')),
      h('button', { class: 'btn icon ghost', type: 'button', title: 'Table view and pace', 'aria-label': 'Table view and pace', onclick: openTableSettings }, icon('table')),
      muteButton(), G.el.endBtn,
      h('button', { class: 'btn ghost sm', type: 'button', title: 'Leave the game', 'aria-label': 'Leave', onclick: askLeave }, icon('leave'), h('span', { class: 'lbl', text: 'Leave' })));
    side.appendChild(h('div', { class: 'card side-head' },
      h('div', { class: 'head-top' }, h('div', { class: 'brand-mini' }, h('span', { class: 'bm-star', html: GLYPH.redstar }), h('span', { class: 'bm-t', text: TITLE() })), G.el.headBtns),
      G.el.headChips));
    G.el.banner = h('div', { class: 'banner', 'aria-live': 'polite' });
    G.el.auto = h('p', { class: 'autoplay', role: 'status', hidden: true });
    G.el.actions = h('div', { class: 'actions' });
    G.el.subActions = h('div', { class: 'sub-actions' });
    side.appendChild(h('section', { class: 'card turn-card', 'aria-label': 'Turn' }, G.el.banner, G.el.auto, G.el.actions, G.el.subActions));
    G.el.wallet = h('section', { class: 'card wallet-card', 'aria-label': 'Wallet', hidden: true });
    side.appendChild(G.el.wallet);
    G.el.plist = h('div', { class: 'plist' });
    side.appendChild(h('section', { class: 'card players-card', 'aria-label': 'Players' }, G.el.plist));
    G.el.logTabs = h('div', { class: 'log-tabs' });
    G.el.log = h('ol', { class: 'log', 'aria-label': 'Game log' });
    G.el.chatLines = h('ol', { class: 'chat-lines', 'aria-live': 'polite' });
    G.el.chatBox = h('div', { class: 'chat-box', hidden: true }, G.el.chatLines, chatInput());
    side.appendChild(h('section', { class: 'card log-card' }, G.el.logTabs, G.el.log, G.el.chatBox));
    return side;
  }
  function isCtl(pid) { return !!(pid && G.ctx && Array.isArray(G.ctx.controllable) && G.ctx.controllable.indexOf(pid) >= 0); }
  function humansHere() { return (G.ctx && Array.isArray(G.ctx.controllable)) ? G.ctx.controllable.length : 0; }
  function viewerPid(st) {                     // whose properties the Manage panel opens on
    var a = mustAct(st), cur = curPlayer(st);
    if (isCtl(a)) return a;
    if (cur && isCtl(cur.id)) return cur.id;
    var c = (G.ctx && G.ctx.controllable) || [];
    for (var i = 0; i < c.length; i++) { var p = playerOf(st, c[i]); if (p && !p.bankrupt) return c[i]; }
    return c[0] || null;
  }
  function pname(st, pid) { var p = playerOf(st, pid); return p ? p.name : 'Someone'; }
  function creditorName(st, debt) {
    if (!debt) return '';
    if (debt.creditor === 'many') return 'the other players';
    if (!debt.creditor) return 'the bank';
    return pname(st, debt.creditor);
  }
  function decisionText(st, ctlActor) {
    var a = mustAct(st), ap = playerOf(st, a), cur = curPlayer(st), s;
    if (st.trade) return ctlActor ? 'Answer ' + pname(st, st.trade.from) + '’s trade offer' : pname(st, st.trade.to) + ' is weighing a trade from ' + pname(st, st.trade.from);
    switch (st.phase) {
      case 'auction':
        s = st.auction && SPACES[st.auction.idx];
        return ctlActor ? 'Your bid for ' + (s ? s.name : 'the property') : 'Auction for ' + (s ? s.name : 'a property') + ' — ' + (ap ? ap.name : '') + ' to bid';
      case 'debt':
        if (ap && st.debt && ap.cash >= st.debt.amount) return ctlActor ? 'Hand over ' + money(st.debt.amount) + ' to ' + creditorName(st, st.debt) : ap.name + ' is paying ' + money(st.debt.amount) + ' to ' + creditorName(st, st.debt);
        return ctlActor ? 'Raise ' + money(st.debt && st.debt.amount) + ' to pay ' + creditorName(st, st.debt) : (ap ? ap.name : '') + ' must raise ' + money(st.debt && st.debt.amount);
      case 'buy':
        s = st.pending && SPACES[st.pending.idx];
        return ctlActor ? 'Buy ' + (s ? s.name : 'it') + ' for ' + money(s && s.price) + ', or auction it' : (ap ? ap.name : '') + ' is deciding on ' + (s ? s.name : 'a property');
      case 'preRoll':
        if (cur && cur.inJail) return ctlActor ? 'In jail — pay ' + money(RULES.jailFine || 50) + ', use a card, or roll for doubles' : (cur.name + ' is in jail');
        return ctlActor ? 'Roll the dice' : 'About to roll';
      case 'postRoll':
        if (st.canRollAgain) return ctlActor ? 'Doubles! Roll again' : 'Rolled doubles — rolling again';
        return ctlActor ? 'Build, trade, or end your turn' : 'Finishing the turn';
      case 'gameOver': return 'Game over';
    }
    return '';
  }
  function renderSidebar(st, ctx) {
    guard('head', function () { renderHead(st, ctx); });
    guard('banner', function () { renderBanner(st); });
    guard('actions', function () { renderActions(st); });
    guard('wallet', function () { renderWallet(st); });
    guard('players', function () { renderPlayers(st); });
    guard('log', function () { renderLog(st, ctx); });
  }
  function renderHead(st, ctx) {
    if (G.el.endBtn) G.el.endBtn.hidden = !(ctx.canEndGame && st.phase !== 'gameOver');
    var chips = G.el.headChips;
    clear(chips);
    var o = st.options || {};
    var round = st.round || 1;
    chips.appendChild(h('span', { class: 'chip', title: 'Round' }, icon('rounds'), h('span', { text: 'Round ' + round + (o.roundLimit ? ' / ' + o.roundLimit : '') })));
    G.el.timer = null;
    if (o.endsAt) {
      G.el.timer = h('span', { class: 'chip timer', title: 'Time limit' }, icon('clock'), G.el.timerTxt = h('span'));
      chips.appendChild(G.el.timer);
      tickTimer();
    }
    if (o.freeParking) chips.appendChild(h('span', { class: 'chip pot-chip', title: 'Free Parking jackpot' }, icon('coin'), h('span', { text: 'Jackpot ' + money(st.pot || 0) })));
    if (ctx.mode && ctx.mode !== 'local') {
      if (ctx.spectator) chips.appendChild(h('span', { class: 'chip', title: 'You joined after the game started' }, icon('eye'), h('span', { text: 'Watching' })));
      if (ctx.code) chips.appendChild(h('button', { class: 'chip code-chip', type: 'button', title: 'Copy room code', onclick: copyCode }, h('span', { text: 'Room ' + String(ctx.code) }), icon('copy')));
      var cs = ctx.connection || 'ok';
      chips.appendChild(h('span', { class: 'chip conn ' + cs }, h('span', { class: 'conn-dot ' + (cs === 'ok' ? 'on' : cs === 'lost' ? 'off' : 'mid') }),
        h('span', { text: cs === 'ok' ? 'Connected' : cs === 'lost' ? 'Connection lost' : 'Reconnecting…' })));
    }
  }
  function tickTimer() {
    if (!G.el.timerTxt || !G.state) return;
    var end = G.state.options && G.state.options.endsAt;
    if (!end) return;
    var left = Math.max(0, Math.round((end - Date.now()) / 1000));
    var m = Math.floor(left / 60), s = left % 60;
    G.el.timerTxt.textContent = left > 0 ? (m + ':' + (s < 10 ? '0' : '') + s + ' left') : (G.state.phase === 'gameOver' ? 'Time’s up' : 'Time’s up — last turn');
    G.el.timer.classList.toggle('low', left > 0 && left <= 120);
    G.el.timer.classList.toggle('out', left <= 0);
  }
  var AUTO_SHOW_S = 20;
  function tickAuto() {
    var el = G.el.auto;
    if (!el) return;
    var st = G.state, at = G.ctx && G.ctx.autoPlayAt;
    var left = (typeof at === 'number') ? Math.ceil((at - Date.now()) / 1000) : null;
    if (!st || st.phase === 'gameOver' || left === null || left > AUTO_SHOW_S) { el.hidden = true; return; }
    var actor = mustAct(st), mine = isCtl(actor), who = pname(st, actor), n = Math.max(0, left);
    var txt = mine ? (n > 0 ? 'Auto-play in ' + n + ' s — make your move' : 'Auto-playing your move…')
      : (n > 0 ? who + '’s move auto-plays in ' + n + ' s' : 'Auto-playing ' + who + '’s move…');
    var cls = 'autoplay ' + (mine ? 'mine' : 'theirs') + (mine && n <= 5 ? ' urgent' : '');
    if (el.className !== cls) el.className = cls;
    if (el.getAttribute('data-t') !== txt) {
      el.setAttribute('data-t', txt);
      clear(el); el.appendChild(icon('timer')); el.appendChild(h('span', { text: txt }));
    }
    el.hidden = false;
  }
  function renderBanner(st) {
    var b = G.el.banner;
    clear(b);
    var cur = curPlayer(st);
    if (!cur) return;
    if (st.phase === 'gameOver') {
      var w = playerOf(st, st.winner);
      b.style.setProperty('--pc', safeColor(w ? w.color : INK));
      if (w) b.appendChild(tokenDisc(w.token, w.color, 'md'));
      b.appendChild(h('div', { class: 'banner-txt' }, h('div', { class: 'banner-title' }, w ? h('span', { class: 'bn-name', style: { color: nameColor(w.color) }, text: w.name }) : null, h('span', { text: w ? ' wins!' : 'Game over' })),
        h('div', { class: 'banner-sub', text: endReason(st).text })));
      return;
    }
    var actor = mustAct(st), ctl = isCtl(actor), ap = playerOf(st, actor) || cur;
    b.style.setProperty('--pc', safeColor(cur.color));
    b.appendChild(tokenDisc(cur.token, cur.color, 'md'));
    var title = h('div', { class: 'banner-title' }, h('span', { class: 'bn-name', style: { color: nameColor(cur.color) }, text: cur.name }), h('span', { text: '’s turn' }));
    var sub = decisionText(st, ctl), lead = null;
    var subEl = h('div', { class: 'banner-sub' });
    if (ctl && humansHere() > 1) lead = h('b', { class: 'who', style: { color: nameColor(ap.color) }, text: ap.name + ' — ' });
    else if (ctl && actor !== cur.id) lead = h('b', { class: 'who', text: 'You — ' });
    if (lead) { subEl.appendChild(lead); sub = sub.charAt(0).toLowerCase() + sub.slice(1); }      // "Maya — your bid for …"
    subEl.appendChild(doc.createTextNode(sub));
    b.appendChild(h('div', { class: 'banner-txt' }, title, subEl));
  }
  function actBtn(label, cls, key, fn, ico, extra) {
    var b = h('button', { class: 'btn act ' + cls, type: 'button', title: extra && extra.title, 'data-fk': 'act-' + label, onclick: function () { if (G.busy || G.animating) return; fn(); } },
      ico ? icon(ico) : null, h('span', { class: 'lbl', text: label }), key ? h('kbd', { text: key }) : null);
    if (extra && extra.disabled) { b.disabled = true; b.setAttribute('data-off', '1'); }
    return b;
  }
  // Roll: press and hold to shake the dice in your hand, let go to throw. A plain click throws straight away.
  function rollBtn(label, actor) {
    var b = actBtn(label, 'primary roll-btn', 'Space', function () {
      if (G.shakeThrownAt && Date.now() - G.shakeThrownAt < 700) return;     // the release already rolled
      act(actor, { type: 'roll' });
    }, 'dice');
    b.title = 'Hold to shake, let go to throw';
    b.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || G.busy || G.animating || b.disabled) return;
      startShake(actor, 'pointer', e.clientX);
    });
    return b;
  }
  // ---- flick to roll: press anywhere on the board, swipe and let go. The dice jump into your hand as you drag
  // and fly off as you release, harder for a faster flick. A short tap still opens the space under it.
  function setFlick(pid) {
    G.flickActor = pid || null;
    var on = !!pid && !G.busy && !G.animating;
    if (G.el.board) G.el.board.classList.toggle('can-flick', on);
    if (G.el.flickHint) G.el.flickHint.classList.toggle('show', on);
  }
  function flickDown(e) {
    if (e.button !== 0 || !G.flickActor || G.busy || G.animating || G.shake || G.flick) return;
    G.flick = { id: e.pointerId, pid: G.flickActor, x0: e.clientX, y0: e.clientY, live: false, pts: [{ x: e.clientX, y: e.clientY, t: Date.now() }] };
    root.addEventListener('pointermove', flickMove, true);
    root.addEventListener('pointerup', flickUp, true);
    root.addEventListener('pointercancel', flickUp, true);
  }
  function flickMove(e) {
    var f = G.flick;
    if (!f || e.pointerId !== f.id) return;
    var now = Date.now();
    f.pts.push({ x: e.clientX, y: e.clientY, t: now });
    while (f.pts.length > 2 && now - f.pts[0].t > 110) f.pts.shift();
    if (!f.live && Math.sqrt(Math.pow(e.clientX - f.x0, 2) + Math.pow(e.clientY - f.y0, 2)) > 16) {
      f.live = true;
      hideTip();
      if (G.el.board) G.el.board.classList.add('flicking');
      if (G.el.flickHint) G.el.flickHint.classList.remove('show');
      startShake(f.pid, 'flick');
    }
    if (f.live && e.cancelable) e.preventDefault();
  }
  function flickUp(e) {
    var f = G.flick;
    if (!f || e.pointerId !== f.id) return;
    G.flick = null;
    root.removeEventListener('pointermove', flickMove, true);
    root.removeEventListener('pointerup', flickUp, true);
    root.removeEventListener('pointercancel', flickUp, true);
    if (G.el.board) G.el.board.classList.remove('flicking');
    if (!f.live) return;
    G.flickedAt = Date.now();
    if (e.type === 'pointercancel') { endShake(true); setFlick(G.flickActor); return; }
    var a = f.pts[0], dist = Math.sqrt(Math.pow(e.clientX - a.x, 2) + Math.pow(e.clientY - a.y, 2));
    var speed = dist / Math.max(16, Date.now() - a.t);                // px per ms over the last tenth of a second
    if (G.shake && G.shake.src === 'flick') {
      G.shake.flickPower = Math.max(0.3, Math.min(1, 0.3 + speed / 2.4));
      G.shake.flickSpin = Math.max(-1, Math.min(1, (e.clientX - a.x) / Math.max(30, dist) * 1.2));   // a sideways flick spins
      throwHeld('flick'); return;
    }
    if (legal(G.state, f.pid).indexOf('roll') >= 0) act(f.pid, { type: 'roll' });   // reduced motion: no shake, just roll
  }
  function throwHeld(src) {
    if (!G.shake || G.shake.src !== src || G.shake.released) return;
    var pid = G.shake.pid;
    releaseShake();
    G.shakeThrownAt = Date.now();
    var L = legal(G.state, pid);
    if (L.indexOf('roll') < 0 || G.busy || G.animating) { endShake(true); return; }
    var a = { type: 'roll' }, sk = G.shake && G.shake.skill;
    if (sk) { a.power = sk.power; a.spin = sk.spin; }
    act(pid, a);
  }
  function act(pid, action) {
    if (!pid || !action) return;
    if (G.busy) { toast('Hang on — waiting for the host…', 'info'); return; }
    if (G.animating) return;
    fire('onAction', pid, action);
  }
  // Your own bills (whoever is playing at this screen): tap a bill to break it at the bank, Tidy swaps the
  // whole wallet for the fewest bills, and the sort order is remembered on this device.
  function renderWallet(st) {
    var el = G.el.wallet;
    if (!el) return;
    var vp = viewerPid(st), p = playerOf(st, vp);
    var show = !!(p && !p.bankrupt && isCtl(vp) && exactFor(st, vp) && st.phase !== 'gameOver');
    el.hidden = !show;
    if (!show) { clear(el); return; }
    var w = walletOf(p), fk = doc.activeElement && el.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-fk') : null;
    clear(el);
    var L = legal(st, vp), canBreak = L.indexOf('breakBill') >= 0, canTidy = L.indexOf('tidyBills') >= 0;
    var low = store.get('wct.billsort') === 'low';
    el.appendChild(h('div', { class: 'wallet-head' },
      h('span', { class: 'mini-h', text: (humansHere() > 1 ? p.name + '’s' : 'Your') + ' wallet' }), h('b', { class: 'wallet-tot', text: money(sumBills(w)) }),
      h('span', { class: 'wallet-btns' },
        h('button', { class: 'btn ghost xs', type: 'button', 'data-fk': 'w-sort', title: 'Sort the bills', onclick: function () { store.set('wct.billsort', low ? 'high' : 'low'); renderWallet(G.state); } }, low ? '$1 first' : '$500 first'),
        (function () {
          var b = h('button', { class: 'btn ghost xs', type: 'button', 'data-fk': 'w-tidy', title: canTidy ? 'Swap for the fewest bills' : 'Already as few bills as can be',
            onclick: function () { if (!G.busy && !G.animating) act(vp, { type: 'tidyBills' }); } }, 'Tidy');
          if (!canTidy) { b.disabled = true; b.setAttribute('data-off', '1'); }
          return b;
        })())));
    var row = h('div', { class: 'wallet-row' });
    billOrder().forEach(function (k) {
      var v = DEN[k], n = w[k];
      if (!n) return;
      var br = v > 1 && canBreak;
      row.appendChild(billStack(v, n, br ? { onClick: function () { act(vp, { type: 'breakBill', denom: v }); }, title: 'Break a $' + v + ' into ' + BREAK_TXT[v], label: 'Break a $' + v + ' bill (you have ' + n + ')', fk: 'w-' + v }
        : { title: v > 1 ? 'Break bills when no trade is waiting' : '$1 bills' }));
    });
    if (!row.children.length) row.appendChild(h('span', { class: 'wallet-empty', text: 'Empty' }));
    el.appendChild(row);
    if (canBreak) el.appendChild(h('p', { class: 'wallet-hint', text: 'Tap a bill to break it into smaller ones.' }));
    if (fk) refocus(el, fk);
  }
  function renderActions(st) {
    var box = G.el.actions, sub = G.el.subActions, ae = doc.activeElement;
    var fk = ae && (box.contains(ae) || sub.contains(ae)) ? ae.getAttribute('data-fk') : null;
    clear(box); clear(sub);
    if (fk) setTimeout(function () { if (!doc.activeElement || doc.activeElement === doc.body) refocus(G.el.side, fk); }, 0);
    if (st.phase === 'gameOver') {
      setFlick(null);
      box.appendChild(actBtn('See results', 'primary', null, function () { showGameOver(st, true); }, 'trophy'));
      box.appendChild(actBtn('Back to menu', 'secondary', null, function () { fire('onLeave'); }, 'leave'));
      refreshDisabled();
      return;
    }
    var actor = mustAct(st), ctl = isCtl(actor), L = ctl ? legal(st, actor) : [];
    var has = function (t) { return L.indexOf(t) >= 0; };
    setFlick(ctl && has('roll') ? actor : null);
    if (!ctl) {
      box.appendChild(h('p', { class: 'waiting' }, icon('hourglass'), h('span', { text: 'Waiting for ' + pname(st, actor) + '…' })));
    } else {
      var me = playerOf(st, actor);
      if (has('roll')) box.appendChild(rollBtn(st.phase === 'postRoll' ? 'Roll again' : (me && me.inJail ? 'Roll for doubles' : 'Roll dice'), actor));
      if (st.phase === 'buy' && st.pending) {
        var sp = SPACES[st.pending.idx] || {};
        box.appendChild(actBtn('Buy ' + money(sp.price), 'primary', 'B', function () { act(actor, { type: 'buy' }); }, null,
          has('buy') ? null : { disabled: true, title: 'Not enough cash — raise money or auction it' }));
        if (has('auction')) box.appendChild(actBtn('Auction', 'secondary', 'A', function () { act(actor, { type: 'auction' }); }));
      }
      if (has('payJail')) box.appendChild(actBtn('Pay ' + money(RULES.jailFine || 50) + ' bail', 'secondary', null, function () { act(actor, { type: 'payJail' }); }, 'coin'));
      if (has('useJailCard')) box.appendChild(actBtn('Use jail card', 'secondary', null, function () { act(actor, { type: 'useJailCard' }); }, 'card'));
      if (st.phase === 'auction') box.appendChild(h('p', { class: 'hint-line' }, icon('info'), h('span', { text: 'Bid or pass in the auction panel on the board.' })));
      if (st.phase === 'debt' && st.debt && st.debt.pid === actor) {
        box.appendChild(actBtn((has('payDebt') ? 'Count out ' : 'Pay ') + money(st.debt.amount), has('payDebt') ? 'secondary' : 'primary', null, function () { act(actor, { type: 'payDebt' }); }, 'coin',
          has('payDebt') ? { title: 'Hand over the fewest bills that cover it — or pick your own bills on the board' } : { disabled: true, title: 'Raise more cash first' }));
        if (has('bankrupt')) box.appendChild(actBtn('Declare bankruptcy', 'danger', null, function () { askBankrupt(actor); }));
      }
      if (st.trade && st.trade.to === actor) box.appendChild(h('p', { class: 'hint-line' }, icon('trade'), h('span', { text: 'Review the offer on the board.' })));
      if (has('endTurn')) box.appendChild(actBtn('End turn', 'primary', 'Space', function () { act(actor, { type: 'endTurn' }); }));
    }
    // a proposer waiting on their offer may withdraw it
    if (st.trade && isCtl(st.trade.from) && st.trade.from !== actor) {
      box.appendChild(actBtn('Cancel offer', 'secondary', null, function () { act(st.trade.from, { type: 'cancelTrade' }); }, 'close'));
    }
    // secondary: Manage + Trade
    var vp = viewerPid(st), vplayer = playerOf(st, vp);
    if (vplayer && !vplayer.bankrupt) {
      var owns = propsOf(st, vp).length > 0;
      sub.appendChild(actBtn('Manage', 'ghost', 'M', function () { openManage(vp); }, 'manage', owns ? null : { disabled: true, title: 'You don’t own any property yet' }));
      var cur = curPlayer(st), canTrade = cur && isCtl(cur.id) && legal(st, cur.id).indexOf('proposeTrade') >= 0;
      sub.appendChild(actBtn('Trade', 'ghost', 'T', function () { openTrade(cur.id); }, 'trade', canTrade ? null : { disabled: true, title: 'You can propose trades on your own turn, before or after rolling' }));
    }
    var canTalk = G.ctx && !G.ctx.spectator && (G.ctx.mode !== 'local' || localSpeaker(st));
    if (canTalk && st.phase !== 'gameOver') sub.appendChild(talkButton());
    refreshDisabled();
  }
  function refreshDisabled() {
    var off = G.busy || G.animating;
    [].forEach.call(doc.querySelectorAll('.act, .stage .sbtn'), function (b) {
      if (b.getAttribute('data-off') === '1') { b.disabled = true; return; }
      b.disabled = off;
    });
    if (G.el.side) G.el.side.classList.toggle('is-busy', !!G.busy);
    if (!G.flick) setFlick(G.flickActor);
  }
  function propsOf(st, pid) {
    var r = ecall('propsOf', [st, pid], null);
    if (Array.isArray(r)) return r;
    return (DATA.OWNABLE || []).filter(function (i) { return propOf(st, i).owner === pid; });
  }
  function renderPlayers(st) {
    var list = G.el.plist;
    if (!G.prow) G.prow = {};
    var cur = curPlayer(st), actor = mustAct(st);
    var ids = st.players.map(function (p) { return p.id; }).join(',');
    if (list.getAttribute('data-ids') !== ids) { clear(list); G.prow = {}; list.setAttribute('data-ids', ids); }
    list.classList.toggle('two', st.players.length > 3);
    st.players.forEach(function (p) {
      var r = G.prow[p.id];
      if (!r) {
        r = { el: h('button', { class: 'prow', type: 'button', onclick: function () { openPortfolio(p.id); } }) };
        r.disc = h('span', { class: 'pr-disc' });
        r.name = h('span', { class: 'pr-nm' });
        r.tags = h('span', { class: 'pr-tags' });
        r.chips = h('span', { class: 'pr-chips' });
        r.cash = h('span', { class: 'pr-cash' });
        r.nw = h('span', { class: 'pr-nw' });
        r.el.appendChild(r.disc);
        r.el.appendChild(h('span', { class: 'pr-main' }, h('span', { class: 'pr-top' }, r.name, r.tags), r.chips));
        r.el.appendChild(h('span', { class: 'pr-money' }, r.cash, r.nw));
        list.appendChild(r.el);
        G.prow[p.id] = r;
        G.cashShown[p.id] = p.cash;
        r.cash.textContent = cashTxt(st, p);
      }
      r.el.style.setProperty('--pc', safeColor(p.color));
      r.el.classList.toggle('cur', !!(cur && cur.id === p.id && st.phase !== 'gameOver'));
      r.el.classList.toggle('acting', actor === p.id && st.phase !== 'gameOver');
      r.el.classList.toggle('bk', !!p.bankrupt);
      r.el.setAttribute('aria-label', p.name + ', ' + (exactFor(st, p.id) ? money(p.cash) : 'about ' + roughCash(p.cash)) + (p.bankrupt ? ', bankrupt' : '') + (p.inJail ? ', in jail' : '') + '. Show portfolio.');
      if (r.disc.getAttribute('data-k') !== p.token + p.color) { clear(r.disc); r.disc.appendChild(tokenDisc(p.token, p.color, 'md')); r.disc.setAttribute('data-k', p.token + p.color); }
      r.name.textContent = p.name;
      var nmWord = String(p.name || '').split(/\s+/).reduce(function (m, w) { return Math.max(m, w.length); }, 0);
      r.name.classList.toggle('long', nmWord >= 10 && nmWord < 13);
      r.name.classList.toggle('xlong', nmWord >= 13);
      r.name.style.color = '';
      clear(r.tags);
      if (G.ctx && G.ctx.mode !== 'local' && isCtl(p.id)) r.tags.appendChild(h('span', { class: 'tag you', text: 'You' }));
      if (p.isBot) r.tags.appendChild(h('span', { class: 'tag bot', title: 'Computer player' }, icon('bot')));
      if (p.inJail && !p.bankrupt) r.tags.appendChild(h('span', { class: 'tag jail', title: 'In jail' }, icon('bars'), 'Jail'));
      if (p.jailCards && p.jailCards.length) r.tags.appendChild(h('span', { class: 'tag jcard', title: 'Get Out of Jail Free cards' }, icon('card'), String(p.jailCards.length)));
      if (p.bankrupt) r.tags.appendChild(h('span', { class: 'tag bk', text: 'Bankrupt' }));
      var cm = G.ctx && G.ctx.connected;
      if (cm && !p.isBot && !p.bankrupt && Object.prototype.hasOwnProperty.call(cm, p.id)) {
        r.tags.appendChild(h('span', { class: 'conn-dot ' + (cm[p.id] ? 'on' : 'off'), title: cm[p.id] ? 'Connected' : 'Disconnected' }, h('span', { class: 'sr', text: cm[p.id] ? 'Connected' : 'Disconnected' })));
      }
      // property chips by colour group
      clear(r.chips);
      var mine = propsOf(st, p.id);
      GROUP_ORDER.forEach(function (gk) {
        var g = GROUPS[gk]; if (!g) return;
        var owned = g.members.filter(function (i) { return mine.indexOf(i) >= 0; });
        if (!owned.length) return;
        var full = owned.length === g.members.length;
        var grp = h('span', { class: 'chipgrp' + (full ? ' full' : ''), title: g.name + ': ' + owned.map(function (i) { return SPACES[i].name; }).join(', ') });
        owned.forEach(function (i) {
          var pr = propOf(st, i);
          var inc = G.incoming && G.incoming[i] && Date.now() < G.incoming[i];
          grp.appendChild(h('span', { class: 'pchip' + (pr.mortgaged ? ' mort' : '') + (pr.houses ? ' built' : '') + (inc ? ' incoming' : '') + (G.justBought && G.justBought[i] === p.id ? ' fresh' : ''), 'data-idx': String(i), style: { '--gc': g.color } }));
        });
        r.chips.appendChild(grp);
      });
      if (!mine.length && !p.bankrupt) r.chips.appendChild(h('span', { class: 'pr-none', text: 'No property yet' }));
      r.nw.textContent = p.bankrupt ? 'Out' : 'Worth ' + worthTxt(st, p);
      r.cash.classList.toggle('rough', !exactFor(st, p.id));
      countCash(p.id, p.cash, r.cash, exactFor(st, p.id) ? null : roughCash);
    });
    renderBubbles();
  }
  // quick-chat lines float next to the speaker's name for a few seconds
  var BUBBLE_MS = 7000;
  function renderBubbles() {
    if (!G.prow || !G.state || G.screen !== 'game') return;
    var chat = (G.ctx && Array.isArray(G.ctx.chat)) ? G.ctx.chat : [], now = Date.now(), latest = {}, next = Infinity;
    if (!G.chatFirst) G.chatFirst = {};
    chat.forEach(function (l) {
      if (!l || !l.pid) return;
      var k = l.pid + '|' + (l.at || '') + '|' + l.text;
      if (!Object.prototype.hasOwnProperty.call(G.chatFirst, k)) {
        G.chatFirst[k] = G.chatPrimed ? now : 0;   // lines from before we joined don't pop up
        if (G.chatPrimed) say(l.pid, String(l.text || ''));
      }
      latest[l.pid] = { k: k, text: String(l.text || '').slice(0, 80) };
    });
    G.chatPrimed = true;
    Object.keys(G.prow).forEach(function (pid) {
      var r = G.prow[pid], L = latest[pid], show = !!(L && now - G.chatFirst[L.k] < BUBBLE_MS);
      if (!r.bubble) { r.bubble = h('span', { class: 'bubble', 'aria-hidden': 'true', hidden: true }); r.chips.parentNode.appendChild(r.bubble); }
      if (show) { if (r.bubble.textContent !== L.text) r.bubble.textContent = L.text; next = Math.min(next, G.chatFirst[L.k] + BUBBLE_MS - now); }
      r.bubble.hidden = !show;
      r.chips.hidden = show;
    });
    if (G.bubbleTimer) clearTimeout(G.bubbleTimer);
    G.bubbleTimer = next < Infinity ? setTimeout(function () { guard('bubbles', renderBubbles); }, next + 60) : null;
  }
  function countCash(pid, to, el, rough) {
    var from = G.cashShown[pid];
    if (from === undefined) from = to;
    if (from === to) { if (!(G.cashAnim && G.cashAnim[pid])) el.textContent = rough ? rough(to) : money(to); return; }
    G.cashShown[pid] = to;
    var row = el.closest('.prow');
    if (row) {
      var d = to - from;
      setTimeout(function () {
        row.classList.remove('up', 'down'); void row.offsetWidth; row.classList.add(d > 0 ? 'up' : 'down');
        var chip = rough ? null : h('span', { class: 'delta ' + (d > 0 ? 'up' : 'down'), text: (d > 0 ? '+' : '−') + money(Math.abs(d)) });
        if (chip && el.parentNode) el.parentNode.appendChild(chip);
        setTimeout(function () { if (chip && chip.parentNode) chip.parentNode.removeChild(chip); }, 1500);
      }, G.cashLag || 0);
    }
    if (G.cashAnim[pid]) { cancelAnimationFrame(G.cashAnim[pid]); G.cashAnim[pid] = null; }
    if (!G.cashWait) G.cashWait = {};
    if (G.cashWait[pid]) { clearTimeout(G.cashWait[pid]); G.cashWait[pid] = null; }
    if (rough || reduced()) { el.textContent = rough ? rough(to) : money(to); return; }
    var lag = G.cashLag || 0, t0, dur = 650;
    function frame(t) {
      if (t0 === undefined) t0 = t;
      var k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
      el.textContent = money(from + (to - from) * e);
      if (k < 1) G.cashAnim[pid] = requestAnimationFrame(frame); else { el.textContent = money(to); G.cashAnim[pid] = null; }
    }
    var go = function () { G.cashWait[pid] = null; G.cashAnim[pid] = requestAnimationFrame(frame); };
    if (lag > 0) G.cashWait[pid] = setTimeout(go, lag); else go();
  }
  // ================================================================== AT THE TABLE: paper money, deeds in hand, table talk
  // Everything here is cosmetic and runs on a fixed layer over the game screen (G.el.fx). It reads the applied
  // state's events and never changes the game.
  function fxBox(el) {
    if (!el || !el.getBoundingClientRect) return null;
    var r = el.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }
  function bankSpot() { return fxBox(G.el.overlay); }
  function potSpot() { return fxBox(G.el.spaces && G.el.spaces[20]); }
  function spaceSpot(i) { return fxBox(G.el.spaces && G.el.spaces[i]); }
  function cashSpot(pid) { var r = G.prow && G.prow[pid]; return r ? fxBox(r.cash) : null; }
  function handSpot(pid) { var r = G.prow && G.prow[pid]; return r ? (fxBox(r.chips.hidden ? r.el : r.chips) || fxBox(r.el)) : null; }
  function deckTop(deck) { return doc.querySelector('.board .deck-' + deck + ' .deck-card.d1'); }
  function backlogMode() { var b = G.queue.length; return b > 5 ? 'skip' : b > 1 ? 'fast' : 'normal'; }
  // carry a node along an arc from one screen point to another, then remove it
  function fly(node, from, to, o) {
    o = o || {};
    var layer = G.el.fx;
    if (!layer || !from || !to || !node.animate) return Promise.resolve();
    layer.appendChild(node);
    var w = node.offsetWidth, hh = node.offsetHeight;
    var dx = to.x - from.x, dy = to.y - from.y;
    var arc = o.arc != null ? o.arc : Math.min(120, 30 + Math.sqrt(dx * dx + dy * dy) * 0.22);
    var r0 = o.r0 || 0, r1 = o.r1 || 0, s0 = o.s0 || 1, s1 = o.s1 || 1;
    var offs = [0, 0.07, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 1];
    var frames = offs.map(function (f) {
      var x = from.x + dx * f - w / 2, y = from.y + dy * f - arc * 4 * f * (1 - f) - hh / 2;
      return { offset: f, opacity: f === 0 ? 0 : (f === 1 && !o.keep ? 0 : 1),
        transform: 'translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px) rotate(' + (r0 + (r1 - r0) * f).toFixed(1) + 'deg) scale(' + (s0 + (s1 - s0) * f).toFixed(3) + ')' };
    });
    return new Promise(function (resolve) {
      var finished = false, a = null;
      var done = function () { if (finished) return; finished = true; if (node.parentNode) node.parentNode.removeChild(node); resolve(); };
      try { a = node.animate(frames, { duration: o.dur || 600, delay: o.delay || 0, easing: o.easing || 'cubic-bezier(.35,.1,.25,1)', fill: 'both' }); } catch (e) { a = null; }
      if (!a) { done(); return; }
      a.onfinish = done; a.oncancel = done;
      setTimeout(done, (o.delay || 0) + (o.dur || 600) + 500);
    });
  }

  // ---------------------------------------------------------------- paper money
  var BILLS = [{ v: 500, c: '#f7b955' }, { v: 100, c: '#f1e2a8' }, { v: 50, c: '#a6dcf3' }, { v: 20, c: '#b3e3a8' },
    { v: 10, c: '#fbe88f' }, { v: 5, c: '#f7bfd6' }, { v: 1, c: '#ffffff' }];
  function billsFor(amount) {
    var out = [], left = Math.round(amount);
    BILLS.forEach(function (b) { while (left >= b.v && out.length < 6) { out.push(b); left -= b.v; } });
    if (!out.length) out.push(BILLS[BILLS.length - 1]);
    return out;
  }
  function billNode(b) {
    return h('div', { class: 'bill', 'aria-hidden': 'true', style: { '--bc': b.c } },
      h('span', { class: 'bill-s', html: GLYPH.redstar }), h('span', { class: 'bill-v', text: '$' + b.v }), h('span', { class: 'bill-s', html: GLYPH.redstar }));
  }
  // ---------------------------------------------------------------- paper money in hand
  var DEN = [1, 5, 10, 20, 50, 100, 500];
  function billOf(v) { for (var i = 0; i < BILLS.length; i++) if (BILLS[i].v === v) return BILLS[i]; return BILLS[BILLS.length - 1]; }
  function walletOf(p) {
    var w = p ? ecall('walletOf', [p], null) : null;
    return Array.isArray(w) && w.length === DEN.length ? w.slice() : DEN.map(function () { return 0; });
  }
  function sumBills(b) { var t = 0; for (var k = 0; k < DEN.length; k++) t += (b[k] | 0) * DEN[k]; return t; }
  function billOrder() { var o = [0, 1, 2, 3, 4, 5, 6]; return store.get('wct.billsort') === 'low' ? o : o.reverse(); }
  var BREAK_TXT = { 5: 'five $1s', 10: 'two $5s', 20: 'two $10s', 50: 'two $20s and a $10', 100: 'two $50s', 500: 'five $100s' };
  // a little stack of one denomination, with a count; onClick makes it a button
  function billStack(v, n, opts) {
    opts = opts || {};
    var pile = h('span', { class: 'bstack-pile' });
    for (var k = 0; k < Math.min(n, 3); k++) { var b = billNode(billOf(v)); b.classList.add('mini'); b.style.setProperty('--k', k); pile.appendChild(b); }
    var kids = [pile, h('span', { class: 'bstack-n', text: '×' + n })];
    if (!opts.onClick) return h('span', { class: 'bstack', title: opts.title || '' }, kids);
    var btn = h('button', { class: 'bstack', type: 'button', title: opts.title || '', 'aria-label': opts.label || ('$' + v + ' bills: ' + n), 'data-fk': opts.fk || ('bs-' + v),
      onclick: function () { if (G.busy || G.animating) return; opts.onClick(); } }, kids);
    if (opts.disabled) { btn.disabled = true; btn.setAttribute('data-off', '1'); }
    return btn;
  }
  function hasMoneyEvents(st) {
    return (st.events || []).some(function (ev) {
      return ev && (ev.type === 'pay' || ev.type === 'passGo' || ev.type === 'buy' || ev.type === 'build' || ev.type === 'sell' || ev.type === 'mortgage' || (ev.type === 'auctionEnd' && ev.winner));
    });
  }
  // how long the counters in the player list wait, so they tick as the bills land
  function cashLagFor(st) {
    var mode = backlogMode();
    if (mode === 'skip' || reduced() || !hasMoneyEvents(st)) return 0;
    return Math.round(520 * paceK(mode));
  }
  function moneyFlights(st, prev) {
    var mode = backlogMode();
    if (mode === 'skip' || reduced() || !G.el.fx) return;
    var K = paceK(mode), list = [];
    var add = function (amount, from, to, bills) { if (amount > 0 && from && to && list.length < 6) list.push({ amount: amount, from: from, to: to, bills: bills }); };
    // a player paying out of pocket hands over bills from their own wallet (as it stood before),
    // and any change flies back from the bank
    var wallets = {};
    var outOf = function (pid, amount, dest) {
      var src = cashSpot(pid);
      if (!(pid in wallets)) wallets[pid] = walletOf(prev ? playerOf(prev, pid) : null);
      var w = wallets[pid], give = ecall('pickBills', [w, amount], null);
      if (!give) { add(amount, src, dest); return; }
      var handed = [], paid = 0;
      DEN.forEach(function (v, k) { paid += (give[k] | 0) * v; w[k] -= give[k] | 0; for (var n = 0; n < (give[k] | 0) && handed.length < 8; n++) handed.unshift(billOf(v)); });
      add(amount, src, dest, handed);
      if (paid > amount) {
        var ch = ecall('billsFor', [paid - amount], null), back = [];
        if (ch) DEN.forEach(function (v, k) { w[k] += ch[k] | 0; for (var n = 0; n < (ch[k] | 0) && back.length < 6; n++) back.unshift(billOf(v)); });
        add(paid - amount, bankSpot(), src, back);
      }
    };
    // a hand-over flies the very bills that were handed over (and the change comes back)
    var hand = null;
    (st.events || []).forEach(function (ev) { if (ev && ev.type === 'handover' && ev.to !== 'many') hand = ev; });
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      var g, mv;
      if (hand && ev.type === 'pay' && ev.from === hand.pid && ev.amount === hand.amount) {
        var dest = ev.to ? cashSpot(ev.to) : (ev.toPot ? potSpot() : bankSpot()), src = cashSpot(hand.pid), handed = [];
        DEN.forEach(function (v, k) { for (var n = 0; n < (hand.bills[k] | 0) && handed.length < 8; n++) handed.unshift(billOf(v)); });
        add(ev.amount, src, dest, handed);
        if (sumBills(hand.change || []) > 0) {
          var back = [];
          DEN.forEach(function (v, k) { for (var n = 0; n < (hand.change[k] | 0) && back.length < 6; n++) back.unshift(billOf(v)); });
          add(sumBills(hand.change), bankSpot(), src, back);
        }
        hand = null;
        return;
      }
      switch (ev.type) {
        case 'pay':
          if (ev.from) outOf(ev.from, ev.amount, ev.to ? cashSpot(ev.to) : (ev.toPot ? potSpot() : bankSpot()));
          else add(ev.amount, ev.pot ? potSpot() : bankSpot(), ev.to ? cashSpot(ev.to) : (ev.toPot ? potSpot() : bankSpot()));
          break;
        case 'passGo': add(RULES.goSalary || 200, spaceSpot(0), cashSpot(ev.pid)); break;
        case 'buy': outOf(ev.pid, ev.price, spaceSpot(ev.idx)); break;
        case 'auctionEnd': if (ev.winner) outOf(ev.winner, ev.price, bankSpot()); break;
        case 'build':
          g = GROUPS[(SPACES[ev.idx] || {}).group];
          if (g && g.houseCost) outOf(ev.pid, g.houseCost, spaceSpot(ev.idx));
          break;
        case 'sell':
          g = GROUPS[(SPACES[ev.idx] || {}).group];
          if (g && g.houseCost) add(Math.round(g.houseCost / 2), spaceSpot(ev.idx), cashSpot(ev.pid));
          break;
        case 'mortgage':
          mv = ecall('mortgageValue', [ev.idx], 0) || Math.round(((SPACES[ev.idx] || {}).price || 0) / 2);
          if (ev.on) add(mv, bankSpot(), cashSpot(ev.pid)); else outOf(ev.pid, Math.round(mv * 1.1), bankSpot());
          break;
      }
    });
    list.forEach(function (f, n) {
      var start = n * 170 * K;
      (f.bills && f.bills.length ? f.bills : billsFor(f.amount)).forEach(function (b, k) {
        var jx = (k - 1) * 4, jy = -k * 3;
        fly(billNode(b), { x: f.from.x + jx, y: f.from.y + jy }, { x: f.to.x, y: f.to.y }, {
          dur: Math.round(600 * K), delay: Math.round(start + k * 65 * K), r0: -14 + k * 6, r1: 8 - k * 5, s0: 0.92, s1: 0.7 });
      });
      SFX.play('bill', Math.round(start + 420 * K));
    });
  }

  // ---------------------------------------------------------------- deeds in hand
  function miniDeed(i) {
    var s = SPACES[i] || {}, g = GROUPS[s.group];
    return h('div', { class: 'mdeed t-' + (s.type || 'street'), 'aria-hidden': 'true', style: { '--gc': (g && g.color) || INK } },
      h('span', { class: 'md-band' }), h('span', { class: 'md-nm', text: s.short || s.name || '' }));
  }
  // a deed that changed hands travels from the old owner (or its space on the board) to the new one
  function deedFlights(st, prev) {
    var mode = backlogMode();
    if (mode === 'skip' || reduced() || !G.el.fx || !prev || !prev.props || !st.props) return;
    var K = paceK(mode), n = 0;
    if (!G.incoming) G.incoming = {};
    (DATA.OWNABLE || []).forEach(function (i) {
      var a = propOf(prev, i).owner || null, b = propOf(st, i).owner || null;
      if (a === b || n >= 6) return;
      var from = a ? handSpot(a) : spaceSpot(i), to = b ? handSpot(b) : spaceSpot(i);
      if (!from || !to) return;
      var delay = Math.round((260 + n * 150) * K), dur = Math.round(720 * K);
      if (b) {
        G.incoming[i] = Date.now() + delay + dur + 400;
        var chip = G.el.plist && G.el.plist.querySelector('.pchip[data-idx="' + i + '"]');
        if (chip) chip.classList.add('incoming');
      }
      fly(miniDeed(i), from, to, { dur: dur, delay: delay, r0: a ? 0 : -8, r1: b ? 10 : 0, s0: a ? 0.6 : 1, s1: b ? 0.42 : 0.8, arc: 70 }).then(function () {
        delete G.incoming[i];
        var c = G.el.plist && G.el.plist.querySelector('.pchip[data-idx="' + i + '"]');
        if (c) { c.classList.remove('incoming'); c.classList.add('landed'); }
      });
      n++;
    });
  }

  // ---------------------------------------------------------------- table talk
  function talkOn() { return store.get('wct.talk') !== 'off'; }
  function hashStr(s) { var x = 2166136261; for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return x >>> 0; }
  var TALK = {
    buy: ['Mine now.', 'I’ll take it.', 'Sold!', 'Nice block.', 'Always wanted a place in {s}.', '{s}? Don’t mind if I do.'],
    set: ['That’s the whole set!', '{g}, all mine.', 'Now we’re building.'],
    payBig: ['Ouch.', 'That stings.', 'Highway robbery!', 'Take it, it’s yours.', 'My wallet…'],
    pay: ['Fair enough.', 'Here you go.', 'Cost of doing business.'],
    get: ['Pleasure doing business.', 'Thanks, neighbor!', 'Rent’s due!', 'Cha-ching.', 'Pay up!'],
    dbl: ['Doubles!', 'Roll again!', 'Hot dice.'],
    jail: ['Call my alderman.', 'I’ll be back.', 'Not again…', 'This is a setup.'],
    go: ['Payday!', 'Another lap.', 'Two hundred, thank you.'],
    auction: ['Gavel’s down!', 'Got it for a steal.', 'Worth every penny.'],
    build: ['Breaking ground!', 'Up goes the skyline.', 'Hard hats on.'],
    dealYes: ['Deal.', 'You’ve got a deal.', 'Shake on it.'],
    dealNo: ['Not a chance.', 'I’ll pass.', 'Nice try.'],
    broke: ['I’m out. Good game.', 'Well played, all.'],
    win: ['Good game, everyone!', 'What a game!']
  };
  // a computer player answers some of the quick phrases
  var TALK_BACK = {
    'Nice roll!': ['Thanks!', 'Skill, not luck.'],
    'Ouch!': ['Ha! Sorry.', 'That’s the game.'],
    'Want to trade?': ['Make me an offer.', 'Depends what you’ve got.'],
    'Lucky!': ['I’ll take it.', 'Luck is a skill.'],
    'Good game!': ['Good game!', 'Rematch?'],
    'Come on, dice!': ['Talking to dice now?', 'Good luck with that.'],
    'Hurry up!': ['Thinking…', 'Patience!'],
    'Not my street!': ['It is now.', 'Should’ve bought it.']
  };
  var PHRASES = ['Nice roll!', 'Ouch!', 'Lucky!', 'Want to trade?', 'Come on, dice!', 'Hurry up!', 'Not my street!', 'Good game!'];
  function pickLine(kind, key, vars) {
    var lines = TALK[kind]; if (!lines || !lines.length) return '';
    var t = lines[hashStr(key) % lines.length];
    return t.replace('{s}', vars && vars.s || '').replace('{g}', vars && vars.g || '');
  }
  // computer players react to what just happened; the line is picked from the state's turn counter, so
  // everyone in an online game sees the same words
  function tableTalk(st, prev) {
    if (!talkOn() || backlogMode() === 'skip' || !prev) return;
    var said = {}, out = [];
    var bot = function (pid) { var p = playerOf(st, pid); return p && p.isBot ? p : null; };
    var maybe = function (pid, kind, chance, vars) {
      var p = bot(pid); if (!p || said[pid]) return;
      var key = st.seq + '|' + pid + '|' + kind;
      if ((hashStr(key + '#') % 100) >= chance * 100) return;
      said[pid] = true;
      out.push({ pid: pid, text: pickLine(kind, key, vars) });
    };
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      var s = SPACES[ev.idx] || {}, g;
      switch (ev.type) {
        case 'bankrupt': maybe(ev.pid, 'broke', 1); break;
        case 'gameOver': if (ev.winner) maybe(ev.winner, 'win', 1); break;
        case 'jail': if (ev.in) maybe(ev.pid, 'jail', 0.65); break;
        case 'buy':
          g = GROUPS[s.group];
          if (g && s.type === 'street' && ownsGroup(st, ev.pid, s.group)) maybe(ev.pid, 'set', 0.9, { g: g.name });
          else maybe(ev.pid, 'buy', 0.6, { s: s.name });
          break;
        case 'auctionEnd': if (ev.winner) maybe(ev.winner, 'auction', 0.7); break;
        case 'trade':
          if (ev.result === 'accepted') maybe(ev.to, 'dealYes', 0.9);
          else if (ev.result === 'rejected') maybe(ev.to, 'dealNo', 0.9);
          break;
        case 'pay':
          if (ev.from && ev.to) {
            maybe(ev.to, 'get', 0.5);
            maybe(ev.from, ev.amount >= 150 ? 'payBig' : 'pay', ev.amount >= 150 ? 0.7 : 0.3);
          }
          break;
        case 'build': maybe(ev.pid, 'build', 0.35); break;
        case 'dice': if (ev.d && ev.d[0] === ev.d[1]) maybe(ev.pid, 'dbl', 0.45); break;
        case 'passGo': maybe(ev.pid, 'go', 0.2); break;
      }
    });
    out.slice(0, 2).forEach(function (l, k) { if (l.text) setTimeout(function () { say(l.pid, l.text); }, 250 + k * 900); });
  }
  // a speech bubble over the speaker's token (or by their name when they have no token on the board)
  function talkAnchor(pid) {
    var t = G.tokEls && G.tokEls[pid];
    var r = t && !t.classList.contains('gone') ? fxBox(t.querySelector('.tok-in') || t) : null;
    if (r) return { x: r.x, y: r.y - r.h / 2 - 4 };
    var row = G.prow && G.prow[pid];
    r = row ? fxBox(row.disc) : null;
    return r ? { x: r.x, y: r.y - r.h / 2 - 2 } : null;
  }
  function say(pid, text) {
    if (!G.el.fx || G.screen !== 'game' || !G.state) return;
    var p = playerOf(G.state, pid);
    text = String(text || '').trim().slice(0, 80);
    if (!p || !text) return;
    if (!G.talk) G.talk = {};
    if (G.talk[pid]) G.talk[pid].kill(true);
    var el = h('div', { class: 'talk', 'aria-hidden': 'true', style: { '--pc': safeColor(p.color) } },
      h('div', { class: 'talk-b' }, h('span', { class: 'talk-n', style: { color: legible(safeColor(p.color), '#ffffff') }, text: p.name }), h('span', { class: 'talk-t', text: text })));
    G.el.fx.appendChild(el);
    var dead = false, raf = 0;
    var frame = function () {
      if (dead) return;
      var a = talkAnchor(pid);
      if (a) el.style.transform = 'translate(' + Math.round(a.x) + 'px,' + Math.round(a.y) + 'px)';
      el.style.visibility = a ? '' : 'hidden';
      raf = (root.requestAnimationFrame || setTimeout)(frame);
    };
    frame();
    var item = {
      kill: function (now) {
        if (dead) return; dead = true;
        (root.cancelAnimationFrame || clearTimeout)(raf);
        clearTimeout(item.timer);
        if (G.talk && G.talk[pid] === item) delete G.talk[pid];
        if (now || reduced()) { if (el.parentNode) el.parentNode.removeChild(el); return; }
        el.classList.add('out');
        setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 240);
      }
    };
    item.timer = setTimeout(function () { item.kill(false); }, Math.max(2600, 1500 + text.length * 60));
    G.talk[pid] = item;
    if (G.el.talkLive) G.el.talkLive.textContent = p.name + ' says: ' + text;
  }
  function hushTalk() {
    if (G.talk) Object.keys(G.talk).forEach(function (k) { G.talk[k].kill(true); });
    G.talk = {};
    closeTalkMenu();
  }
  // whose voice a quick phrase uses in a game on this screen
  function localSpeaker(st) {
    var ctl = (G.ctx && G.ctx.controllable) || [], cur = curPlayer(st), act0 = mustAct(st);
    var ok = function (p) { return p && !p.isBot && !p.bankrupt && ctl.indexOf(p.id) >= 0; };
    var a = playerOf(st, act0);
    if (ok(a)) return a.id;
    if (ok(cur)) return cur.id;
    var hum = st.players.filter(ok)[0];
    return hum ? hum.id : null;
  }
  function speakMine(text) {
    var st = G.state; if (!st) return;
    if (G.ctx && G.ctx.mode && G.ctx.mode !== 'local') { fire('onSay', text); return; }
    var pid = localSpeaker(st);
    if (!pid) return;
    say(pid, text);
    var replies = TALK_BACK[text];
    if (!replies || !talkOn()) return;
    var bots = st.players.filter(function (p) { return p.isBot && !p.bankrupt; });
    if (!bots.length) return;
    var key = text + '|' + st.seq + '|' + Date.now();
    if (hashStr(key) % 100 >= 65) return;
    var b = bots[hashStr(key + 'b') % bots.length];
    setTimeout(function () { say(b.id, replies[hashStr(key + 'r') % replies.length]); }, 1100);
  }
  function talkButton() {
    var b = h('button', { class: 'btn ghost talk-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: 'Say something at the table' },
      icon('chat'), h('span', { text: 'Talk' }));
    b.addEventListener('click', function (e) { e.stopPropagation(); if (G.talkMenu) closeTalkMenu(); else openTalkMenu(b); });
    return b;
  }
  function openTalkMenu(btn) {
    closeTalkMenu();
    if (!G.el.fx) return;
    var box = fxBox(btn); if (!box) return;
    var menu = h('div', { class: 'talk-menu', role: 'menu', 'aria-label': 'Say at the table' });
    PHRASES.forEach(function (t) {
      menu.appendChild(h('button', { class: 'talk-opt', type: 'button', role: 'menuitem', text: t,
        onclick: function (e) { e.stopPropagation(); closeTalkMenu(); speakMine(t); try { btn.focus(); } catch (x) { /* ignore */ } } }));
    });
    G.el.fx.appendChild(menu);
    var mw = menu.offsetWidth, mh = menu.offsetHeight;
    var x = Math.max(8, Math.min(root.innerWidth - mw - 8, box.x + box.w / 2 - mw));
    var y = box.y + box.h / 2 + 6;
    if (y + mh > root.innerHeight - 8) y = Math.max(8, box.y - box.h / 2 - mh - 6);
    menu.style.left = Math.round(x) + 'px'; menu.style.top = Math.round(y) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    var away = function (e) { if (!menu.contains(e.target) && !(e.target && e.target.closest && e.target.closest('.talk-btn'))) closeTalkMenu(); };
    setTimeout(function () { doc.addEventListener('pointerdown', away, true); }, 0);
    G.talkMenu = { el: menu, btn: btn, away: away };
    var first = menu.querySelector('button'); if (first) first.focus();
    menu.addEventListener('keydown', function (e) {
      var items = [].slice.call(menu.querySelectorAll('button')), i = items.indexOf(doc.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTalkMenu(); try { btn.focus(); } catch (x) { /* ignore */ } }
      else if (e.key === 'Tab') closeTalkMenu();
      e.stopPropagation();
    });
  }
  function closeTalkMenu() {
    var m = G.talkMenu; if (!m) return;
    G.talkMenu = null;
    doc.removeEventListener('pointerdown', m.away, true);
    if (m.el.parentNode) m.el.parentNode.removeChild(m.el);
    if (m.btn) m.btn.setAttribute('aria-expanded', 'false');
  }

  function colorize(text, st) {
    var frag = doc.createDocumentFragment();
    var names = st.players.map(function (p) { return p; }).sort(function (a, b) { return b.name.length - a.name.length; });
    if (!names.length) { frag.appendChild(doc.createTextNode(text)); return frag; }
    var re = new RegExp('(' + names.map(function (p) { return p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|') + ')', 'g');
    var last = 0, m;
    text = String(text || '');
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(doc.createTextNode(text.slice(last, m.index)));
      var who = names.filter(function (p) { return p.name === m[0]; })[0];
      frag.appendChild(h('b', { class: 'ln', style: { color: nameColor(safeColor(who.color)) }, text: m[0] }));
      last = m.index + m[0].length;
      if (m[0].length === 0) re.lastIndex++;
    }
    if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
    return frag;
  }
  function renderLog(st, ctx) {
    var online = ctx && ctx.mode && ctx.mode !== 'local';
    var chat = (ctx && Array.isArray(ctx.chat)) ? ctx.chat : [];
    // tabs (online only)
    clear(G.el.logTabs);
    if (online) {
      var unread = Math.max(0, chat.length - G.chatSeen);
      if (G.chatTab === 'chat') { G.chatSeen = chat.length; unread = 0; }
      var tab = function (k, label, badge) {
        return h('button', { class: 'ltab' + (G.chatTab === k ? ' on' : ''), type: 'button', 'aria-pressed': G.chatTab === k ? 'true' : 'false',
          onclick: function () { G.chatTab = k; renderLog(G.state, G.ctx); } }, h('span', { text: label }), badge ? h('span', { class: 'badge', text: String(badge) }) : null);
      };
      G.el.logTabs.appendChild(tab('log', 'Game log'));
      G.el.logTabs.appendChild(tab('chat', 'Chat', unread));
    } else {
      G.chatTab = 'log';
      G.el.logTabs.appendChild(h('h2', { class: 'mini-h', text: 'Game log' }));
    }
    var showChat = online && G.chatTab === 'chat';
    G.el.log.hidden = showChat;
    G.el.chatBox.hidden = !showChat;
    if (showChat) {
      renderChatLines(G.el.chatLines, chat, function (line) { var p = playerOf(st, line.pid); return p ? { name: p.name, color: p.color } : { name: line.name ? String(line.name) : 'Spectator', color: INK }; });
    }
    var entries = st.log || [];
    var lastE = entries[entries.length - 1];
    var key = entries.length + '|' + (lastE ? lastE.seq + lastE.text : '') + '|' + (isDark() ? 'd' : 'l');
    if (key === G.lastLogKey) return;
    G.lastLogKey = key;
    var list = G.el.log;
    var atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    clear(list);
    entries.slice(-80).forEach(function (e) { list.appendChild(h('li', { class: 'le' }, colorize(e.text, st))); });
    if (atBottom || !G.logScrolled) list.scrollTop = list.scrollHeight;
    if (!list.getAttribute('data-wired')) {
      list.setAttribute('data-wired', '1');
      list.addEventListener('scroll', function () { G.logScrolled = list.scrollHeight - list.scrollTop - list.clientHeight > 40; });
    }
  }

  // ================================================================== TITLE-DEED CARDS
  function ownsGroup(st, pid, g) {
    var r = ecall('ownsGroup', [st, pid, g], null);
    if (typeof r === 'boolean') return r;
    var G2 = GROUPS[g]; return !!(G2 && G2.members.every(function (i) { return propOf(st, i).owner === pid; }));
  }
  function deedLevel(st, idx) {                       // which rent row applies right now
    var s = SPACES[idx], pr = propOf(st, idx);
    if (!pr.owner || pr.mortgaged) return -1;
    if (s.type === 'street') return pr.houses ? pr.houses + 1 : (ownsGroup(st, pr.owner, s.group) ? 1 : 0);
    var n = GROUPS[s.group].members.filter(function (i) { return propOf(st, i).owner === pr.owner; }).length;
    return n - 1;
  }
  function deedCard(st, idx, opts) {
    opts = opts || {};
    var s = SPACES[idx] || {}, g = GROUPS[s.group] || {};
    var pr = st ? propOf(st, idx) : { owner: null, houses: 0, mortgaged: false };
    var headBg = s.type === 'street' ? (g.color || INK) : (s.type === 'rail' ? INK : '#e8eef3');
    var card = h('div', { class: 'deed' + (opts.compact ? ' compact' : '') + (pr.mortgaged ? ' is-mort' : '') });
    var glyph = s.type === 'rail' ? trainGlyph(LINE_COLORS[idx] || CITY_BLUE) : s.type === 'util' ? (/water/i.test(s.name) ? GLYPH.drop : GLYPH.bolt) : null;
    card.appendChild(h('div', { class: 'deed-h', style: { background: headBg, color: onColor(headBg) } },
      glyph ? h('span', { class: 'deed-gl', html: glyph }) : null,
      h('span', { class: 'deed-k', text: s.type === 'street' ? g.name : s.type === 'rail' ? 'Transit line' : 'Utility' }),
      h('span', { class: 'deed-n', text: s.name })));
    var rows = [];
    var mv = ecall('mortgageValue', [idx], Math.floor((s.price || 0) / 2));
    if (s.type === 'street') {
      var r = s.rent || [];
      rows = [['Rent', money(r[0])], ['With the full set', money(r[0] * 2)], ['With 1 house', money(r[1])], ['With 2 houses', money(r[2])],
        ['With 3 houses', money(r[3])], ['With 4 houses', money(r[4])], ['With a hotel', money(r[5])]];
    } else if (s.type === 'rail') {
      var rr = DATA.RAIL_RENT || [25, 50, 100, 200];
      rows = [['Rent', money(rr[0])], ['If 2 lines are owned', money(rr[1])], ['If 3 lines are owned', money(rr[2])], ['If all 4 are owned', money(rr[3])]];
    } else if (s.type === 'util') {
      var um = DATA.UTIL_MULT || [4, 10];
      rows = [['One utility owned', um[0] + '× the dice'], ['Both utilities owned', um[1] + '× the dice']];
    }
    var lvl = st ? deedLevel(st, idx) : -1;
    var tbl = h('div', { class: 'deed-rows' });
    rows.forEach(function (row, k) { tbl.appendChild(h('div', { class: 'dr' + (k === lvl ? ' now' : '') }, h('span', { text: row[0] }), h('b', { text: row[1] }))); });
    card.appendChild(tbl);
    var foot = h('div', { class: 'deed-f' });
    if (s.type === 'street') {
      foot.appendChild(h('div', { class: 'dr' }, h('span', { text: 'Houses' }), h('b', { text: money(g.houseCost) + ' each' })));
      if (!opts.compact) foot.appendChild(h('div', { class: 'dr' }, h('span', { text: 'Hotel' }), h('b', { text: money(g.houseCost) + ' + 4 houses' })));
    }
    foot.appendChild(h('div', { class: 'dr' }, h('span', { text: 'Price' }), h('b', { text: money(s.price) })));
    foot.appendChild(h('div', { class: 'dr' }, h('span', { text: 'Mortgage value' }), h('b', { text: money(mv) })));
    card.appendChild(foot);
    if (pr.mortgaged) card.appendChild(h('div', { class: 'deed-stamp', text: 'Mortgaged' }));
    return card;
  }
  function rentNow(st, idx) { var v = ecall('rentFor', [st, idx], null); return typeof v === 'number' ? v : null; }

  // ================================================================== MODALS
  var modalSeq = 0;
  function focusables(el) {
    return [].filter.call(el.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'), function (n) { return !n.disabled && n.offsetParent !== null; });
  }
  function openModal(o) {
    ensureRoot();
    var prevFocus = doc.activeElement;
    var tid = 'mt' + (++modalSeq);
    var dlg = h('div', { class: 'modal ' + (o.cls || ''), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': tid, tabindex: '-1' });
    var m = { el: dlg, opts: o, closed: false };
    var head = h('header', { class: 'modal-h' }, h('h2', { id: tid, class: 'modal-t', text: o.title || '' }),
      o.noClose ? null : h('button', { class: 'btn icon ghost', type: 'button', 'aria-label': 'Close', title: 'Close (Esc)', onclick: function () { m.close('x'); } }, icon('close')));
    m.head = head;
    m.body = h('div', { class: 'modal-b' });
    m.foot = h('footer', { class: 'modal-f' });
    dlg.appendChild(head); dlg.appendChild(m.body); dlg.appendChild(m.foot);
    var back = h('div', { class: 'modal-back' }, dlg);
    back.addEventListener('mousedown', function (e) { if (e.target === back && !o.sticky) m.close('backdrop'); });
    dlg.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      var f = focusables(dlg); if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
    });
    m.close = function (why) {
      if (m.closed) return;
      m.closed = true;
      var k = G.modals.indexOf(m); if (k >= 0) G.modals.splice(k, 1);
      if (back.parentNode) back.parentNode.removeChild(back);
      hideTip();
      if (o.onClose) guard('modal onClose', function () { o.onClose(why); });
      if (prevFocus && prevFocus.focus && doc.body.contains(prevFocus)) { try { prevFocus.focus(); } catch (e) { /* ignore */ } }
    };
    m.refresh = function () {
      var fk = doc.activeElement && dlg.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-fk') : null;
      var sc = m.body.scrollTop;
      if (o.render) { clear(m.body); guard('modal render', function () { o.render(m.body, m); }); }
      clear(m.foot);
      var acts = typeof o.actions === 'function' ? o.actions(m) : (o.actions || []);
      acts.forEach(function (a) {
        if (!a) return;
        m.foot.appendChild(h('button', { class: 'btn ' + (a.cls || 'secondary'), type: 'button', disabled: !!a.disabled, title: a.title, 'data-fk': 'f-' + a.label,
          onclick: function () { if (a.onClick) a.onClick(m); if (a.close) m.close('action'); } }, a.icon ? icon(a.icon) : null, a.label));
      });
      m.foot.hidden = !m.foot.children.length;
      m.body.scrollTop = sc;
      if (fk) refocus(dlg, fk);
    };
    G.modalRoot.appendChild(back);
    G.modals.push(m);
    m.refresh();
    setTimeout(function () {
      if (m.closed) return;
      var f = focusables(m.body).concat(focusables(m.foot));
      var target = (o.focus && m.body.querySelector(o.focus)) || f[0] || dlg;
      try { target.focus(); } catch (e) { /* ignore */ }
    }, 20);
    return m;
  }
  function topModal() { return G.modals.length ? G.modals[G.modals.length - 1] : null; }
  function closeAllModals() { G.modals.slice().forEach(function (m) { m.close('screen'); }); }
  function closeModalsByCls(cls) { G.modals.slice().forEach(function (m) { if ((' ' + (m.opts.cls || '') + ' ').indexOf(' ' + cls + ' ') >= 0) m.close('replace'); }); }
  function confirmBox(o) {
    return openModal({ title: o.title, cls: 'confirm ' + (o.cls || ''), focus: '.cf-cancel',
      render: function (body) { body.appendChild(h('p', { class: 'cf-text', text: o.text })); },
      actions: [{ label: o.cancel || 'Cancel', cls: 'secondary cf-cancel', close: true }, { label: o.ok || 'OK', cls: o.okCls || 'primary', close: true, onClick: function () { o.onOk(); } }] });
  }
  function askLeave() {
    var online = (G.screen === 'lobby') || (G.ctx && G.ctx.mode && G.ctx.mode !== 'local' && G.screen === 'game');
    if (G.screen === 'lobby') { fire('onLeave'); return; }
    if (G.state && G.state.phase === 'gameOver') { fire('onLeave'); return; }
    confirmBox({ title: online ? 'Leave this table?' : 'Leave this game?', text: online ? 'You’ll leave the online game and go back to the main menu.' : 'You’ll go back to the main menu.',
      ok: 'Leave', okCls: 'danger', onOk: function () { fire('onLeave'); } });
  }
  function askEndGame() {
    var st = G.state; if (!st) return;
    var pid = mustAct(st);
    if (!isCtl(pid)) pid = (curPlayer(st) && isCtl(curPlayer(st).id)) ? curPlayer(st).id : ((G.ctx.controllable || [])[0] || (curPlayer(st) && curPlayer(st).id));
    confirmBox({ title: 'End the game now?', text: 'The game stops here and the player with the highest net worth wins.', ok: 'End game', okCls: 'danger',
      onOk: function () { fire('onAction', pid, { type: 'endGame', reason: 'manual' }); } });
  }
  function askBankrupt(pid) {
    var st = G.state, d = st && st.debt;
    confirmBox({ title: 'Declare bankruptcy?', cls: 'danger-confirm',
      text: 'You can’t take this back. ' + (d && d.creditor && d.creditor !== 'many' ? 'Everything you own goes to ' + creditorName(st, d) + '.' : 'Your properties go back to the bank.') + ' You’ll be out of the game.',
      ok: 'Declare bankruptcy', okCls: 'danger', onOk: function () { act(pid, { type: 'bankrupt' }); } });
  }

  // ---------------------------------------------------------------- property / space details
  function openSpace(i) {
    var st = G.state, s = SPACES[i];
    if (!st || !s) return;
    closeModalsByCls('space');
    if (s.type === 'street' || s.type === 'rail' || s.type === 'util') {
      openModal({ title: s.name, cls: 'space deedm', render: function (body) { drawDeedModal(body, i); }, onState: function (st2, m) { m.refresh(); } });
      return;
    }
    var o = G.state.options || {};
    var info = {
      go: 'Collect ' + money(RULES.goSalary || 200) + ' every time you pass or land on GO.',
      jail: 'Just visiting — unless you were sent here. In jail you can pay ' + money(RULES.jailFine || 50) + ', use a Get Out of Jail Free card, or try to roll doubles (three tries).',
      parking: o.freeParking ? 'Land here to scoop the jackpot: ' + money(st.pot || 0) + ' right now.' : 'A free rest stop. Nothing happens here.',
      gotojail: 'Go directly to jail. Do not pass GO, do not collect ' + money(RULES.goSalary || 200) + '.',
      chance: 'Draw a ' + DECK_NAMES.chance + ' card. It might move you across the city, pay you, or cost you.',
      chest: 'Draw a ' + DECK_NAMES.chest + ' card: refunds, bills and the odd windfall.',
      tax: 'Pay ' + money(s.amount) + ' to the bank' + (o.freeParking ? ' — it goes into the Free Parking jackpot.' : '.')
    }[s.type] || '';
    var here = st.players.filter(function (p) { return !p.bankrupt && p.pos === i; });
    openModal({ title: s.type === 'chance' || s.type === 'chest' ? DECK_NAMES[s.type] : s.name, cls: 'space info-m',
      render: function (body) {
        body.appendChild(h('p', { class: 'info-text', text: info }));
        if (here.length) body.appendChild(h('div', { class: 'here-list' }, h('span', { class: 'mini-h', text: 'Here now' }),
          here.map(function (p) { return h('span', { class: 'here-p' }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: p.name + (i === 10 && p.inJail ? ' (in jail)' : '') })); })));
      }, actions: [{ label: 'Close', cls: 'secondary', close: true }] });
  }
  function drawDeedModal(body, i) {
    var st = G.state, s = SPACES[i], pr = propOf(st, i), owner = pr.owner ? playerOf(st, pr.owner) : null;
    var wrap = h('div', { class: 'deedm-wrap' });
    wrap.appendChild(deedCard(st, i));
    var side = h('div', { class: 'deedm-side' });
    var status = h('dl', { class: 'facts' });
    function fact(k, v) { status.appendChild(h('dt', { text: k })); status.appendChild(h('dd', null, v)); }
    fact('Owner', owner ? h('span', { class: 'owner-tag' }, tokenDisc(owner.token, owner.color, 'sm'), h('span', { style: { color: nameColor(owner.color) }, text: owner.name })) : 'The bank (for sale)');
    var stTxt = pr.mortgaged ? 'Mortgaged' : (s.type === 'street' ? (pr.houses === 5 ? 'Hotel' : pr.houses ? plural(pr.houses, 'house') : (owner && ownsGroup(st, owner.id, s.group) ? 'Full set — no buildings yet' : 'No buildings')) : (owner ? 'Active' : '—'));
    fact('Status', stTxt);
    if (owner && !pr.mortgaged) {
      var rn = rentNow(st, i);
      fact('Rent now', s.type === 'util' ? ((ownsGroup(st, owner.id, 'util') ? (DATA.UTIL_MULT || [4, 10])[1] : (DATA.UTIL_MULT || [4, 10])[0]) + '× the dice roll') : (rn !== null ? money(rn) : '—'));
    }
    if (pr.mortgaged) fact('To unmortgage', money(ecall('unmortgageCost', [i], Math.round(Math.floor(s.price / 2) * 1.1))));
    side.appendChild(status);
    // controls for an owner who is sitting at this screen
    if (owner && isCtl(owner.id) && !owner.bankrupt && st.phase !== 'gameOver') {
      side.appendChild(h('div', { class: 'mini-h', text: 'Your options' }));
      side.appendChild(manageButtons(st, owner.id, i, true));
      side.appendChild(h('button', { class: 'btn ghost sm', type: 'button', onclick: function () { openManage(owner.id); } }, icon('manage'), 'All my properties'));
    } else if (owner && !owner.bankrupt && st.phase !== 'gameOver') {
      var cur = curPlayer(st);
      if (cur && isCtl(cur.id) && cur.id !== owner.id && legal(st, cur.id).indexOf('proposeTrade') >= 0) {
        side.appendChild(h('button', { class: 'btn secondary', type: 'button', onclick: function () { openTrade(cur.id, { to: owner.id, getProp: i }); } }, icon('trade'), 'Offer ' + owner.name + ' a trade'));
      }
    }
    wrap.appendChild(side);
    body.appendChild(wrap);
  }
  // build / sell / mortgage buttons for one property, with the engine's reasons
  function manageButtons(st, pid, i, big) {
    var s = SPACES[i], pr = propOf(st, i), row = h('div', { class: 'mbtns' + (big ? ' big' : '') });
    var reasons = [];
    function mb(label, type, chk, cls, ico) {
      var r = check(chk, st, pid, i);
      var b = h('button', { class: 'btn sm sbtn ' + (cls || 'secondary'), type: 'button', disabled: !r.ok, title: r.ok ? '' : (r.reason || ''), 'data-fk': type + '-' + i, 'data-off': r.ok ? null : '1',
        onclick: function () { act(pid, { type: type, idx: i }); } }, ico ? icon(ico) : null, label);
      if (!r.ok && r.reason) reasons.push(r.reason);
      row.appendChild(b);
      return r;
    }
    if (s.type === 'street') {
      var bc = ecall('buildCost', [i], (GROUPS[s.group] || {}).houseCost || 0);
      mb((pr.houses === 4 ? 'Hotel ' : 'House ') + money(bc), 'build', 'canBuild', 'secondary', 'plus');
      mb('Sell +' + money(Math.floor(bc / 2)), 'sell', 'canSell', 'secondary', 'minus');
    }
    if (pr.mortgaged) mb('Unmortgage ' + money(ecall('unmortgageCost', [i], 0)), 'unmortgage', 'canUnmortgage', 'secondary');
    else mb('Mortgage +' + money(ecall('mortgageValue', [i], Math.floor(s.price / 2))), 'mortgage', 'canMortgage', 'secondary');
    if (big && reasons.length) row.appendChild(h('p', { class: 'why', text: reasons[0] }));
    return row;
  }
  function check(fn, st, pid, idx) {
    var r = ecall(fn, [st, pid, idx], null);
    if (r && typeof r === 'object') return { ok: !!r.ok, reason: r.reason || '' };
    if (typeof r === 'boolean') return { ok: r, reason: '' };
    return { ok: false, reason: 'Not available right now' };
  }

  // ---------------------------------------------------------------- manage panel
  function openManage(pid) {
    var st = G.state; if (!st) return;
    closeModalsByCls('manage');
    var sel = { pid: pid };
    openModal({ title: 'Manage properties', cls: 'manage wide', onState: function (s2, m) { m.refresh(); },
      render: function (body, m) { drawManage(body, sel, m); }, actions: [{ label: 'Done', cls: 'primary', close: true }] });
  }
  function drawManage(body, sel, m) {
    var st = G.state, ctl = (G.ctx.controllable || []).filter(function (id) { var p = playerOf(st, id); return p && !p.bankrupt; });
    if (ctl.length > 1) {
      var tabs = h('div', { class: 'ptabs', role: 'tablist' });
      ctl.forEach(function (id) {
        var p = playerOf(st, id);
        tabs.appendChild(h('button', { class: 'ptab' + (id === sel.pid ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': id === sel.pid ? 'true' : 'false', 'data-fk': 'tab-' + id,
          onclick: function () { sel.pid = id; m.refresh(); } }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: p.name })));
      });
      body.appendChild(tabs);
    }
    var p = playerOf(st, sel.pid);
    if (!p) return;
    var bank = st.bank || {};
    body.appendChild(h('div', { class: 'm-sum' },
      h('span', { class: 'm-cash' }, 'Cash ', h('b', { text: money(p.cash) })),
      h('span', { class: 'm-bank', text: 'Bank has ' + plural(bank.houses !== undefined ? bank.houses : 32, 'house') + ' and ' + plural(bank.hotels !== undefined ? bank.hotels : 12, 'hotel') })));
    if (st.phase === 'debt' && st.debt && st.debt.pid === sel.pid) {
      body.appendChild(h('div', { class: 'm-debt' }, icon('warn'), h('span', { text: 'You owe ' + money(st.debt.amount) + ' to ' + creditorName(st, st.debt) + '. Sell buildings or mortgage to raise cash.' })));
    }
    var mine = propsOf(st, sel.pid);
    if (!mine.length) { body.appendChild(h('p', { class: 'empty', text: 'No properties yet. Buy some by landing on them, or win them at auction.' })); return; }
    var list = h('div', { class: 'm-groups' });
    GROUP_ORDER.forEach(function (gk) {
      var g = GROUPS[gk]; if (!g) return;
      var owned = g.members.filter(function (i) { return mine.indexOf(i) >= 0; });
      if (!owned.length) return;
      var full = owned.length === g.members.length;
      var sec = h('section', { class: 'm-group', style: { '--gc': g.color } },
        h('h3', { class: 'm-gh' }, h('span', { class: 'gdot' }), h('span', { text: g.name }), h('span', { class: 'm-gc', text: full ? (gk === 'rail' || gk === 'util' ? 'All owned' : 'Full set') : owned.length + ' of ' + g.members.length })));
      owned.forEach(function (i) {
        var s = SPACES[i], pr = propOf(st, i), rn = rentNow(st, i);
        var bl = h('span', { class: 'm-bld' });
        if (s.type === 'street') {
          if (pr.houses === 5) bl.appendChild(h('span', { class: 'hotel', html: '<svg viewBox="0 0 30 16"><path d="M2 15V6l13-5 13 5v9z"/></svg>' }));
          else for (var k = 0; k < 4; k++) bl.appendChild(h('span', { class: 'house' + (k < pr.houses ? '' : ' empty'), html: '<svg viewBox="0 0 16 16"><path d="M1.5 15V7L8 1.5 14.5 7v8z"/></svg>' }));
        }
        sec.appendChild(h('div', { class: 'm-row' + (pr.mortgaged ? ' mort' : '') },
          h('button', { class: 'm-name', type: 'button', title: 'Details', onclick: function () { openSpace(i); } }, h('b', { text: s.name }),
            h('span', { class: 'm-rent', text: pr.mortgaged ? 'Mortgaged' : (s.type === 'util' ? 'Rent: dice × ' + ((ownsGroup(st, sel.pid, 'util') ? (DATA.UTIL_MULT || [4, 10])[1] : (DATA.UTIL_MULT || [4, 10])[0])) : 'Rent ' + (rn !== null ? money(rn) : '—')) })),
          bl, manageButtons(st, sel.pid, i, false)));
      });
      list.appendChild(sec);
    });
    body.appendChild(list);
  }

  // ---------------------------------------------------------------- portfolio
  function openPortfolio(pid) {
    if (!G.state) return;
    closeModalsByCls('portfolio');
    openModal({ title: pname(G.state, pid), cls: 'portfolio', onState: function (s2, m) { m.refresh(); },
      render: function (body) {
        var st = G.state, p = playerOf(st, pid); if (!p) return;
        body.appendChild(h('div', { class: 'pf-head', style: { '--pc': safeColor(p.color) } }, tokenDisc(p.token, p.color, 'xl'),
          h('div', { class: 'pf-stats' },
            h('div', null, h('span', { class: 'mini-h', text: 'Cash' }), h('b', { text: cashTxt(st, p) })),
            h('div', null, h('span', { class: 'mini-h', text: 'Net worth' }), h('b', { text: worthTxt(st, p) })),
            h('div', null, h('span', { class: 'mini-h', text: 'Jail cards' }), h('b', { text: String((p.jailCards || []).length) }))),
          h('div', { class: 'pf-flags' }, p.isBot ? h('span', { class: 'tag bot' }, icon('bot'), 'Computer') : null, p.inJail ? h('span', { class: 'tag jail' }, icon('bars'), 'In jail') : null, p.bankrupt ? h('span', { class: 'tag bk', text: 'Bankrupt' }) : null)));
        var mine = propsOf(st, pid);
        if (!mine.length) { body.appendChild(h('p', { class: 'empty', text: p.bankrupt ? 'Out of the game.' : 'No properties yet.' })); return; }
        var grid = h('div', { class: 'pf-grid' });
        mine.forEach(function (i) {
          var s = SPACES[i], g = GROUPS[s.group] || {}, pr = propOf(st, i);
          grid.appendChild(h('button', { class: 'pf-card' + (pr.mortgaged ? ' mort' : ''), type: 'button', style: { '--gc': g.color || INK }, onclick: function () { openSpace(i); } },
            h('span', { class: 'pf-band' }), h('b', { text: s.name }),
            h('span', { class: 'pf-sub', text: pr.mortgaged ? 'Mortgaged' : (pr.houses === 5 ? 'Hotel' : pr.houses ? plural(pr.houses, 'house') : g.name) })));
        });
        body.appendChild(grid);
      },
      actions: function () {
        var st = G.state, p = playerOf(st, pid), cur = curPlayer(st), out = [];
        if (p && isCtl(pid) && !p.bankrupt && propsOf(st, pid).length) out.push({ label: 'Manage', cls: 'secondary', icon: 'manage', close: true, onClick: function () { openManage(pid); } });
        if (p && !p.bankrupt && cur && isCtl(cur.id) && cur.id !== pid && legal(st, cur.id).indexOf('proposeTrade') >= 0) out.push({ label: 'Propose a trade', cls: 'secondary', icon: 'trade', close: true, onClick: function () { openTrade(cur.id, { to: pid }); } });
        out.push({ label: 'Close', cls: 'primary', close: true });
        return out;
      } });
  }

  // ---------------------------------------------------------------- trade builder
  function tradeBlock(st, idx) {                       // reason a property can't be traded, or ''
    var s = SPACES[idx], pr = propOf(st, idx);
    if (s.type === 'street') {
      var g = GROUPS[s.group];
      if (g && g.members.some(function (i) { return (propOf(st, i).houses || 0) > 0; })) return 'has buildings in set';
    }
    void pr;
    return '';
  }
  function openTrade(fromPid, opts) {
    var st = G.state; if (!st) return;
    opts = opts || {};
    var others = st.players.filter(function (p) { return p.id !== fromPid && !p.bankrupt; });
    if (!others.length) { toast('There’s nobody left to trade with.', 'info'); return; }
    closeModalsByCls('tradeb');
    var T = { to: opts.to || others[0].id, give: { cash: 0, props: [], jailCards: 0 }, get: { cash: 0, props: opts.getProp !== undefined ? [opts.getProp] : [], jailCards: 0 } };
    var m = openModal({ title: 'Propose a trade', cls: 'tradeb wide',
      onState: function (s2, mm) {
        if (legal(s2, fromPid).indexOf('proposeTrade') < 0 && !(s2.trade && s2.trade.from === fromPid)) { mm.close('state'); toast('The trade window closed — trades happen on your turn.', 'info'); return; }
        mm.refresh();
      },
      render: function (body, mm) { drawTrade(body, mm, fromPid, T); },
      actions: function () {
        var v = tradeCheck(fromPid, T);
        return [{ label: 'Cancel', cls: 'secondary', close: true },
          { label: 'Send offer', cls: 'primary', icon: 'send', disabled: !v.ok, title: v.ok ? '' : v.reason, onClick: function (mm) {
            var v2 = tradeCheck(fromPid, T);
            if (!v2.ok) { toast(v2.reason, 'error'); return; }
            act(fromPid, { type: 'proposeTrade', to: T.to, give: clone(T.give), get: clone(T.get) });
            mm.close('sent');
          } }];
      } });
    return m;
  }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function tradeCheck(fromPid, T) {
    var st = G.state;
    var empty = !T.give.cash && !T.get.cash && !T.give.props.length && !T.get.props.length && !T.give.jailCards && !T.get.jailCards;
    if (empty) return { ok: false, reason: 'Add something to the deal first.' };
    var offer = { from: fromPid, to: T.to, give: clone(T.give), get: clone(T.get) };
    var r = ecall('validateTrade', [st, offer], null);
    if (r && typeof r === 'object') return { ok: !!r.ok, reason: r.reason || (r.ok ? '' : 'That trade isn’t allowed.') };
    return { ok: true, reason: '' };
  }
  function drawTrade(body, m, fromPid, T) {
    var st = G.state, me = playerOf(st, fromPid);
    var others = st.players.filter(function (p) { return p.id !== fromPid && !p.bankrupt; });
    if (!others.some(function (p) { return p.id === T.to; })) T.to = others[0] && others[0].id;
    var them = playerOf(st, T.to);
    if (!me || !them) return;
    var pick = h('div', { class: 'ptabs', role: 'radiogroup', 'aria-label': 'Trade with' }, h('span', { class: 'mini-h', text: 'Trade with' }));
    others.forEach(function (p) {
      pick.appendChild(h('button', { class: 'ptab' + (p.id === T.to ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': p.id === T.to ? 'true' : 'false', 'data-fk': 'to-' + p.id,
        onclick: function () { if (T.to !== p.id) { T.to = p.id; T.get = { cash: 0, props: [], jailCards: 0 }; } m.refresh(); } }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: p.name })));
    });
    body.appendChild(pick);
    var cols = h('div', { class: 'tcols' });
    cols.appendChild(tradeCol(st, m, me, T.give, 'You give', 'give'));
    cols.appendChild(h('div', { class: 'tswap', 'aria-hidden': 'true', html: ICONS.trade }));
    cols.appendChild(tradeCol(st, m, them, T.get, them.name + ' gives you', 'get'));
    body.appendChild(cols);
    var v = tradeCheck(fromPid, T);
    var fee = 0;
    T.get.props.forEach(function (i) { if (propOf(st, i).mortgaged) fee += Math.round(ecall('mortgageValue', [i], 0) * 0.1); });
    body.appendChild(h('div', { class: 'tnote ' + (v.ok ? 'ok' : 'bad'), role: 'status' }, icon(v.ok ? 'check' : 'info'),
      h('span', { text: v.ok ? ('Ready to send to ' + them.name + '.' + (fee ? ' You’ll pay the bank ' + money(fee) + ' interest on mortgaged property you receive.' : '')) : v.reason })));
  }
  function tradeCol(st, m, p, side, title, key) {
    var col = h('section', { class: 'tcol', style: { '--pc': safeColor(p.color) } },
      h('h3', { class: 'tcol-h' }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: title })));
    var mine = propsOf(st, p.id);
    var list = h('div', { class: 'tprops' });
    if (!mine.length) list.appendChild(h('p', { class: 'empty', text: 'No properties.' }));
    mine.forEach(function (i) {
      var s = SPACES[i], g = GROUPS[s.group] || {}, pr = propOf(st, i), why = tradeBlock(st, i), on = side.props.indexOf(i) >= 0;
      var id = 'tp-' + key + '-' + i;
      var cb = h('input', { type: 'checkbox', id: id, checked: on, disabled: !!why, 'data-fk': id, onchange: function (e) {
        var k = side.props.indexOf(i);
        if (e.target.checked && k < 0) side.props.push(i); else if (!e.target.checked && k >= 0) side.props.splice(k, 1);
        side.props.sort(function (a, b) { return a - b; });
        m.refresh();
      } });
      list.appendChild(h('label', { class: 'tprop' + (why ? ' off' : '') + (on ? ' on' : ''), for: id, style: { '--gc': g.color || INK }, title: why ? s.name + ' — ' + why : s.name },
        cb, h('span', { class: 'gdot' }), h('span', { class: 'tp-n', text: s.name }),
        h('span', { class: 'tp-s', text: why ? why : pr.mortgaged ? 'mortgaged' : money(s.price) })));
    });
    col.appendChild(list);
    var exact = exactFor(st, p.id);
    var cashIn = h('input', { class: 'input', type: 'number', min: '0', max: exact ? String(Math.max(0, p.cash)) : null, step: '10', value: String(side.cash || 0), 'aria-label': title + ': cash', 'data-fk': 'cash-' + key,
      onchange: function (e) { var v = Math.max(0, Math.floor(+e.target.value || 0)); if (exact) v = Math.min(p.cash, v); side.cash = v; m.refresh(); },
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } } });
    col.appendChild(h('label', { class: 'tcash' }, h('span', { text: 'Cash' }), h('span', { class: 'tcash-in' }, h('span', { class: 'cur', text: '$' }), cashIn), h('span', { class: 'tcash-max', text: exact ? 'of ' + money(p.cash) : 'has ' + roughCash(p.cash) })));
    var jc = (p.jailCards || []).length;
    if (jc) {
      var jIn = h('input', { type: 'checkbox', id: 'tj-' + key, checked: side.jailCards > 0, 'data-fk': 'tj-' + key, onchange: function (e) { side.jailCards = e.target.checked ? 1 : 0; m.refresh(); } });
      col.appendChild(h('label', { class: 'tjail', for: 'tj-' + key }, jIn, icon('card'), h('span', { text: 'Get Out of Jail Free card' + (jc > 1 ? ' (1 of ' + jc + ')' : '') })));
    }
    return col;
  }

  // ================================================================== CENTRE STAGE PANELS
  function stageKind(st) {
    if (!st || st.phase === 'gameOver') return null;
    if (st.trade) return 'trade';
    if (st.phase === 'auction' && st.auction) return 'auction';
    if (st.phase === 'debt' && st.debt) return 'debt';
    if (st.phase === 'buy' && st.pending) return 'buy';
    return null;
  }
  function stageKey(st, k) {
    if (k === 'trade') return 'trade:' + (st.trade.id || '') + st.trade.from + st.trade.to;
    if (k === 'auction') return 'auction:' + st.auction.idx;
    if (k === 'debt') return 'debt:' + st.debt.pid;
    if (k === 'buy') return 'buy:' + st.pending.idx + ':' + st.turn;
    return '';
  }
  function renderStage(st) {
    var k = stageKind(st), stage = G.el.stage;
    if (!stage) return;
    if (!k) { if (G.stageKind) { clear(stage); stage.classList.remove('on'); G.stageKind = null; G.stage = null; } return; }
    var key = stageKey(st, k);
    if (G.stageKind !== key) {
      clear(stage);
      G.stage = STAGES[k](st);
      stage.appendChild(G.stage.el);
      G.stageKind = key;
      stage.classList.add('on');
    }
    var fk = doc.activeElement && stage.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-fk') : null;
    G.stage.update(st);
    if (fk) refocus(stage, fk);
  }
  function sbtn(label, cls, fn, opts) {
    opts = opts || {};
    var b = h('button', { class: 'btn sbtn ' + cls, type: 'button', 'data-fk': opts.fk || label, title: opts.title, onclick: function () { if (G.busy || G.animating) return; fn(); } },
      opts.icon ? icon(opts.icon) : null, h('span', { text: label }), opts.key ? h('kbd', { text: opts.key }) : null);
    if (opts.disabled) { b.disabled = true; b.setAttribute('data-off', '1'); }
    return b;
  }
  function whoLine(st, pid, verb) {
    var p = playerOf(st, pid), ctl = isCtl(pid);
    if (!p) return h('div', { class: 'who-line' });
    if (ctl) return h('div', { class: 'who-line me', style: { '--pc': safeColor(p.color) } }, tokenDisc(p.token, p.color, 'sm'), h('b', { text: (humansHere() > 1 ? p.name : 'You') + ' — ' + verb }));
    return h('div', { class: 'who-line wait' }, icon('hourglass'), h('span', { text: 'Waiting for ' + p.name + '…' }));
  }
  var STAGES = {
    buy: function () {
      var el = h('div', { class: 'panel stage-panel buy-panel', role: 'region', 'aria-label': 'Property for sale' });
      return { el: el, update: function (st) {
        clear(el);
        var idx = st.pending.idx, s = SPACES[idx], cur = curPlayer(st), ctl = isCtl(cur.id), L = ctl ? legal(st, cur.id) : [];
        el.appendChild(h('div', { class: 'kicker', text: 'For sale' }));
        el.appendChild(deedCard(st, idx, { compact: true }));
        el.appendChild(whoLine(st, cur.id, 'buy it or send it to auction?'));
        if (ctl) {
          var short = (s.price || 0) - cur.cash;
          el.appendChild(h('p', { class: 'cash-line', text: short > 0 ? 'You have ' + money(cur.cash) + ' — ' + money(short) + ' short. Mortgage or sell to raise it, or auction.' : 'You have ' + money(cur.cash) + ' → ' + money(cur.cash - s.price) + ' after buying.' }));
          el.appendChild(h('div', { class: 'row-btns' },
            sbtn('Buy ' + money(s.price), 'primary', function () { act(cur.id, { type: 'buy' }); }, { key: 'B', disabled: L.indexOf('buy') < 0, title: L.indexOf('buy') < 0 ? 'Not enough cash' : '' }),
            sbtn('Auction', 'secondary', function () { act(cur.id, { type: 'auction' }); }, { key: 'A', disabled: L.indexOf('auction') < 0 })));
          if (short > 0) el.appendChild(h('button', { class: 'btn ghost sm sbtn', type: 'button', onclick: function () { openManage(cur.id); } }, icon('manage'), 'Raise cash'));
        }
      } };
    },
    auction: function () {
      var el = h('div', { class: 'panel stage-panel auction-panel', role: 'region', 'aria-label': 'Auction' });
      var custom = h('input', { class: 'input', type: 'number', min: '1', step: '1', placeholder: 'Amount', 'aria-label': 'Custom bid', 'data-fk': 'au-custom',
        onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); customBid(); } e.stopPropagation(); } });
      var lastIdx = null;
      function customBid() {
        var st = G.state, a = st && st.auction; if (!a) return;
        var pid = a.bidders[a.cur], me = playerOf(st, pid), v = Math.floor(+custom.value || 0);
        if (v <= a.high) { toast('Bid more than ' + money(a.high) + '.', 'error'); return; }
        if (me && v > me.cash) { toast('You only have ' + money(me.cash) + '.', 'error'); return; }
        custom.value = '';
        act(pid, { type: 'bid', amount: v });
      }
      return { el: el, update: function (st) {
        var a = st.auction, s = SPACES[a.idx] || {}, g = GROUPS[s.group] || {};
        if (lastIdx !== a.idx) { custom.value = ''; lastIdx = a.idx; }
        var keep = custom.parentNode ? custom : null;
        clear(el);
        el.appendChild(h('div', { class: 'au-top', style: { '--gc': s.type === 'street' ? g.color : INK } },
          h('span', { class: 'kicker', text: 'Auction' }), h('span', { class: 'au-name' }, h('span', { class: 'gdot' }), h('b', { text: s.name })), h('span', { class: 'au-list', text: 'List price ' + money(s.price) })));
        var hb = a.highBidder ? playerOf(st, a.highBidder) : null;
        el.appendChild(h('div', { class: 'au-high' + (hb ? '' : ' none') }, h('span', { class: 'mini-h', text: hb ? 'High bid' : 'No bids yet' }),
          h('b', { class: 'au-amt', text: money(a.high || 0) }), hb ? h('span', { class: 'au-by' }, tokenDisc(hb.token, hb.color, 'sm'), h('span', { style: { color: nameColor(hb.color) }, text: hb.name })) : null));
        var bl = h('div', { class: 'au-bidders', 'aria-label': 'Still bidding' });
        a.bidders.forEach(function (pid, k) {
          var p = playerOf(st, pid); if (!p) return;
          bl.appendChild(h('span', { class: 'au-b' + (k === a.cur ? ' cur' : ''), style: { '--pc': safeColor(p.color) }, title: p.name }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: p.name })));
        });
        el.appendChild(bl);
        var pid = a.bidders[a.cur], me = playerOf(st, pid), ctl = isCtl(pid);
        el.appendChild(whoLine(st, pid, 'your bid'));
        if (ctl && me) {
          var L = legal(st, pid), canBid = L.indexOf('bid') >= 0;
          var quick = h('div', { class: 'au-quick' });
          [1, 10, 50, 100].forEach(function (inc) {
            var amt = (a.high || 0) + inc;
            quick.appendChild(sbtn('+' + money(inc), 'secondary', function () { act(pid, { type: 'bid', amount: amt }); }, { fk: 'q' + inc, disabled: !canBid || amt > me.cash, title: amt > me.cash ? 'You have ' + money(me.cash) : 'Bid ' + money(amt) }));
          });
          el.appendChild(quick);
          custom.min = String((a.high || 0) + 1); custom.max = String(me.cash);
          el.appendChild(h('div', { class: 'au-custom' }, h('span', { class: 'cur', text: '$' }), keep || custom,
            sbtn('Bid', 'primary', customBid, { fk: 'au-bid', disabled: !canBid }),
            sbtn('Pass', 'ghost', function () { act(pid, { type: 'pass' }); }, { fk: 'au-pass', disabled: L.indexOf('pass') < 0 })));
          el.appendChild(h('p', { class: 'cash-line', text: 'You have ' + money(me.cash) + '.' }));
        }
      } };
    },
    debt: function () {
      var el = h('div', { class: 'panel stage-panel debt-panel', role: 'region', 'aria-label': 'Money owed' });
      var tray = null, trayKey = null, self;
      function redraw() { if (G.state && G.state.debt) { var fk = doc.activeElement && el.contains(doc.activeElement) ? doc.activeElement.getAttribute('data-fk') : null; self.update(G.state); if (fk) refocus(el, fk); } }
      // The payer counts the money out: tap bills in the wallet to put them on the tray, tap the tray to take
      // one back. Hand over needs enough and no bill to spare; the bank gives the change.
      function handOver(st, d, p) {
        var w = walletOf(p), k, key = d.pid + '|' + d.amount + '|' + (d.reason || '') + '|' + (d.creditor || '');
        if (trayKey !== key || !tray) { tray = DEN.map(function () { return 0; }); trayKey = key; }
        for (k = 0; k < DEN.length; k++) tray[k] = Math.max(0, Math.min(tray[k], w[k]));
        var tot = sumBills(tray), prob = tot >= d.amount ? ecall('handProblem', [w, tray, d.amount], null) : null;
        el.appendChild(h('div', { class: 'kicker' }, icon('coin'), h('span', { text: 'Pay up' })));
        el.appendChild(h('div', { class: 'debt-big' }, h('b', { text: money(d.amount) }), h('span', { text: ' to ' + creditorName(st, d) })));
        if (d.reason) el.appendChild(h('p', { class: 'debt-why', text: String(d.reason) }));
        var wr = h('div', { class: 'wallet-row pick' });
        billOrder().forEach(function (k2) {
          var left = w[k2] - tray[k2];
          if (left > 0) wr.appendChild(billStack(DEN[k2], left, { onClick: function () { tray[k2]++; redraw(); }, title: 'Hand over a $' + DEN[k2], label: 'Add a $' + DEN[k2] + ' bill (' + left + ' left)', fk: 'hw-' + DEN[k2] }));
        });
        if (!wr.children.length) wr.appendChild(h('span', { class: 'wallet-empty', text: 'All your bills are on the tray' }));
        el.appendChild(h('div', { class: 'raise-wrap' }, h('span', { class: 'mini-h', text: 'Your wallet — tap a bill to hand it over' }), wr));
        var tr = h('div', { class: 'wallet-row tray' + (tot ? '' : ' empty') });
        billOrder().forEach(function (k2) {
          if (tray[k2] > 0) tr.appendChild(billStack(DEN[k2], tray[k2], { onClick: function () { tray[k2]--; redraw(); }, title: 'Take a $' + DEN[k2] + ' back', label: 'Take back a $' + DEN[k2] + ' bill', fk: 'ht-' + DEN[k2] }));
        });
        if (!tot) tr.appendChild(h('span', { class: 'wallet-empty', text: 'Nothing yet' }));
        var line;
        if (tot < d.amount) line = h('span', { class: 'mini-h', text: money(tot) + ' of ' + money(d.amount) + ' — ' + money(d.amount - tot) + ' to go' });
        else if (prob) line = h('span', { class: 'mini-h bad', text: String(prob) });
        else line = h('span', { class: 'mini-h good', text: tot > d.amount ? money(tot) + ' — you get ' + money(tot - d.amount) + ' back in change' : 'Exactly ' + money(d.amount) });
        el.appendChild(h('div', { class: 'raise-wrap' }, h('span', { class: 'mini-h', text: 'Handing over' }), tr, line));
        var ok = tot >= d.amount && !prob;
        el.appendChild(h('div', { class: 'row-btns' },
          sbtn(ok ? 'Hand over ' + money(tot) : 'Hand over', 'primary', function () { act(d.pid, { type: 'payDebt', bills: tray.slice() }); }, { fk: 'd-pay', icon: 'coin', disabled: !ok, title: ok ? '' : 'Put enough bills on the tray, with none to spare' }),
          sbtn('Count it for me', 'secondary', function () { var g = ecall('pickBills', [w, d.amount], null); if (g) { tray = g.slice(); redraw(); } }, { fk: 'd-count' }),
          tot ? sbtn('Clear', 'ghost', function () { tray = DEN.map(function () { return 0; }); redraw(); }, { fk: 'd-clear' }) : null,
          sbtn('Manage', 'ghost', function () { openManage(d.pid); }, { fk: 'd-man', icon: 'manage' })));
      }
      self = { el: el, update: function (st) {
        clear(el);
        var d = st.debt, p = playerOf(st, d.pid), ctl = isCtl(d.pid);
        if (!p) return;
        var short = Math.max(0, d.amount - p.cash);
        if (ctl && !short && exactFor(st, p.id)) { handOver(st, d, p); return; }
        el.appendChild(h('div', { class: 'kicker warn' }, icon('warn'), h('span', { text: 'Money owed' })));
        el.appendChild(h('div', { class: 'debt-big' }, h('b', { text: money(d.amount) }), h('span', { text: ' to ' + creditorName(st, d) })));
        if (d.reason) el.appendChild(h('p', { class: 'debt-why', text: String(d.reason) }));
        if (exactFor(st, p.id)) {
          el.appendChild(h('div', { class: 'debt-meter' }, h('span', { class: 'mini-h', text: 'Cash ' + money(p.cash) }),
            h('span', { class: 'bar' }, h('span', { class: 'fill', style: { width: Math.min(100, Math.round(p.cash / Math.max(1, d.amount) * 100)) + '%' } })),
            h('span', { class: 'mini-h ' + (short ? 'bad' : 'good'), text: short ? money(short) + ' short' : 'Enough to pay' })));
        } else el.appendChild(h('p', { class: 'debt-why', text: short ? p.name + ' is short and needs to raise cash.' : p.name + ' has enough to pay.' }));
        el.appendChild(whoLine(st, d.pid, short ? 'raise the cash' : 'settle up'));
        if (!ctl) return;
        var L = legal(st, d.pid);
        // quick ways to raise money
        var opts = h('div', { class: 'raise' });
        propsOf(st, d.pid).forEach(function (i) {
          var s = SPACES[i], pr = propOf(st, i);
          var cs = SPACES[i].type === 'street' ? check('canSell', st, d.pid, i) : { ok: false };
          var cm = pr.mortgaged ? { ok: false } : check('canMortgage', st, d.pid, i);
          if (cs.ok) opts.appendChild(sbtn('Sell house on ' + s.name + ' +' + money(Math.floor(ecall('buildCost', [i], 0) / 2)), 'secondary sm', function () { act(d.pid, { type: 'sell', idx: i }); }, { fk: 'ds-' + i }));
          else if (cm.ok) opts.appendChild(sbtn('Mortgage ' + s.name + ' +' + money(ecall('mortgageValue', [i], 0)), 'secondary sm', function () { act(d.pid, { type: 'mortgage', idx: i }); }, { fk: 'dm-' + i }));
        });
        if (opts.children.length) el.appendChild(h('div', { class: 'raise-wrap' }, h('span', { class: 'mini-h', text: 'Raise cash' }), opts));
        el.appendChild(h('div', { class: 'row-btns' },
          sbtn('Pay ' + money(d.amount), 'primary', function () { act(d.pid, { type: 'payDebt' }); }, { fk: 'd-pay', disabled: L.indexOf('payDebt') < 0, title: L.indexOf('payDebt') < 0 ? 'Raise more cash first' : '' }),
          sbtn('Manage', 'secondary', function () { openManage(d.pid); }, { fk: 'd-man', icon: 'manage' }),
          sbtn('Declare bankruptcy', 'danger', function () { askBankrupt(d.pid); }, { fk: 'd-bk', disabled: L.indexOf('bankrupt') < 0 })));
      } };
      return self;
    },
    trade: function () {
      var el = h('div', { class: 'panel stage-panel trade-panel', role: 'region', 'aria-label': 'Trade offer' });
      return { el: el, update: function (st) {
        clear(el);
        var t = st.trade, from = playerOf(st, t.from), to = playerOf(st, t.to);
        if (!from || !to) return;
        el.appendChild(h('div', { class: 'kicker' }, icon('trade'), h('span', { text: 'Trade offer' })));
        el.appendChild(h('p', { class: 'tr-sum' }, h('b', { style: { color: nameColor(from.color) }, text: from.name }), ' offers ', h('b', { style: { color: nameColor(to.color) }, text: to.name }), ' a deal'));
        var cols = h('div', { class: 'tr-cols' });
        cols.appendChild(offerList(st, from, t.give, from.name + ' gives'));
        cols.appendChild(offerList(st, to, t.get, to.name + ' gives'));
        el.appendChild(cols);
        var fee = 0;
        (t.give.props || []).forEach(function (i) { if (propOf(st, i).mortgaged) fee += Math.round(ecall('mortgageValue', [i], 0) * 0.1); });
        if (isCtl(t.to)) {
          if (fee) el.appendChild(h('p', { class: 'cash-line', text: 'Accepting costs ' + money(fee) + ' interest on mortgaged property you receive.' }));
          el.appendChild(whoLine(st, t.to, 'accept or reject?'));
          var L = legal(st, t.to);
          el.appendChild(h('div', { class: 'row-btns' },
            sbtn('Accept', 'primary', function () { act(t.to, { type: 'respondTrade', accept: true }); }, { fk: 'tr-yes', icon: 'check', disabled: L.indexOf('respondTrade') < 0 }),
            sbtn('Reject', 'secondary', function () { act(t.to, { type: 'respondTrade', accept: false }); }, { fk: 'tr-no', icon: 'close', disabled: L.indexOf('respondTrade') < 0 })));
        } else {
          el.appendChild(whoLine(st, t.to, ''));
          if (isCtl(t.from)) el.appendChild(h('div', { class: 'row-btns' }, sbtn('Cancel offer', 'secondary', function () { act(t.from, { type: 'cancelTrade' }); }, { fk: 'tr-cancel', icon: 'close' })));
        }
      } };
    }
  };
  function offerList(st, p, side, title) {
    side = side || {};
    var ul = h('ul', { class: 'offer' });
    (side.props || []).forEach(function (i) {
      var s = SPACES[i], g = GROUPS[s.group] || {}, pr = propOf(st, i);
      ul.appendChild(h('li', { style: { '--gc': g.color || INK } }, h('span', { class: 'gdot' }), h('span', { text: s.name + (pr.mortgaged ? ' (mortgaged)' : '') })));
    });
    if (side.cash) ul.appendChild(h('li', { class: 'cash' }, icon('coin'), h('span', { text: money(side.cash) })));
    if (side.jailCards) ul.appendChild(h('li', { class: 'cash' }, icon('card'), h('span', { text: 'Get Out of Jail Free card' })));
    if (!ul.children.length) ul.appendChild(h('li', { class: 'nothing', text: 'Nothing' }));
    return h('div', { class: 'offer-col', style: { '--pc': safeColor(p.color) } }, h('h3', { class: 'offer-h' }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: title })), ul);
  }

  // ---------------------------------------------------------------- card reveal
  function showCard(ev, st, mode) {
    var deck = ev.deck === 'chest' ? 'chest' : 'chance';
    var c = (CARDS[deck] || []).filter(function (x) { return x.id === ev.id; })[0];
    var text = c ? c.text : '';
    var layer = G.el.cardLayer;
    if (!layer) return Promise.resolve();
    if (G.cardTimer) clearTimeout(G.cardTimer);
    clear(layer);
    var who = playerOf(st, ev.pid);
    var el = h('button', { class: 'reveal rv-' + deck, type: 'button', 'aria-label': DECK_NAMES[deck] + ' card: ' + text + ' (click to dismiss)' },
      h('span', { class: 'rv-inner' },
        h('span', { class: 'rv-face rv-back' }, h('span', { class: 'deck-gl', html: deck === 'chance' ? GLYPH.gust : GLYPH.twoflat }), h('span', { class: 'deck-nm', text: DECK_NAMES[deck] })),
        h('span', { class: 'rv-face rv-front' },
          h('span', { class: 'rv-h' }, h('span', { class: 'rv-gl', html: deck === 'chance' ? GLYPH.gust : GLYPH.twoflat }), h('span', { text: DECK_NAMES[deck] })),
          who ? h('span', { class: 'rv-who', style: { '--pc': safeColor(who.color) } }, tokenDisc(who.token, who.color, 'sm'),
            h('span', { class: 'rv-wn', style: { color: legible(safeColor(who.color), '#ffffff') }, text: who.name }), h('span', { text: ' drew this card' })) : null,
          h('span', { class: 'rv-t', text: text }))));
    var keep = !!(c && c.fx && c.fx.type === 'jailFree');
    var flown = false;
    function remove() { if (el.parentNode) el.parentNode.removeChild(el); if (!layer.children.length) layer.classList.remove('on'); }
    function dismiss() {
      if (G.cardTimer) { clearTimeout(G.cardTimer); G.cardTimer = null; }
      G.cardPid = null;
      if (!el.parentNode || el.classList.contains('leaving')) return;
      el.classList.add('leaving');
      // a Get Out of Jail Free card goes into the drawer's hand; every other card slides back under its deck
      var R = fxBox(el), row = G.prow && G.prow[ev.pid];
      var T = keep ? (row ? fxBox(row.tags) || fxBox(row.el) : null) : fxBox(deckTop(deck));
      if (!flown || reduced() || !R || !T || !el.animate) {
        el.classList.add('gone');
        setTimeout(remove, reduced() ? 0 : 220);
        return;
      }
      var dx = T.x - R.x, dy = T.y - R.y, sc = keep ? Math.max(0.08, 34 / R.w) : Math.max(0.1, T.w / R.w);
      var dur = Math.round((keep ? 640 : 560) * paceK(backlogMode()));
      if (!keep) el.classList.remove('open');                 // turn it face down on the way back
      var a = el.animate([{ transform: 'none', opacity: 1 },
        { transform: 'translate(' + (dx * 0.35).toFixed(1) + 'px,' + (dy * 0.35 - (keep ? 40 : 10)).toFixed(1) + 'px) scale(' + ((1 + sc) / 2).toFixed(3) + ') rotate(' + (keep ? 6 : (deck === 'chance' ? -2 : 2)) + 'deg)', opacity: 1, offset: 0.45 },
        { transform: 'translate(' + dx.toFixed(1) + 'px,' + dy.toFixed(1) + 'px) scale(' + sc.toFixed(3) + ') rotate(' + (keep ? 12 : (deck === 'chance' ? -4 : 4)) + 'deg)', opacity: keep ? 0 : 0.15 }],
        { duration: dur, easing: 'cubic-bezier(.45,0,.35,1)', fill: 'forwards' });
      a.onfinish = remove;
      setTimeout(remove, dur + 400);
      if (keep && row) setTimeout(function () { var tg = row.tags.querySelector('.jcard'); if (tg) { tg.classList.remove('landed'); void tg.offsetWidth; tg.classList.add('landed'); } }, dur - 60);
    }
    el.addEventListener('click', dismiss);
    G.dismissCard = dismiss;
    G.cardPid = ev.pid || null; G.cardHurried = false;
    layer.appendChild(el);
    layer.classList.add('on');
    if (mode !== 'skip') SFX.play('card', 140);
    var D = (reduced() || mode === 'skip' || !el.animate) ? null : fxBox(deckTop(deck));
    if (!D) el.classList.add('open', 'instant');
    else {
      // lift the top card off its pile and bring it up to read
      el.classList.add('flown');
      var R0 = fxBox(el);
      if (R0) {
        flown = true;
        var sx = Math.max(0.1, D.w / R0.w), rot = deck === 'chance' ? -4 : 4, K0 = paceK(mode);
        el.animate([{ transform: 'translate(' + (D.x - R0.x).toFixed(1) + 'px,' + (D.y - R0.y).toFixed(1) + 'px) scale(' + sx.toFixed(3) + ') rotate(' + rot + 'deg)', opacity: 1 },
          { transform: 'translate(' + ((D.x - R0.x) * 0.4).toFixed(1) + 'px,' + ((D.y - R0.y) * 0.4 - 24).toFixed(1) + 'px) scale(' + ((sx + 1) / 2).toFixed(3) + ') rotate(' + (rot / 2) + 'deg)', opacity: 1, offset: 0.5 },
          { transform: 'none', opacity: 1 }], { duration: Math.round(560 * K0), easing: 'cubic-bezier(.2,.8,.25,1)', fill: 'both' });
      }
      void el.offsetWidth; el.classList.add('open');
    }
    G.cardTimer = setTimeout(dismiss, mode === 'fast' ? 2000 : 3200);
    return wait(mode === 'skip' ? 0 : mode === 'fast' ? 550 : 1250);
  }

  // ---------------------------------------------------------------- game over
  function endReason(st) {
    var ev = (st.events || []).filter(function (e) { return e && e.type === 'gameOver'; })[0];
    var r = ev && ev.reason;
    if (!r) {
      var txt = (st.log || []).slice(-6).map(function (e) { return String(e && e.text || '').toLowerCase(); }).join(' \n ');
      if (/round limit/.test(txt)) r = 'rounds';
      else if (/time limit|time’s up|time's up|out of time|time is up/.test(txt)) r = 'time';
      else if (/ended (the game )?early|ended the game|game (was )?ended|called the game|end(ed)? the game/.test(txt)) r = 'manual';
      else if (/bankrupt/.test(txt)) r = 'bankruptcy';
    }
    if (!r) r = st.players.filter(function (p) { return !p.bankrupt; }).length <= 1 ? 'bankruptcy' : 'manual';
    var map = {
      rounds: { k: 'rounds', text: 'Round limit reached — the richest player wins' },
      time: { k: 'time', text: 'Time limit reached — the richest player wins' },
      manual: { k: 'manual', text: 'Game ended early — the richest player wins' },
      bankruptcy: { k: 'bankruptcy', text: 'Last tycoon standing — everyone else went bankrupt' }
    };
    return map[r] || map.manual;
  }
  function showGameOver(st, force) {
    if (G.goModal && !G.goModal.closed) return;
    var w = playerOf(st, st.winner), why = endReason(st);
    var ranked = st.players.slice().sort(function (a, b) {
      if (a.bankrupt !== b.bankrupt) return a.bankrupt ? 1 : -1;
      return (netWorth(st, b.id) - netWorth(st, a.id)) || (b.cash - a.cash);
    });
    if (w) ranked = [w].concat(ranked.filter(function (p) { return p.id !== w.id; }));
    G.goModal = openModal({ title: 'Game over', cls: 'gameover wide', sticky: !force,
      render: function (body) {
        body.appendChild(h('div', { class: 'go-hero', style: { '--pc': safeColor(w ? w.color : INK) } },
          starRow(4),
          w ? tokenDisc(w.token, w.color, 'xxl') : null,
          h('div', { class: 'go-why', text: why.text }),
          h('div', { class: 'go-win' }, w ? h('span', { style: { color: nameColor(w.color) }, text: w.name }) : null, h('span', { text: w ? ' wins!' : 'Game over' }))));
        var tbl = h('table', { class: 'standings' }, h('thead', null, h('tr', null, h('th', { text: '#' }), h('th', { text: 'Player' }), h('th', { text: 'Net worth' }), h('th', { text: 'Cash' }), h('th', { text: 'Properties' }))));
        var tb = h('tbody');
        ranked.forEach(function (p, k) {
          tb.appendChild(h('tr', { class: p.bankrupt ? 'bk' : '' }, h('td', { text: String(k + 1) }),
            h('td', null, h('span', { class: 'st-p' }, tokenDisc(p.token, p.color, 'sm'), h('span', { text: p.name }), p.bankrupt ? h('span', { class: 'tag bk', text: 'Bankrupt' }) : null)),
            h('td', { text: p.bankrupt ? '—' : money(netWorth(st, p.id)) }), h('td', { text: money(p.cash) }), h('td', { text: String(propsOf(st, p.id).length) })));
        });
        tbl.appendChild(tb);
        body.appendChild(tbl);
      },
      actions: [{ label: 'View the board', cls: 'secondary', icon: 'eye', close: true }, { label: 'Back to menu', cls: 'primary', icon: 'leave', close: true, onClick: function () { fire('onLeave'); } }] });
  }

  // ---------------------------------------------------------------- overlays: host gone + connection
  function setHostGone(on) {
    if (!on) { if (G.hostGoneEl) { if (G.hostGoneEl.parentNode) G.hostGoneEl.parentNode.removeChild(G.hostGoneEl); G.hostGoneEl = null; } return; }
    if (G.hostGoneEl) return;
    G.hostGoneEl = h('div', { class: 'overlay host-gone', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': 'Host disconnected' },
      h('div', { class: 'overlay-card' }, h('span', { class: 'spinner lg', 'aria-hidden': 'true' }), h('h2', { text: 'Host disconnected' }),
        h('p', { text: 'Waiting for them to return… The game will pick up right where it left off.' }),
        h('button', { class: 'btn secondary', type: 'button', onclick: function () { fire('onLeave'); } }, icon('leave'), 'Leave game')));
    doc.body.appendChild(G.hostGoneEl);
  }
  function setConn(c, mode) {
    var b = G.connBanner; if (!b) return;
    if (!mode || mode === 'local' || !c || c === 'ok' || G.screen !== 'game') { b.hidden = true; return; }
    clear(b);
    b.className = 'conn-banner ' + c;
    b.appendChild(c === 'lost' ? icon('warn') : h('span', { class: 'spinner', 'aria-hidden': 'true' }));
    b.appendChild(h('span', { text: c === 'lost' ? 'Connection lost — trying to get you back in.' : 'Reconnecting…' }));
    b.hidden = false;
  }

  // ---------------------------------------------------------------- toasts + tooltip
  function toast(text, kind) {
    ensureRoot();
    kind = kind === 'error' || kind === 'good' ? kind : 'info';
    var t = h('div', { class: 'toast ' + kind, role: kind === 'error' ? 'alert' : 'status' }, icon(kind === 'error' ? 'warn' : kind === 'good' ? 'check' : 'info'), h('span', { text: String(text == null ? '' : text) }));
    t.addEventListener('click', function () { if (t.parentNode) t.parentNode.removeChild(t); });
    G.toastBox.appendChild(t);
    while (G.toastBox.children.length > 4) G.toastBox.removeChild(G.toastBox.firstChild);
    setTimeout(function () { t.classList.add('out'); }, kind === 'error' ? 4600 : 3400);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, kind === 'error' ? 5000 : 3800);
  }
  function hideTip() { if (G.tip) { G.tip.classList.remove('on'); G.tipFor = null; } }
  function showTip(i, el) {
    var st = G.state; if (!st || !G.tip || G.modals.length) return;
    var s = SPACES[i]; if (!s) return;
    var t = G.tip; clear(t);
    var g = GROUPS[s.group];
    t.appendChild(h('div', { class: 'tip-h' }, g ? h('span', { class: 'gdot', style: { '--gc': g.color } }) : null, h('b', { text: s.type === 'chance' || s.type === 'chest' ? DECK_NAMES[s.type] + ' card' : s.name })));
    var lines = [];
    if (s.type === 'street' || s.type === 'rail' || s.type === 'util') {
      var pr = propOf(st, i), o = pr.owner ? playerOf(st, pr.owner) : null;
      if (g) lines.push(g.name);
      if (!o) lines.push('For sale · ' + money(s.price));
      else {
        t.appendChild(h('div', { class: 'tip-own' }, tokenDisc(o.token, o.color, 'xs'), h('span', { text: 'Owned by ' + o.name })));
        if (pr.mortgaged) lines.push('Mortgaged — no rent');
        else {
          var rn = rentNow(st, i);
          if (s.type === 'util') lines.push('Rent: ' + ((ownsGroup(st, o.id, 'util') ? (DATA.UTIL_MULT || [4, 10])[1] : (DATA.UTIL_MULT || [4, 10])[0])) + '× the dice');
          else if (rn !== null) lines.push('Rent now ' + money(rn));
          if (pr.houses) lines.push(pr.houses === 5 ? 'Hotel' : plural(pr.houses, 'house'));
        }
      }
    } else if (s.type === 'tax') lines.push('Pay ' + money(s.amount));
    else if (s.type === 'parking' && st.options && st.options.freeParking) lines.push('Jackpot ' + money(st.pot || 0));
    else if (s.type === 'go') lines.push('Collect ' + money(RULES.goSalary || 200));
    var here = st.players.filter(function (p) { return !p.bankrupt && p.pos === i; }).map(function (p) { return p.name + (i === 10 && p.inJail ? ' (in jail)' : ''); });
    if (here.length) lines.push('Here: ' + here.join(', '));
    lines.forEach(function (l) { t.appendChild(h('div', { class: 'tip-l', text: l })); });
    t.appendChild(h('div', { class: 'tip-hint', text: 'Click for details' }));
    t.classList.add('on');
    var r = el.getBoundingClientRect(), tw = t.offsetWidth, th = t.offsetHeight, vw = root.innerWidth, vh = root.innerHeight, side = sideOf(i), x, y;
    if (side === 'l' || (side === 'c' && (i === 10 || i === 20))) { x = r.right + 10; y = r.top + r.height / 2 - th / 2; }
    else if (side === 'r' || (side === 'c')) { x = r.left - tw - 10; y = r.top + r.height / 2 - th / 2; }
    else if (side === 't') { x = r.left + r.width / 2 - tw / 2; y = r.bottom + 10; }
    else { x = r.left + r.width / 2 - tw / 2; y = r.top - th - 10; }
    x = Math.max(8, Math.min(vw - tw - 8, x)); y = Math.max(8, Math.min(vh - th - 8, y));
    t.style.left = Math.round(x) + 'px'; t.style.top = Math.round(y) + 'px';
    G.tipFor = i;
  }

  // ---------------------------------------------------------------- keyboard
  function onKey(e) {
    if (e.defaultPrevented) return;
    var t = e.target, tag = t && t.tagName;
    var typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable);
    if (e.key === 'Escape') {
      if (G.talkMenu) { e.preventDefault(); closeTalkMenu(); return; }
      var tm = topModal();
      if (tm && !tm.opts.noClose) { e.preventDefault(); tm.close('esc'); return; }
      if (G.dismissCard && G.el.cardLayer && G.el.cardLayer.children.length) { G.dismissCard(); return; }
      if (typing && t.blur) t.blur();
      return;
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (G.screen !== 'game' || !G.state || G.modals.length || G.hostGoneEl) return;
    var k = e.key;
    if (G.shake && !G.shake.released && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'a' || k === 'A' || k === 'd' || k === 'D')) {
      addSpin(k === 'ArrowRight' || k === 'd' || k === 'D' ? 0.5 : -0.5);
      e.preventDefault(); e.stopPropagation(); return;
    }
    if ((k === ' ' || k === 'Enter') && (tag === 'BUTTON' || tag === 'A' || (t && t.getAttribute && t.getAttribute('role') === 'button'))) return;   // native activation
    var st = G.state, actor = mustAct(st), ctl = isCtl(actor), L = ctl ? legal(st, actor) : [];
    var handled = true;
    if (k === ' ' || k === 'Spacebar' || k === 'Enter') {
      if (G.busy || G.animating || e.repeat || G.shake) { e.preventDefault(); return; }
      if (L.indexOf('roll') >= 0) { if (reduced()) act(actor, { type: 'roll' }); else startShake(actor, 'key'); }
      else if (L.indexOf('endTurn') >= 0) act(actor, { type: 'endTurn' });
      else handled = false;
    } else if (k === 'b' || k === 'B') {
      if (L.indexOf('buy') >= 0 && !G.busy && !G.animating && !e.repeat) act(actor, { type: 'buy' }); else handled = false;
    } else if (k === 'a' || k === 'A') {
      if (L.indexOf('auction') >= 0 && !G.busy && !G.animating && !e.repeat) act(actor, { type: 'auction' }); else handled = false;
    } else if (k === 'v' || k === 'V') {
      setView(isTable() ? 'flat' : 'table');
      toast(isTable() ? '3D table view' : 'Flat board view', 'info');
    } else if (k === 'm' || k === 'M') {
      var vp = viewerPid(st);
      if (vp && propsOf(st, vp).length) openManage(vp); else handled = false;
    } else if (k === 't' || k === 'T') {
      var cur = curPlayer(st);
      if (cur && isCtl(cur.id) && legal(st, cur.id).indexOf('proposeTrade') >= 0) openTrade(cur.id); else handled = false;
    } else handled = false;
    if (handled) e.preventDefault();
    else if (k === ' ') e.preventDefault();          // never scroll the page with Space during a game
  }

  // ================================================================== RENDER PIPELINE
  function normCtx(ctx) {
    ctx = ctx || {};
    return { mode: ctx.mode || 'local', controllable: Array.isArray(ctx.controllable) ? ctx.controllable.slice() : [], code: ctx.code || null,
      connection: ctx.connection || 'ok', hostGone: !!ctx.hostGone, chat: Array.isArray(ctx.chat) ? ctx.chat : [], canEndGame: !!ctx.canEndGame,
      autoPlayAt: (typeof ctx.autoPlayAt === 'number' && isFinite(ctx.autoPlayAt)) ? ctx.autoPlayAt : null,
      connected: (ctx.connected && typeof ctx.connected === 'object') ? ctx.connected : null, spectator: !!ctx.spectator };
  }
  function keyOf(st) {
    return st.players.map(function (p) { return p.id + ':' + p.token + ':' + p.name; }).join('|') + '#' + ((st.options && st.options.endsAt) || '');
  }
  // per-game-screen caches; reset whenever the game screen is (re)built so nothing points at old DOM
  function resetGameCaches() {
    G.tokEls = null; G.tokenPos = {}; G.cashShown = {}; G.prow = null;
    G.chatFirst = {}; G.chatPrimed = false; if (G.bubbleTimer) { clearTimeout(G.bubbleTimer); G.bubbleTimer = null; }
    G.stageKind = null; G.stage = null; G.lastLogKey = ''; G.goModal = null; G.chatSeen = 0; G.chatTab = 'log'; G.logScrolled = false;
    if (G.tick) { clearInterval(G.tick); G.tick = null; }
    if (G.cardTimer) { clearTimeout(G.cardTimer); G.cardTimer = null; }
    G.dismissCard = null; G.cardPid = null;
    G.el.timer = G.el.timerTxt = null;
    if (G.walk && G.walk.abort) G.walk.abort();
    G.walk = null; G.walkCool = 0;
    hushTalk(); G.flick = null; G.flickActor = null; G.incoming = {}; G.justBought = {}; G.jbKey = null; G.liveRender = false;
    if (G.cashWait) Object.keys(G.cashWait).forEach(function (k) { clearTimeout(G.cashWait[k]); });
    G.cashWait = {};
  }
  function leaveGameScreen() {
    endShake(false);
    G.queue = []; G.state = null; G.gameKey = null; G.animating = false;
    resetGameCaches();
    if (G.connBanner) G.connBanner.hidden = true;
  }
  function enterGame(st) {
    resetGameCaches();
    var scr = h('section', { class: 'screen game-screen' });
    var board = buildBoard();
    var side = buildSidebar();
    G.el.side = side;
    scr.appendChild(h('div', { class: 'game-layout' }, h('div', { class: 'board-wrap' }, board, G.el.overlay), side));
    G.el.fx = h('div', { class: 'fx-layer' });
    G.el.talkLive = h('div', { class: 'sr', 'aria-live': 'polite' });
    scr.appendChild(G.el.fx);
    scr.appendChild(G.el.talkLive);
    setScreen('game', scr);
    guard('dice-place', placeDiceStatic);              // the dice need their real size to sit on the table
    G.gameKey = keyOf(st);
    G.gameOverFor = st.phase === 'gameOver' ? G.gameKey : null;        // don't pop the results on a resumed finished game
    G.tick = setInterval(function () { guard('timer', tickTimer); guard('autoplay', tickAuto); }, 1000);
    fitNamesSoon(0);
    try { if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(function () { fitNamesSoon(0); }); } catch (e) { /* ignore */ }
  }
  function applyCtxNow(st, ctx) {
    setHostGone(G.screen === 'game' && ctx.hostGone);
    setConn(ctx.connection, ctx.mode);
    if (G.screen === 'game' && G.state && G.el.chatLines) {
      G.ctx = Object.assign({}, G.ctx || {}, { chat: ctx.chat, connection: ctx.connection, hostGone: ctx.hostGone, controllable: ctx.controllable, canEndGame: ctx.canEndGame, code: ctx.code, mode: ctx.mode,
        autoPlayAt: ctx.autoPlayAt, connected: ctx.connected, spectator: ctx.spectator });
      renderLog(G.state, G.ctx);
      renderHead(G.state, G.ctx);
      tickAuto();
      renderBubbles();
    }
  }
  function apply(st, ctx, fresh) {
    var prev = G.state;
    G.state = st; G.ctx = ctx;
    G.liveRender = !fresh && !!prev && st.seq > prev.seq && backlogMode() !== 'skip';
    guard('buys', function () { trackBuys(st, prev, fresh); });
    guard('tokens', function () { ensureTokens(st); syncTokenPositions(st); placeTokens(st); });
    guard('board', function () { renderBoard(st); });
    guard('skyline', function () { renderSkyline(st); });
    guard('dice', function () { showDiceStatic(st.dice); });
    G.cashLag = (!fresh && prev) ? cashLagFor(st) : 0;
    renderSidebar(st, ctx);
    G.cashLag = 0;
    if (!fresh && prev && st.seq > prev.seq) {
      guard('money', function () { moneyFlights(st, prev); });
      if (G.liveRender) guard('boardfx', function () { boardFx(st); });
      guard('deeds', function () { deedFlights(st, prev); });
      guard('talk', function () { tableTalk(st, prev); });
    }
    guard('stage', function () { renderStage(st); });
    guard('modals', function () { G.modals.slice().forEach(function (m) { if (!m.closed && m.opts.onState) m.opts.onState(st, m); }); });
    if (!fresh && prev) guard('events', function () { eventToasts(st); eventSounds(st); });
    guard('ctx', function () { setHostGone(ctx.hostGone); setConn(ctx.connection, ctx.mode); });
    if (st.phase === 'gameOver' && G.gameOverFor !== G.gameKey) { G.gameOverFor = G.gameKey; guard('gameover', function () { showGameOver(st); }); }
    guard('autoplay', tickAuto);
    guard('card', function () {                         // a card someone else drew shouldn't linger into the next turn
      var cp = curPlayer(st);
      if (G.cardPid && !G.cardHurried && cp && cp.id !== G.cardPid && G.dismissCard) {
        G.cardHurried = true;
        if (G.cardTimer) clearTimeout(G.cardTimer);
        G.cardTimer = setTimeout(G.dismissCard, 1200);
      }
    });
    G.liveRender = false;
    refreshDisabled();
  }
  // one or two sounds per applied action, most important first (the dice/hop/card sounds play during animation)
  var SOUND_RANK = ['fanfare', 'sad', 'jail', 'gavel', 'build', 'register', 'cashIn', 'cashOut'];
  function eventSounds(st) {
    if (G.queue.length > 5) return;                    // catching up on a backlog: stay quiet
    var want = {};
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      switch (ev.type) {
        case 'gameOver': want.fanfare = 1; break;
        case 'jail': if (ev.in) want.jail = 1; break;
        case 'auctionEnd': if (ev.winner) want.gavel = 1; break;
        case 'build': want.build = 1; break;
        case 'buy': want.cashOut = 1; break;
        case 'sell': case 'passGo': want.cashIn = 1; break;
        case 'mortgage': want[ev.on ? 'cashIn' : 'cashOut'] = 1; break;
        case 'pay':
          if (ev.to && !ev.from) want.cashIn = 1;
          else if (ev.from && !ev.to) want.cashOut = 1;
          else if (ev.from && ev.to) want.register = 1;
          break;
        case 'bankrupt': want.sad = 1; break;
      }
    });
    var list = SOUND_RANK.filter(function (k) { return want[k]; }).slice(0, 2);
    list.forEach(function (k, i) { SFX.play(k, i * 220); });
  }
  function eventToasts(st) {
    (st.events || []).forEach(function (ev) {
      if (!ev) return;
      var s;
      if (ev.type === 'auctionEnd') {
        s = SPACES[ev.idx] || {};
        if (ev.winner) toast(pname(st, ev.winner) + ' won ' + s.name + ' at auction for ' + money(ev.price) + '.', 'good');
        else toast('No bids — ' + s.name + ' stays with the bank.', 'info');
      } else if (ev.type === 'trade') {
        if (ev.result === 'accepted') toast(pname(st, ev.to) + ' accepted ' + pname(st, ev.from) + '’s trade.', 'good');
        else if (ev.result === 'rejected') toast(pname(st, ev.to) + ' turned down the trade.', 'info');
        else if (ev.result === 'cancelled') toast(pname(st, ev.from) + ' withdrew the trade offer.', 'info');
        else if (ev.result === 'proposed' && isCtl(ev.to) && !isCtl(ev.from)) toast(pname(st, ev.from) + ' sent you a trade offer.', 'info');
      } else if (ev.type === 'bankrupt') {
        toast(pname(st, ev.pid) + ' is bankrupt.', 'info');
      } else if (ev.type === 'pay' && ev.pot && ev.to) {
        toast(pname(st, ev.to) + ' hit the Free Parking jackpot: ' + money(ev.amount) + '!', 'good');
      }
    });
  }
  function render(state, ctx) {
    ensureRoot();
    if (!state || !Array.isArray(state.players) || !state.players.length) return;
    ctx = normCtx(ctx);
    guard('ctx-now', function () { applyCtxNow(state, ctx); });
    var last = G.queue.length ? G.queue[G.queue.length - 1] : null;
    if (last && last.state.seq === state.seq && keyOf(last.state) === keyOf(state)) { last.state = state; last.ctx = ctx; return; }
    if (!G.pumping && G.screen === 'game' && G.state && state.seq === G.state.seq && keyOf(G.state) === keyOf(state)) { apply(state, ctx, false); return; }
    G.queue.push({ state: state, ctx: ctx });
    pump();
  }
  function pump() {
    if (G.pumping) return;
    G.pumping = true;
    var next = function () {
      var item = G.queue.shift();
      if (!item) { G.pumping = false; return; }
      var p;
      try { p = processItem(item); } catch (e) { log('render failed', e); p = Promise.resolve(); }
      Promise.resolve(p).catch(function (e) { log('render failed', e); }).then(function () { setTimeout(next, 0); });
    };
    next();
  }
  function processItem(item) {
    var st = item.state, ctx = item.ctx, prev = G.state;
    var fresh = G.screen !== 'game' || !prev || keyOf(prev) !== keyOf(st) || st.seq < prev.seq;
    if (fresh) { enterGame(st); apply(st, ctx, true); return Promise.resolve(); }
    var evs = (st.seq > prev.seq && Array.isArray(st.events)) ? st.events : [];
    var anim = evs.filter(function (e) { return e && (e.type === 'dice' || e.type === 'move' || e.type === 'card'); });
    if (!anim.length) { apply(st, ctx, false); return Promise.resolve(); }
    G.animating = true;
    refreshDisabled();
    guard('tokens', function () { ensureTokens(st); });
    anim.forEach(function (ev, k) {             // a human's own dice move on this device is walked by hand
      var pv = anim[k - 1], p = ev.type === 'move' ? playerOf(st, ev.pid) : null;
      if (p && !p.isBot && isCtl(ev.pid) && ev.path !== 'jump' && ev.path !== 'back' && pv && pv.type === 'dice' && pv.pid === ev.pid) ev.manual = true;
    });
    var chain = Promise.resolve();
    anim.forEach(function (ev) {
      chain = chain.then(function () {
        var backlog = G.queue.length, mode = backlog > 5 ? 'skip' : backlog > 1 ? 'fast' : 'normal';
        if (ev.type === 'dice') { if (G.cardPid && G.dismissCard) G.dismissCard(); return animDice(ev.d, mode, ev.pid, ev.power); }
        if (ev.type === 'move') return animMove(ev, st, mode);
        return showCard(ev, st, mode);
      }).catch(function (e) { log('animation failed', e); });
    });
    return chain.then(function () { G.animating = false; apply(st, ctx, false); });
  }

  // ================================================================== PUBLIC API
  function safe(fn, name) {
    return function () {
      try { return fn.apply(null, arguments); } catch (e) { log('CHI.UI.' + name + ' failed:', e); return undefined; }
    };
  }
  UI.init = safe(function (handlers) { G.handlers = handlers || {}; G.inited = true; ensureRoot(); }, 'init');
  UI.showMenu = safe(showMenu, 'showMenu');
  UI.setOpenGames = safe(function (list) { G.openGames = Array.isArray(list) ? list : []; renderOpenGames(); }, 'setOpenGames');
  UI.setOnlineStatus = safe(function (s) { G.online = s === 'available' || s === 'unavailable' ? s : 'checking'; updateOnlineUI(); renderOpenGames(); }, 'setOnlineStatus');
  UI.showLobby = safe(showLobby, 'showLobby');
  UI.render = safe(render, 'render');
  UI.toast = safe(toast, 'toast');
  UI.busy = safe(function (b) { G.busy = !!b; refreshDisabled(); }, 'busy');
  // test hook (read-only snapshot of UI internals)
  UI._debug = function () { return { screen: G.screen, animating: G.animating, pumping: G.pumping, queue: G.queue.length, busy: G.busy, modals: G.modals.map(function (m) { return m.opts.cls; }), stage: G.stageKind, seq: G.state ? G.state.seq : null }; };

  // If the controller never boots, say so instead of showing a blank page.
  function bootWatch() {
    setTimeout(function () {
      if (G.inited || G.screen) return;
      ensureRoot();
      G.root.appendChild(h('div', { class: 'boot-fail card' }, h('h1', { text: TITLE() }), h('p', { text: 'The game couldn’t start. Please reload the page.' })));
    }, 9000);
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', bootWatch); else bootWatch();
})(typeof window !== 'undefined' ? window : globalThis);
