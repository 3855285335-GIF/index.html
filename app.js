
(function () {
'use strict';

/* ================= 配置 ================= */
const SUPABASE_URL = 'https://uaoiqbxptnbrvkzjwguc.supabase.co';
const SUPABASE_KEY = 'sb_publishable_2FQ9q01lGWiDntr7VUrzcQ_SkgIo8uf';
const PROJECT_REF  = 'uaoiqbxptnbrvkzjwguc';
// 国内网络连不上 supabase.co 时，把 Cloudflare Worker 中转地址填在这里（例如 'https://chatter-proxy.xxx.workers.dev'，末尾不要加 /）。
// 留空 = 直连 Supabase。图片/语音地址在数据库里始终存直连地址，显示时才换成中转地址，所以两种用户可以互通。
const PROXY_URL = '';
const API_URL = PROXY_URL || SUPABASE_URL;
const canon = u => (PROXY_URL && typeof u === 'string' && u.indexOf(PROXY_URL + '/') === 0) ? SUPABASE_URL + u.slice(PROXY_URL.length) : u;
const disp = u => (PROXY_URL && typeof u === 'string' && u.indexOf(SUPABASE_URL + '/') === 0) ? PROXY_URL + u.slice(SUPABASE_URL.length) : u;
const AUTH_KEY_REF = (function () { try { return new URL(API_URL).hostname.split('.')[0]; } catch (e) { return PROJECT_REF; } })();
// 通话中转（TURN）：两台手机能直连时不经过中转、不花额度；直连失败才走中转，按流量算额度。
// 中转配置从 app_config 的 ice 项获取，网络失败时用上次成功加载的配置。
// STUN：只放 iPhone 5G 真机实测能用的（stun.qq.com 实测不通，不用）
const STUN_SERVER = { urls: ['stun:stun.miwifi.com:3478', 'stun:stun.hitv.com:3478', 'stun:stun.chat.bilibili.com:3478', 'stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] };
const RECALL_MS = 2 * 60 * 1000;
const PAGE = 40;
const TEXT_MAX = 20000;   // 一条文字消息最多 2 万字（数据库触发器同步放宽）

function validTurn(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(p => p && typeof p.username === 'string' && typeof p.credential === 'string' && p.username && p.credential && !/[<>]/.test(p.username + p.credential) &&
      Array.isArray(p.urls) && p.urls.length && p.urls.every(u => typeof u === 'string' && /^turns?:[a-z0-9.\-]+(:\d+)?(\?transport=(udp|tcp))?$/i.test(u)))
    .slice(0, 4).map(p => ({ name: String(p.name || '中转').slice(0, 20), username: p.username, credential: p.credential, urls: p.urls.slice(0, 4) }));
}
let turnList = null, turnFrom = '未配置', iceConfigRequest = null;
function turns() {
  if (!turnList) {
    turnList = validTurn(LS.get('ch2ice', null));
    if (turnList.length) turnFrom = '数据库（缓存）';
  }
  return turnList;
}
function iceServers() { return [STUN_SERVER].concat(turns().map(p => ({ urls: p.urls, username: p.username, credential: p.credential }))); }
function loadIceConfig() {
  if (!sb || !S.me) return Promise.resolve();
  if (iceConfigRequest) return iceConfigRequest;
  const generation = accountGeneration;
  iceConfigRequest = (async function () {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
    try {
      let query = sb.from('app_config').select('value').eq('key', 'ice').maybeSingle();
      if (controller) query = query.abortSignal(controller.signal);
      const { data, error } = await query;
      if (generation !== accountGeneration || error) return;
      const list = validTurn(data?.value?.turn);
      if (list.length) { turnList = list; turnFrom = '数据库'; LS.set('ch2ice', list); }
    } catch (e) { logErr('ice-config', e); }
    finally {
      clearTimeout(timer);
      if (generation === accountGeneration) iceConfigRequest = null;
    }
  })();
  return iceConfigRequest;
}

/* ================= 工具 ================= */
const $ = id => document.getElementById(id);
function nightCfg() { try { return LS.get('ch2night', null); } catch (e) { return null; } }
function nightOnAt(d) {
  const c = nightCfg(); if (!c || !c.on) return false;
  const cur = d.getHours() * 60 + d.getMinutes();
  const a = String(c.from || '23:00').split(':'), b = String(c.to || '07:00').split(':');
  const f = (parseInt(a[0], 10) || 0) * 60 + (parseInt(a[1], 10) || 0);
  const t = (parseInt(b[0], 10) || 0) * 60 + (parseInt(b[1], 10) || 0);
  return f <= t ? (cur >= f && cur < t) : (cur >= f || cur < t);
}
const now = () => Date.now();
const ts = m => Date.parse(String(m.created_at || '').replace(/\.(\d{3})\d+/, '.$1')) || 0;
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uuid = () => (window.crypto && crypto.randomUUID && window.isSecureContext) ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
const pad2 = n => String(n).padStart(2, '0');
const fmtDur = s => pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
const isTemp = id => S.out.has(id);
let lsWarnAt = 0;
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v, silent) {
    const raw = JSON.stringify(v);
    try { localStorage.setItem(k, raw); return true; }
    catch (e) {
      try {
        const uid = S.uid || '';
        const dropKey = (dk) => { if (dk && dk !== k) try { localStorage.removeItem(dk); } catch (e2) {} };
        dropKey('ch2lib4:2.45.4');
        try { localStorage.setItem(k, raw); return true; } catch (e1) {}
        const idx = JSON.parse(localStorage.getItem('ch2mgi:' + uid) || localStorage.getItem('ch2midx:' + uid) || '[]');
        idx.slice(0, 12).forEach(function (cc) { dropKey('ch2m:' + uid + ':' + cc); });
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const lk = localStorage.key(i);
          if (lk && lk.indexOf('ch2m:' + uid + ':') === 0) dropKey(lk);
        }
        try { localStorage.setItem(k, raw); return true; } catch (e2) {}
        dropKey('ch2profc:' + uid);
        dropKey('ch2profcov:' + uid);
        localStorage.setItem(k, raw);
        return true;
      } catch (x) {
        if (!silent && /^ch2(?:outq|dr|mfav|del|pvh):/.test(String(k || '')) && typeof toast === 'function' && now() - lsWarnAt > 8000) {
          lsWarnAt = now();
          toast('本机存储空间不足，部分本地数据未能保存，请清理缓存或释放空间');
        }
        return false;
      }
    }
  },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};
function fmtTime(t) {
  if (!t) return '';
  const d = new Date(t), n = new Date();
  if (!Number.isFinite(d.getTime())) return '';
  const hh = pad2(d.getHours()), mm = pad2(d.getMinutes());
  if (d.toDateString() === n.toDateString()) return hh + ':' + mm;
  if (d.getFullYear() !== n.getFullYear()) return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hh + ':' + mm;
}
const convKeyOf = (a, b) => [a, b].sort().join('::');
const isGroupKey = k => typeof k === 'string' && k.indexOf('g:') === 0;   // 群会话：g:<群id>
const gidOf = k => isGroupKey(k) ? k.slice(2) : '';
const peerOf = (k, me) => { if (isGroupKey(k)) return k; const p = k.split('::'); return p[0] === me ? p[1] : p[0]; };   // 群不按冒号拆
const rowToMsg = r => ({ id: String(r.id), conv: r.conv_key, from_acc: r.from_acc, to_acc: r.to_acc, type: r.type, body: r.body, dur: r.dur, created_at: r.created_at, mentions: r.mentions || null, edited_at: r.edited_at || null, cover: r.cover || null });
const SEP = '\u2063';
function encQ(q, text) { return SEP + 'Q' + q.id + SEP + String(q.snip || '').replace(/[\u2063\r\n]+/g, ' ').slice(0, 40) + SEP + text; }
function parseQ(body) {
  body = typeof body === 'string' ? body : '';
  if (body.charAt(0) !== SEP || body.charAt(1) !== 'Q') return { text: body, q: null };
  const parts = body.split(SEP);
  if (parts.length < 4) return { text: '[回复]', q: null };
  return { q: { id: parts[1].slice(1), snip: parts[2] }, text: parts.slice(3).join(SEP) };
}
function parseCtrlMsg(m) {
  if (!m || m.type !== 'text' || typeof m.body !== 'string' || m.body.charAt(0) !== SEP) return null;
  const tag = m.body.charAt(1);
  if (tag === 'R') {
    const p = m.body.split(SEP);
    if (p.length >= 3) return { kind: 'react', target: p[1].slice(1), emoji: p[2] };
  }
  if (tag === 'T') {
    const p = m.body.split(SEP);
    return { kind: 'pin', target: (p[1] || '').slice(1) };
  }
  if (tag === 'V') {
    const p = m.body.split(SEP);
    if (p.length >= 3) {
      const picks = p[2] ? p[2].split(',').map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < 20) : [];
      return { kind: 'vote', target: (p[1] || '').slice(1), picks: Array.from(new Set(picks)) };
    }
  }
  return null;
}
function isCtrlMsg(m) { return !!parseCtrlMsg(m); }
function parseMusicMsg(body) {
  if (typeof body !== 'string' || body.charAt(0) !== SEP || body.charAt(1) !== 'M') return null;
  const p = body.split(SEP);
  if (p.length < 3) return null;
  try {
    const j = JSON.parse(p[2]);
    if (j && j.t) return j;
  } catch (e) {}
  return null;
}
function parseSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().slice(0, 1000);
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = (u.hostname || '').toLowerCase().replace(/^www\./, '');
    if (!host || (!host.includes('.') && host !== 'localhost')) return null;
    return { href: u.href, host: host.slice(0, 60) };
  } catch (e) { return null; }
}
function parseWebMsg(body) {
  if (typeof body !== 'string' || body.charAt(0) !== SEP || body.charAt(1) !== 'W') return null;
  const p = body.split(SEP);
  if (p.length < 3) return null;
  try {
    const j = JSON.parse(p[2]);
    const safe = parseSafeHttpUrl(j && j.u);
    if (!safe) return null;
    return { u: safe.href, t: String((j && j.t) || safe.host || '网页链接').trim().slice(0, 100), d: safe.host, s: String((j && j.s) || '').trim().slice(0, 160) };
  } catch (e) { return null; }
}
function encWebMsg(obj) {
  const safe = parseSafeHttpUrl(obj && obj.u);
  if (!safe) return '';
  const t = String((obj && obj.t) || safe.host || '网页链接').trim().slice(0, 100);
  const s = String((obj && obj.s) || '').trim().slice(0, 160);
  const payload = { u: safe.href, t: t, d: safe.host };
  if (s) payload.s = s;
  return SEP + 'W' + SEP + JSON.stringify(payload) + SEP + '[网页] ' + t + ' ' + safe.href;
}
function parsePlanMsg(body) {
  if (typeof body !== 'string' || body.charAt(0) !== SEP || body.charAt(1) !== 'A') return null;
  const p = body.split(SEP);
  if (p.length < 3) return null;
  try {
    const j = JSON.parse(p[2]);
    if (!j || !j.id || !j.t) return null;
    return { id: String(j.id).slice(0, 64), t: String(j.t).trim().slice(0, 100), at: String(j.at || '').slice(0, 40), pl: String(j.pl || '').slice(0, 80), tr: !!j.tr, st: String(j.st || 'open'), v: Math.max(1, Number(j.v) || 1) };
  } catch (e) { return null; }
}
function encPlanMsg(pl) {
  if (!pl || !pl.id || !pl.title) return '';
  const obj = { id: String(pl.id), t: String(pl.title).trim().slice(0, 100), at: pl.plan_at ? String(pl.plan_at).slice(0, 40) : '', pl: (pl.place_json && pl.place_json.name) ? String(pl.place_json.name).slice(0, 80) : '', tr: !!pl.is_trip, st: pl.status || 'open', v: pl.plan_version || 1 };
  return SEP + 'A' + SEP + JSON.stringify(obj) + SEP + '[共同计划] ' + obj.t;
}
function parsePollMsg(body) {
  if (typeof body !== 'string' || body.charAt(0) !== SEP || body.charAt(1) !== 'P') return null;
  const p = body.split(SEP);
  if (p.length < 3) return null;
  try {
    const j = JSON.parse(p[2]);
    if (j && typeof j.q === 'string' && j.q.trim() && Array.isArray(j.o) && j.o.length >= 2) {
      return { q: j.q.trim().slice(0, 80), o: j.o.map(x => String(x || '').trim().slice(0, 40)).filter(Boolean).slice(0, 8), m: j.m ? 1 : 0 };
    }
  } catch (e) {}
  return null;
}
function computePolls(msgs) {
  const map = new Map();
  (msgs || []).forEach(m => {
    if (!m || m._st === 'failed') return;
    const c = parseCtrlMsg(m);
    if (!c || c.kind !== 'vote' || !c.target) return;
    let byUser = map.get(c.target);
    if (!byUser) { byUser = new Map(); map.set(c.target, byUser); }
    if (c.picks.length) byUser.set(m.from_acc, c.picks);
    else byUser.delete(m.from_acc);
  });
  return map;
}
function wgsToGcj(lat, lon) {
  if (lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271) return { lat, lon };
  const x = lon - 105, y = lat - 35, pi = Math.PI, a = 6378245, ee = 0.00669342162296594323;
  let dLat = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x)) + (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3 + (20 * Math.sin(y * pi) + 40 * Math.sin(y / 3 * pi)) * 2 / 3 + (160 * Math.sin(y / 12 * pi) + 320 * Math.sin(y * pi / 30)) * 2 / 3;
  let dLon = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x)) + (20 * Math.sin(6 * x * pi) + 20 * Math.sin(2 * x * pi)) * 2 / 3 + (20 * Math.sin(x * pi) + 40 * Math.sin(x / 3 * pi)) * 2 / 3 + (150 * Math.sin(x / 12 * pi) + 300 * Math.sin(x / 30 * pi)) * 2 / 3;
  const rLat = lat / 180 * pi; let m = Math.sin(rLat); m = 1 - ee * m * m; const sm = Math.sqrt(m);
  dLat = (dLat * 180) / ((a * (1 - ee)) / (m * sm) * pi);
  dLon = (dLon * 180) / (a / sm * Math.cos(rLat) * pi);
  return { lat: lat + dLat, lon: lon + dLon };
}
function nativeMapUrls(p) {
  if (!p) return null;
  const lat = Number(p.lat), lon = Number(p.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const name = (p.name || '目的地').slice(0, 80), g = wgsToGcj(lat, lon);
  return {
    amap: 'https://uri.amap.com/navigation?to=' + g.lon.toFixed(6) + ',' + g.lat.toFixed(6) + ',' + encodeURIComponent(name) + '&mode=car&coordinate=gaode&callnative=1',
    apple: 'https://maps.apple.com/?daddr=' + lat.toFixed(6) + ',' + lon.toFixed(6) + '&q=' + encodeURIComponent(name) + '&dirflg=d'
  };
}
function parseLocMsg(body) {
  if (typeof body !== 'string' || body.charAt(0) === SEP || body.indexOf('navigation.html#') < 0) return null;
  const m = /https?:\/\/[^\s]*navigation\.html#([^\s]+)/i.exec(body);
  if (!m) return null;
  try {
    const q = new URLSearchParams(m[1]);
    const rLat = (q.get('lat') || '').trim(), rLon = (q.get('lon') || '').trim();
    if (!/^[+-]?\d+(\.\d+)?$/.test(rLat) || !/^[+-]?\d+(\.\d+)?$/.test(rLon)) return null;
    const lat = +rLat, lon = +rLon;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    const name = (q.get('name') || '位置').slice(0, 80), addr = (q.get('addr') || '').slice(0, 120);
    const clean = new URLSearchParams({ lat: lat.toFixed(6), lon: lon.toFixed(6), name, addr });
    return { lat, lon, name, addr, hash: '#' + clean.toString() };
  } catch (e) { return null; }
}
function computeReactions(msgs) {
  const map = new Map();
  (msgs || []).forEach(m => {
    if (m._st === 'failed') return;
    const c = parseCtrlMsg(m);
    if (!c || c.kind !== 'react' || !c.target || !c.emoji) return;
    let byEm = map.get(c.target);
    if (!byEm) { byEm = new Map(); map.set(c.target, byEm); }
    let who = byEm.get(c.emoji);
    if (!who) { who = new Set(); byEm.set(c.emoji, who); }
    if (who.has(m.from_acc)) who.delete(m.from_acc);
    else who.add(m.from_acc);
    if (!who.size) byEm.delete(c.emoji);
  });
  return map;
}
function computePinnedId(msgs) {
  let pinId = '';
  (msgs || []).forEach(m => {
    if (!m || m._st === 'failed') return;
    const c = parseCtrlMsg(m);
    if (c && c.kind === 'pin') pinId = c.target || '';
  });
  if (!pinId) return '';
  const target = (msgs || []).find(x => x.id === pinId);
  if (!target || target.type === 'recalled' || isHidden(target)) return '';
  return pinId;
}
let hidden = new Set();
let clr = {}, clrUid = null;
function clrOf(conv) { if (clrUid !== S.uid) { clr = LS.get('ch2clr:' + (S.uid || ''), {}) || {}; clrUid = S.uid; } return clr[conv] || 0; }
function setClr(conv, t) { clrOf(conv); clr[conv] = t; LS.set('ch2clr:' + (S.uid || ''), clr); }
const isHidden = m => hidden.has(m.id) || (clrOf(m.conv) > 0 && Date.parse(m.created_at) <= clrOf(m.conv));
const convGone = c => { const t = clrOf(c.convKey); return t > 0 && (Date.parse(c.last_ts || 0) || 0) <= t; };
/* 服务器时间 − 本机时间（手机时间不准时用它校正）：本机临时给消息打的时间和服务器时间才能直接比较，消息顺序才对 */
let skewS = [], skewMs = LS.get('ch2skew', 0) || 0;
function addSkew(ms) {
  if (!isFinite(ms) || Math.abs(ms) > 7 * 86400e3) return;
  skewS.push(ms); if (skewS.length > 7) skewS.shift();
  const a = skewS.slice().sort((x, y) => x - y); skewMs = a[a.length >> 1]; LS.set('ch2skew', Math.round(skewMs));
}
const stampAfterClr = conv => new Date(Math.max(now() + skewMs, clrOf(conv) + 1)).toISOString();
function loadHidden() { hidden = new Set(LS.get('ch2del:' + (S.uid || ''), []) || []); }
function saveHidden() { LS.set('ch2del:' + (S.uid || ''), Array.from(hidden)); }
const peerReadOf = conv => (S.peerRead && S.peerRead[conv]) || 0;
function loadPeerRead() { S.peerRead = LS.get('ch2rd:' + (S.uid || ''), {}) || {}; }
function isRead(m) { return m.from_acc === ME() && !m._st && m.type !== 'call' && m.type !== 'recalled' && !isGroupKey(m.conv) && peerReadOf(m.conv) >= Date.parse(m.created_at); }
const PREV = { image: '[图片]', voice: '[语音]', call: '[通话]', recalled: '[已撤回]', sticker: '[表情]', video: '[视频]' };
const GL_UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GL_PRE_RE = '(?:https?:\\/\\/[A-Za-z0-9._~:\\/?@!$&*+;=%-]{1,256}|\\.?\\/[A-Za-z0-9._~\\/-]{0,128})?';
const GL_RE_FULL = new RegExp(GL_PRE_RE + '#g=' + GL_UUID_RE + '(?:&k=[0-9a-f]{18})?', 'ig');
const GL_RE_PART = new RegExp(GL_PRE_RE + '#g=(?:' + GL_UUID_RE + '(?:&k=[0-9a-f]{0,18})?|(?:[0-9a-f]{1,8}(?:-[0-9a-f]{0,4}){0,3}(?:-[0-9a-f]{0,12})?)?(?=$|\\s))', 'ig');
function maskGroupLinks(s, rep, partial) {
  if (typeof s !== 'string') return s;
  if (s.indexOf('#g=') >= 0 || s.indexOf('#G=') >= 0) return s.replace(partial ? GL_RE_PART : GL_RE_FULL, rep);
  if (partial && typeof location !== 'undefined' && location.origin) {
    const origin = location.origin + '/';
    const i = s.indexOf(origin);
    if (i >= 0) {
      const rest = s.slice(i + origin.length);
      if (/^(?:index\.html\/?)?(?:#g?)?$/i.test(rest) && (rest.includes('#') || s.length >= 48)) return s.slice(0, i) + rep;
      if (s.length >= 48 && 'index.html/#g='.startsWith(rest.toLowerCase())) return s.slice(0, i) + rep;
    }
  }
  return s;
}
const previewOf = m => { if (isCtrlMsg(m)) return ''; if (m.type === 'text') { const mu = parseMusicMsg(m.body); if (mu) return '[音乐] ' + mu.t; const pl = parsePollMsg(m.body); if (pl) return '[投票] ' + pl.q; const lc = parseLocMsg(m.body); if (lc) return '[位置] ' + lc.name; const wb = parseWebMsg(m.body); if (wb) return '[网页] ' + wb.t; const pn = parsePlanMsg(m.body); if (pn) return '[共同计划] ' + pn.t; return maskGroupLinks(parseQ(m.body).text, '[群链接]', false); } return m.type === 'file' ? '[文件] ' + cpSlice((parseFile(m.body) || {}).n || '', 60) : PREV[m.type] || '[消息]'; };

const LOG = [];
function logErr(tag, e) {
  const s = new Date().toTimeString().slice(0, 8) + ' ' + tag + ': ' + ((e && (e.message || e.code)) || e);
  LOG.push(s); if (LOG.length > 60) LOG.shift();
  try { console.warn(tag, e); } catch (x) {}
}
window.addEventListener('error', e => logErr('error', e.message));
window.addEventListener('unhandledrejection', e => logErr('promise', e.reason));

let toastEl = null, toastT = 0;
function toast(msg) {
  if (toastEl) toastEl.remove();
  const el = document.createElement('div'); el.className = 'toast'; el.textContent = msg; toastEl = el;
  document.body.appendChild(el);
  clearTimeout(toastT); toastT = setTimeout(() => { el.remove(); if (toastEl === el) toastEl = null; }, 2600);
}
function toastUndo(msg, label, fn, ms) {
  if (toastEl) toastEl.remove();
  const el = document.createElement('div'); el.className = 'toast toast-act';
  el.appendChild(document.createTextNode(msg));
  const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
  el.appendChild(b);
  toastEl = el; document.body.appendChild(el);
  clearTimeout(toastT);
  const close = function () { el.remove(); if (toastEl === el) toastEl = null; };
  b.onclick = function () { close(); try { fn(); } catch (e) { logErr('undo', e); } };
  toastT = setTimeout(close, ms || 6000);
}
const stopStream = s => { try { s && s.getTracks().forEach(t => t.stop()); } catch (e) {} };
function gum(constraints, ms) {
  return new Promise((res, rej) => {
    let done = false;
    const t = setTimeout(() => { done = true; rej(new Error('timeout')); }, ms || 30000);
    navigator.mediaDevices.getUserMedia(constraints).then(s => {
      if (done) { stopStream(s); return; }   // 超时后才授权：立刻释放，避免麦克风一直被占用
      done = true; clearTimeout(t); res(s);
    }, e => { if (done) return; done = true; clearTimeout(t); rej(e); });
  });
}
// iOS 上第三方 App 的内置浏览器（如 Koder）：UA 里没有 Safari 标记。这类 App 如果没有声明麦克风权限，一调用麦克风整个 App 会被系统直接杀掉（页面代码拦不住），所以提前拦下。
function iosAppWebview() {
  const ua = navigator.userAgent || '';
  if (!/iPhone|iPad|iPod/.test(ua) && !(/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return false;
  if (navigator.standalone) return false;                      // 添加到主屏幕的网页应用可以正常用麦克风
  return !/Safari\//.test(ua);
}
const IOS_APP_MSG = '当前是 App 内置浏览器，使用麦克风可能导致 App 闪退。请用 Safari 打开此页面（复制网址到 Safari）';
function micError(e) {
  const n = e && e.name, m = e && e.message;
  if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') return '需要麦克风/摄像头权限（请在浏览器设置里允许）';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return '没有找到麦克风/摄像头';
  if (n === 'NotReadableError' || n === 'AbortError') return '麦克风/摄像头被其他应用占用';
  if (m === 'timeout') return '麦克风请求超时';
  return m || '未知错误';
}

/* ================= 音效（Web Audio 合成，不需要音频文件）=================
   发送：轻快上扬一声；收到：两音叮咚（正在看的会话更轻）；好友请求：三音琶音；
   来电：循环铃声；呼叫中：等待音；接通/挂断/取消各有一声。iPhone 静音拨片打开时没有声音。 */
const SFX = (function () {
  let ctx = null, master = null, on = LS.get('ch2sfx', true) !== false, ringT = 0, backT = 0, held = false, holdT = 0;
  function ensure() {
    try {
      if (!ctx) {
        const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
        ctx = new AC(); master = ctx.createGain(); master.gain.value = 0.85; master.connect(ctx.destination);
        const b = ctx.createBuffer(1, 1, 22050), s = ctx.createBufferSource(); s.buffer = b; s.connect(ctx.destination); s.start(0);  // iOS：用一个静音片段解锁
      }
      if (ctx.state === 'suspended' && !held) ctx.resume().catch(() => {});
      return ctx;
    } catch (e) { return null; }
  }
  function note(f, t, d, o) {
    o = o || {};
    const osc = ctx.createOscillator(), g = ctx.createGain(), v = o.vol == null ? 0.22 : o.vol;
    osc.type = o.type || 'sine'; osc.frequency.setValueAtTime(f, t);
    if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t + d);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(v, t + (o.att || 0.012)); g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    osc.connect(g); g.connect(master); osc.start(t); osc.stop(t + d + 0.04);
  }
  function play(fn) {
    if (!on || held) return;
    const c = ensure(); if (!c) return;
    if (c.state === 'running') { try { fn(c.currentTime + 0.01); } catch (e) {} }
    else if (c.resume) c.resume().then(() => { if (c.state === 'running') { try { fn(c.currentTime + 0.01); } catch (e) {} } }).catch(() => {});
  }
  const unlock = () => { if (!held && (!ctx || ctx.state !== 'running')) ensure(); };
  ['touchstart', 'touchend', 'mousedown', 'keydown', 'click'].forEach(ev => window.addEventListener(ev, unlock, { passive: true }));
  const ringOnce = () => play(t => { [659, 784, 988, 784].forEach((f, i) => note(f, t + i * 0.17, 0.2, { type: 'triangle', vol: 0.2 })); [659, 784, 988, 1319].forEach((f, i) => note(f, t + 0.9 + i * 0.17, 0.22, { type: 'triangle', vol: 0.2 })); });
  const backOnce = () => play(t => note(450, t, 1.0, { vol: 0.1, att: 0.06 }));
  return {
    isOn: () => on,
    setOn(v) { on = !!v; LS.set('ch2sfx', on); if (on) this.recv(false); else this.stopAll(); },
    send() { play(t => { note(520, t, 0.1, { to: 880, vol: 0.16 }); note(1046, t + 0.06, 0.12, { vol: 0.09 }); }); },
    recv(open) { play(t => { if (open) note(988, t, 0.14, { vol: 0.11 }); else { note(784, t, 0.16, { type: 'triangle', vol: 0.2 }); note(1175, t + 0.11, 0.3, { vol: 0.18 }); } }); },
    notify() { play(t => { [659, 831, 988].forEach((f, i) => note(f, t + i * 0.1, 0.22, { type: 'triangle', vol: 0.17 })); }); },
    cancel() { play(t => note(300, t, 0.14, { to: 170, vol: 0.14 })); },
    connect() { play(t => { note(660, t, 0.14, { vol: 0.16 }); note(990, t + 0.11, 0.24, { vol: 0.15 }); }); },
    join() { play(t => { note(784, t, 0.1, { vol: 0.13 }); note(1175, t + 0.08, 0.16, { vol: 0.11 }); }); },
    leave() { play(t => note(740, t, 0.16, { vol: 0.1 })); },
    like() { play(t => note(1320, t, 0.07, { vol: 0.07 })); },
    approve() { play(t => { [880, 1108, 1318].forEach((f, i) => note(f, t + i * 0.08, 0.18, { type: 'triangle', vol: 0.13 })); }); },
    at() { play(t => { note(1319, t, 0.12, { vol: 0.16 }); note(1760, t + 0.1, 0.18, { vol: 0.13 }); }); },
    refresh() { play(t => { note(320, t, 0.12, { vol: 0.07 }); note(480, t + 0.07, 0.15, { vol: 0.08 }); }); },
    error() { play(t => { note(320, t, 0.14, { to: 260, vol: 0.14 }); note(240, t + 0.12, 0.18, { to: 200, vol: 0.1 }); }); },
    tap() { play(t => note(1200, t, 0.045, { vol: 0.06 })); },
    hangup() { play(t => { note(540, t, 0.16, { to: 300, vol: 0.17 }); note(400, t + 0.15, 0.24, { to: 220, vol: 0.14 }); }); },
    ringStart() { this.ringStop(); if (!on) return; ringOnce(); ringT = setInterval(ringOnce, 2800); },
    ringStop() { clearInterval(ringT); ringT = 0; },
    backStart() { this.backStop(); if (!on) return; backOnce(); backT = setInterval(backOnce, 4000); },
    backStop() { clearInterval(backT); backT = 0; },
    stopAll() { this.ringStop(); this.backStop(); },
    /* 通话接通后把提示音的音频引擎暂停，整个声音通道只留给通话（iPhone 上两者同时开着可能让通话没声音）；挂断时恢复 */
    hold(v) {
      clearTimeout(holdT); held = !!v;
      if (held) holdT = setTimeout(() => { if (held && ctx && ctx.state === 'running') ctx.suspend().catch(() => {}); }, 900);
      else if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    },
    isHeld: () => held
  };
})();

/* 给“添加到主屏幕”用：正式网站上有单独的 manifest.webmanifest 文件（build.py 生成）；只有没有这个文件链接时，才在页面里临时生成一个 */
const ICON_DATA = (document.querySelector('link[rel=apple-touch-icon]') || {}).href || '';
function setupManifest() {
  try {
    const cur = document.querySelector('link[rel=manifest]'); if (cur && /manifest\.webmanifest$/.test(cur.getAttribute('href') || '')) return;
    const base = location.href.split('#')[0].split('?')[0], dir = base.replace(/[^/]*$/, '');
    const abs = f => new URL(f, base).href;
    const icons = [{ src: ICON_DATA, sizes: '180x180', type: 'image/png', purpose: 'any' }, { src: abs('icon-192.png'), sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: abs('icon-512.png'), sizes: '512x512', type: 'image/png', purpose: 'any' }, { src: abs('icon-maskable-512.png'), sizes: '512x512', type: 'image/png', purpose: 'maskable' }];
    const m = { name: 'Chatter', short_name: 'Chatter', description: '絮语 · 即时聊天、语音与视频通话', lang: 'zh-CN', start_url: base, scope: dir, display: 'standalone', orientation: 'portrait', background_color: '#13121a', theme_color: '#5248c2', icons };
    const url = URL.createObjectURL(new Blob([JSON.stringify(m)], { type: 'application/manifest+json' }));
    let l = document.querySelector('link[rel=manifest]'); if (!l) { l = document.createElement('link'); l.rel = 'manifest'; document.head.appendChild(l); }
    l.href = url;
  } catch (e) { logErr('manifest', e); }
}

/* ================= 状态 ================= */
const S = {
  uid: null, started: false, me: null, token: null,
  friends: [], blocks: new Set(), profiles: {}, convs: [], requests: [],
  msgs: [], out: new Map(), conv: null, peer: null, hasMore: true, loadingOlder: false, stick: true, hist: false,
  online: new Set(), seen: new Set(),
  call: null, incoming: null, pendingIce: {}, callHideT: 0, incTimer: 0,
  rt: { db: false, user: false }, rtGen: 0, presGen: 0, chDb: null, chUser: null, presCh: null,
  tm: 0, tc: 0, syncing: false, noMR: false, noPR: false, noSigDb: false, noPres: false, noInbox: false, fbOnline: new Set(), peerRead: {}, typingUntil: 0, reply: null, gInvites: []
};
let sb = null;
const ME = () => S.me && S.me.account_id;
const SELF_KEY = () => (ME() || '') + '::' + (ME() || '');
const nickOf = a => (S.profiles[a] && S.profiles[a].nickname) || a;
const remarkOf = a => (S.remarks && S.remarks[a] && S.remarks[a].r) || '';
const peerName = a => {
  if (typeof a === 'string' && a === SELF_KEY()) return nickOf(ME()) || '我';
  if (typeof a === 'string' && a.indexOf('g:') === 0) {
    const gid = a.slice(2);
    try { const g = (typeof GRP !== 'undefined' && GRP.list ? GRP.list : []).find(function (x) { return x.id === gid; }); if (g) return g.name; } catch (e) {}
    return '群聊';
  }
  return remarkOf(a) || nickOf(a);   // 有备注就显示备注
};
const avatarOf = a => (S.profiles[a] && S.profiles[a].avatar_url) || '';
const isOnline = a => S.online.has(a) || (S.fbOnline && S.fbOnline.has(a));
const convOf = k => S.convs.find(c => c.convKey === k);

/* ================= 本地缓存（秒开的关键）================= */
const ck = u => 'ch2:' + u, mk = (u, c) => 'ch2m:' + u + ':' + c;
/* ---- 消息缓存改存 IndexedDB：localStorage 只有 5MB，聊天记录多了会满 ---- */
const IDB = { p: null, badUntil: 0, failCount: 0, get bad() { return this.badUntil > Date.now(); }, set bad(v) { if (v) { this.failCount++; this.badUntil = Date.now() + (this.failCount >= 3 ? 30000 : 3000); this.p = null; } else { this.failCount = 0; this.badUntil = 0; } } };
function idbOpen() {
  if (IDB.p) return IDB.p;
  const p = new Promise(function (res, rej) {
    if (!window.indexedDB) { IDB.bad = true; rej(new Error('no indexeddb')); return; }
    let r = null;
    try { r = indexedDB.open('chatter', 1); } catch (e) { IDB.bad = true; rej(e); return; }
    r.onupgradeneeded = function () { const db = r.result; if (!db.objectStoreNames.contains('msgs')) db.createObjectStore('msgs'); };
    r.onsuccess = function () {
      const db = r.result;
      db.onclose = function () { if (IDB.p === p) IDB.p = null; };
      db.onversionchange = function () { try { db.close(); } catch (e) {} if (IDB.p === p) IDB.p = null; };
      IDB.bad = false;
      res(db);
    };
    r.onerror = function () { IDB.bad = true; rej(r.error || new Error('idb')); };
    r.onblocked = function () { IDB.bad = true; rej(new Error('idb blocked')); };
  });
  IDB.p = p;
  p.catch(function () { if (IDB.p === p) IDB.p = null; });
  return p;
}
async function idbGet(k) {
  try { const db = await idbOpen(); const r = await new Promise(function (res, rej) { const q = db.transaction('msgs', 'readonly').objectStore('msgs').get(k); q.onsuccess = function () { res(q.result); }; q.onerror = function () { rej(q.error); }; }); IDB.bad = false; return r; }
  catch (e) { IDB.bad = true; return null; }
}
async function idbSet(k, v) {
  try {
    const db = await idbOpen();
    await new Promise(function (res, rej) { const tx = db.transaction('msgs', 'readwrite'); tx.objectStore('msgs').put(v, k); tx.oncomplete = function () { res(); }; tx.onabort = tx.onerror = function () { rej(tx.error); }; });
    IDB.bad = false;
  } catch (e) { IDB.bad = true; throw e; }
}
async function idbDel(k) {
  try {
    const db = await idbOpen();
    await new Promise(function (res, rej) { const tx = db.transaction('msgs', 'readwrite'); tx.objectStore('msgs').delete(k); tx.oncomplete = function () { res(); }; tx.onabort = tx.onerror = function () { rej(tx.error); }; });
    IDB.bad = false;
  } catch (e) { IDB.bad = true; }
}
async function idbClear(uid, includeOutbox) {
  if (!window.indexedDB) return true;
  try {
    const db = await idbOpen();
    await new Promise(function (resolve, reject) {
      const tx = db.transaction('msgs', 'readwrite'), store = tx.objectStore('msgs');
      if (uid) {
        store.delete(IDBKeyRange.bound(uid + ':', uid + ';', false, true));
        if (includeOutbox) store.delete(IDBKeyRange.bound('out:' + uid + ':', 'out:' + uid + ';', false, true));
      }
      else store.clear();
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    IDB.bad = false;
    return true;
  } catch (e) { IDB.bad = true; return false; }
}
const MSG = { mem: new Map(), recalls: new Map(), uid: null, revision: 0 };
function msgMemSet(k, list) {
  if (!k) return;
  MSG.mem.delete(k);
  MSG.mem.set(k, list);
  while (MSG.mem.size > 80) {
    const oldest = MSG.mem.keys().next().value;
    if (oldest === undefined) break;
    MSG.mem.delete(oldest);
  }
}
let accountGeneration = 0, chatGeneration = 0;
const msgKey = c => (S.uid || '') + ':' + c;
let recallUid = null, recallRevision;
function msgCacheClear() { MSG.mem.clear(); MSG.recalls.clear(); MSG.uid = null; recallUid = null; MSG.revision++; }
const recallPrefix = conv => 'ch2mrecall:' + S.uid + ':' + encodeURIComponent(conv) + ':';
function recallMap(conv, refresh = false) {
  const ownerChanged = recallUid !== S.uid;
  const version = (ownerChanged || refresh) ? LS.get('ch2mrecallRev:' + S.uid) : recallRevision;
  if (ownerChanged || version !== recallRevision) {
    if (ownerChanged) MSG.recalls.clear();
    const prefix = 'ch2mrecall:' + S.uid + ':';
    try {
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith(prefix)) continue;
        const part = k.slice(prefix.length), split = part.indexOf(':');
        if (split < 1) continue;
        const key = decodeURIComponent(part.slice(0, split));
        if (!MSG.recalls.has(key)) MSG.recalls.set(key, Object.create(null));
        MSG.recalls.get(key)[part.slice(split + 1)] = LS.get(k);
      }
    } catch (e) {}
    recallUid = S.uid; recallRevision = version;
  }
  if (!MSG.recalls.has(conv)) MSG.recalls.set(conv, Object.create(null));
  return MSG.recalls.get(conv);
}
function redactRecalled(m) {
  if (m.type !== 'recalled' && !recallMap(m.conv)[m.id]) return m;
  return { id: m.id, conv: m.conv, from_acc: m.from_acc, to_acc: m.to_acc, created_at: m.created_at,
    type: 'recalled', body: '', cover: null, mentions: null, edited_at: null, dur: null };
}
// 只在数据库返回已撤回的行后登记。先同步拦住旧快照，再在同一事务内替换磁盘上的那条消息。
function confirmedMessage(row) {
  const m = rowToMsg(row);
  if (m.type !== 'recalled' || !S.uid || !m.conv) return redactRecalled(m);
  const recalls = recallMap(m.conv);
  if (!recalls[m.id]) {
    recalls[m.id] = m.created_at;
    LS.set(recallPrefix(m.conv) + m.id, m.created_at);
    LS.set('ch2mrecallRev:' + S.uid, uuid());
    refreshRecallCopies(m.conv);
  }
  return redactRecalled(m);
}
function refreshRecallCopies(conv) {
  const uid = S.uid, key = msgKey(conv), revision = MSG.revision, marks = recallMap(conv, true);
  const matches = m => !!marks[m.id];
  const replace = list => list.map(m => matches(m) ? redactRecalled(m) : m);
  const mem = MSG.mem.get(key), legacyKey = mk(uid, conv), old = LS.get(legacyKey);
  if (mem && mem.some(matches)) MSG.mem.set(key, replace(mem));
  if (Array.isArray(old) && old.some(matches)) LS.set(legacyKey, replace(old));
  if (S.conv === conv && S.msgs.some(matches)) { S.msgs = replace(S.msgs); chatRender(S.stick); }
  try { const fk = 'ch2mfav:' + (uid || 'guest'), fv = LS.get(fk, []); if (Array.isArray(fv) && fv.some(x => x && marks[x.id])) LS.set(fk, fv.filter(x => x && !marks[x.id])); } catch (e) {}
  repairHiddenPreview(conv, mem || old);
  if (window.indexedDB) idbOpen().then(db => {
    if (uid !== S.uid || revision !== MSG.revision) return;
    const tx = db.transaction('msgs', 'readwrite'), store = tx.objectStore('msgs'), read = store.get(key);
    read.onsuccess = () => {
      if (uid !== S.uid || revision !== MSG.revision) return;
      const list = read.result;
      if (Array.isArray(list)) {
        if (list.some(matches)) store.put(replace(list), key);
        repairHiddenPreview(conv, list);
      }
    };
    tx.onabort = () => logErr('撤回缓存', tx.error);
  }).catch(e => logErr('撤回缓存', e));
  sched('list'); saveCache();
}
window.addEventListener('storage', e => {
  if (!S.uid || !e.key) return;
  if (e.key === 'ch2dr:' + S.uid) { draftUid = null; draftsLoad(); if (!draftT) draftDirtyConvs.clear(); sched('list'); return; }
  if (!e.newValue) return;
  const prefix = 'ch2mrecall:' + S.uid + ':';
  if (e.key === 'ch2pvh:' + S.uid) { pvhUid = null; sched('list'); }
  if (e.key.startsWith(prefix)) {
    const [encoded, id] = e.key.slice(prefix.length).split(':');
    if (encoded && id) {
      const conv = decodeURIComponent(encoded);
      recallMap(conv)[id] = LS.get(e.key);
      refreshRecallCopies(conv);
    }
  }
});
// 在排入写事务之后再取一次本账号的撤回标记，其他标签页正在写回的旧快照也能正确排序。
async function writeMessageCache(conv, list, uid, revision) {
  const db = await idbOpen();
  if (uid !== S.uid || revision !== MSG.revision) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('msgs', 'readwrite');
    recallMap(conv, true);
    tx.objectStore('msgs').put(list.map(redactRecalled), msgKey(conv));
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
async function clearLocalMessageCache(uid) {
  const generation = accountGeneration;
  clearTimeout(saveMT);
  msgCacheClear();
  let legacyCleared = false;
  try {
    const prefix = 'ch2m:' + uid + ':';
    Object.keys(localStorage).filter(k => k.startsWith(prefix) || k.startsWith('ch2mrecall:' + uid + ':')).forEach(k => localStorage.removeItem(k));
    localStorage.removeItem('ch2midx:' + uid);
    localStorage.removeItem('ch2mgi:' + uid);
    localStorage.removeItem('ch2mrecallRev:' + uid);
    legacyCleared = true;
  } catch (e) { logErr('cache-clear', e); }
  const cleared = await idbClear(uid);
  if (generation !== accountGeneration) return;
  toast(legacyCleared && cleared ? '本机消息缓存已清理' : '有本机缓存未能清理，请稍后重试');
}
async function msgCacheGet(conv) {
  if (!S.uid || !conv) return [];
  if (MSG.uid !== S.uid) { MSG.mem.clear(); MSG.uid = S.uid; }
  const uid = S.uid, generation = accountGeneration, revision = MSG.revision, k = msgKey(conv);
  recallMap(conv, true);
  if (MSG.mem.has(k)) return MSG.mem.get(k).map(redactRecalled);
  let list = IDB.bad ? null : await idbGet(k);
  if (generation !== accountGeneration || revision !== MSG.revision) return [];
  recallMap(conv, true);
  if (MSG.mem.has(k)) return MSG.mem.get(k).map(redactRecalled);
  if (!Array.isArray(list)) {
    list = LS.get(mk(uid, conv), []) || [];          // 旧版 localStorage 缓存：读一次就搬过去
    if (list.length && !IDB.bad) writeMessageCache(conv, list, uid, revision).then(() => {
      if (uid === S.uid && revision === MSG.revision) LS.del(mk(uid, conv));
    }).catch(() => {});
  }
  list = list.map(redactRecalled);
  msgMemSet(k, list);
  repairHiddenPreview(conv, list);
  return list;
}
function msgCacheSave(conv, list) {
  if (!S.uid || !conv) return;
  const uid = S.uid, revision = MSG.revision, k = msgKey(conv);
  recallMap(conv, true);
  list = list.map(redactRecalled);
  msgMemSet(k, list);
  if (IDB.bad) { LS.set(mk(uid, conv), list); return; }
  writeMessageCache(conv, list, uid, revision).catch(function () {
    IDB.bad = true;
    if (uid === S.uid && revision === MSG.revision) {
      recallMap(conv, true);
      const current = MSG.mem.get(k); if (current) LS.set(mk(uid, conv), current.map(redactRecalled));
    }
  });
  try {                                              // 最多留 80 个会话的缓存，太久的删掉
    let idx = LS.get('ch2mgi:' + S.uid, []) || [];
    idx = idx.filter(function (x) { return x !== conv; }); idx.push(conv);
    const drop = idx.length > 80 ? idx.splice(0, idx.length - 80) : [];
    LS.set('ch2mgi:' + S.uid, idx);
    drop.forEach(function (c) { const kk = msgKey(c); MSG.mem.delete(kk); if (!IDB.bad) idbDel(kk); });
  } catch (e) {}
}
async function msgMigrate() {
  if (!S.uid || IDB.bad) return;
  try {
    const uid = S.uid, revision = MSG.revision, pre = 'ch2m:' + uid + ':';
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.indexOf(pre) === 0) keys.push(k); }
    for (const k of keys) {
      if (uid !== S.uid || revision !== MSG.revision) return;
      const conv = k.slice(pre.length), old = LS.get(k, []);
      if (Array.isArray(old) && old.length) await writeMessageCache(conv, old, uid, revision);
      if (uid !== S.uid || revision !== MSG.revision) return;
      LS.del(k);
    }
    LS.del('ch2midx:' + uid);
  } catch (e) { IDB.bad = true; }
}
let saveT = 0, saveMT = 0;
function saveCache() {
  clearTimeout(saveT);
  saveT = setTimeout(() => { if (S.uid && S.me) LS.set(ck(S.uid), { uid: S.uid, me: S.me, friends: S.friends, profiles: S.profiles, convs: S.convs.map(c => Object.assign({}, c, { last_body: recalledListPreview(c) ?? c.last_body })), requests: S.requests }); }, 500);
}
function hydrate(c) {
  S.me = c.me; S.friends = c.friends || []; S.profiles = c.profiles || {}; S.convs = c.convs || []; S.requests = c.requests || [];
  try { const _me = ME(); if (window.__chatterNativeApi && _me) window.__chatterNativeApi.sendWebReady(String(_me)); } catch (e) {}
  if (S.me) S.profiles[S.me.account_id] = S.me;
  convsHydrated = true;
  try { loadHidden(); } catch (e) {}
  try { loadOutQueue(); } catch (e) {}
  try { GRP.list = LS.get('ch2grp:' + (S.uid || ''), []) || GRP.list || []; } catch (e) {}   // 群名先用缓存，列表不会先显示“群聊”
  try { window.__chatterPaintPriv && window.__chatterPaintPriv(); } catch (e) {}
  try { paintMeBgPreview((S.me && S.me.bg_url) || ''); } catch (e) {}
}
function cacheList(msgs) {   // 写进本机缓存的消息：只要服务器上已有的，最多 80 条；带上编辑时间/封面/@，重开后“已编辑”等标记不丢
  return (msgs || []).filter(m => !m._st && !m._blob).slice(-80).map(m => ({ id: m.id, conv: m.conv, from_acc: m.from_acc, to_acc: m.to_acc, type: m.type, body: m.body, dur: m.dur, created_at: m.created_at, edited_at: m.edited_at || null, cover: m.cover || null, mentions: m.mentions || null }));
}
function saveMsgsNow() {
  clearTimeout(saveMT);
  if (!S.uid || !S.conv) return;
  msgCacheSave(S.conv, cacheList(S.msgs));
}
let saveConv = null;
function saveMsgsSoon() { clearTimeout(saveMT); saveConv = S.conv; saveMT = setTimeout(function () { if (saveConv && saveConv === S.conv) saveMsgsNow(); }, 700); }
function peekUid() {
  try {
    const raw = localStorage.getItem('sb-' + AUTH_KEY_REF + '-auth-token'); if (!raw) return null;
    const j = JSON.parse(raw); return (j && j.user && j.user.id) || (j && j.currentSession && j.currentSession.user && j.currentSession.user.id) || null;
  } catch (e) { return null; }
}

/* ================= 渲染调度（合并同一帧内的多次刷新）================= */
const dirty = {}; let rafId = 0;
function sched(k) { dirty[k] = true; if (k === 'list' && document.hidden) { try { updateTitle(); } catch (e) {} } if (!rafId) rafId = requestAnimationFrame(flush); }
function flush() {
  rafId = 0;
  if (dirty.list) { dirty.list = false; renderList(); updateTitle(); }
  if (dirty.contacts) { dirty.contacts = false; renderContacts(); }
  if (dirty.reqs) { dirty.reqs = false; renderRequests(); }
  if (dirty.title) { dirty.title = false; renderChatTitle(); }
}
let baseTitle = 'Chatter', flashI = 0, convsReady = false, convsHydrated = false;
function flashTitle() {
  if (flashI) return; let k = 0;
  flashI = setInterval(() => { if (!document.hidden) { stopFlash(); return; } document.title = (k++ % 2 ? baseTitle : '[新消息]'); }, 900);
}
function stopFlash() { if (flashI) { clearInterval(flashI); flashI = 0; } document.title = baseTitle; }
function updateTitle() {
  let n = 0; S.convs.forEach(c => { if (!readingChat(c.convKey) && !convGone(c) && !isMuted(c.convKey)) n += c.unread || 0; });
  baseTitle = (n ? '(' + (n > 99 ? '99+' : n) + ') ' : '') + 'Chatter';
  const cb = $('conv-badge'); if (cb) { cb.style.display = n ? '' : 'none'; cb.textContent = n > 99 ? '99+' : String(n || ''); }
  if (!flashI) document.title = baseTitle;
  if (!convsReady) return;   // 会话还没从服务器读回来：此时 n 一定是 0，动系统角标会把推送设好的数字清掉（冷启动角标消失的原因）
  try { if (navigator.setAppBadge) { if (n) navigator.setAppBadge(n).catch(() => {}); else if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {}); } } catch (e) {}
}
let splashGone = false;
function kickIosTopRepaint() {
  try {
    if (!isIOS()) return;
    const standalone = navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    if (!standalone) return;
    const run = () => {
      const av = document.getElementById('app-view');
      if (av) { av.style.transform = 'translateZ(0)'; requestAnimationFrame(() => { av.style.transform = ''; }); }
      const tc = document.querySelectorAll('meta[name="theme-color"]');
      tc.forEach(m => { const c = m.getAttribute('content'); if (c) { m.setAttribute('content', c); } });
    };
    requestAnimationFrame(run);
    setTimeout(run, 140);
  } catch (e) {}
}
function hideSplash() {
  const s = document.getElementById('splash');
  if (s) {
    s.classList.add('done');
    s.style.pointerEvents = 'none';
    setTimeout(function () { try { s.remove(); } catch (e) {} }, 350);
  }
  if (splashGone) return; splashGone = true;
  kickIosTopRepaint();
}
let bootConnState = 'idle';
function setBootConnState(st) {
  bootConnState = st || 'online';
  const map = {
    online: '',
    connecting: '',
    offline: '当前离线，显示的是本地缓存',
    cache_unavailable: '本地缓存不可用，正在从服务器加载…',
    auth_expired: '登录状态已失效，请重新登录'
  };
  try { showBanner(map[bootConnState] || ''); } catch (e) {}
}
function showApp() { $('auth-view').classList.remove('active'); $('app-view').classList.add('active'); loadP2Flags(); hideSplash(); setTimeout(function () { restoreMusicLater(); }, 5000); }
function showAuth(msg) {
  $('app-view').classList.remove('active'); $('auth-view').classList.add('active');
  document.body.classList.remove('chat-open');
  if (msg) $('auth-msg').textContent = msg;
}
function showBanner(t) { const b = $('banner'); b.textContent = t; b.style.display = t ? 'block' : 'none'; }
function hueOf(s) { let h = 7; s = String(s || ''); for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }
function setHTML(el, h) {   // 内容跟上次一样就不动（重写 innerHTML 会让头像图片重新解码，看起来就是闪一下）
  if (!el) return;
  if (el._h === h && el.firstChild === el._hc) return;
  el.innerHTML = h; el._h = h; el._hc = el.firstChild;
}
function avatarHTML(name, url, online, key) {
  const hue = hueOf(key || name), letter = esc(((name || '?') + '').trim().slice(0, 1).toUpperCase());
  const inner = url ? '<img src="' + esc(disp(url)) + '" alt="" loading="lazy" decoding="async">' : letter;
  const st = url ? '' : ' style="background:linear-gradient(140deg,hsl(' + hue + ',72%,64%),hsl(' + ((hue + 42) % 360) + ',74%,52%))"';
  return '<div class="avatar-wrapper" data-acc="' + esc(key || '') + '"><div class="avatar"' + st + '>' + inner + '</div>' + (online ? '<span class="online-dot"></span>' : '') + '</div>';
}
const EMPTY_SVG = '<svg viewBox="0 0 84 84" fill="none" stroke-linecap="round" stroke-linejoin="round"><rect x="10" y="14" width="46" height="32" rx="14" fill="#5248c2" fill-opacity=".14" stroke="#5248c2" stroke-width="2.5"/><path d="M22 46l-3 12 14-12" fill="#5248c2" fill-opacity=".14" stroke="#5248c2" stroke-width="2.5"/><rect x="38" y="34" width="36" height="26" rx="12" fill="#a85a2b" fill-opacity=".16" stroke="#a85a2b" stroke-width="2.5"/><circle cx="48" cy="47" r="2" fill="#a85a2b"/><circle cx="56" cy="47" r="2.6" fill="#a85a2b"/><circle cx="65" cy="47" r="3.2" fill="#a85a2b"/></svg>';
const emptyHTML = t => '<div class="empty">' + EMPTY_SVG + t + '</div>';
function renderMe() {
  try { ensureChatBg(); } catch (e) {}
  try { paintMomentsHead(); } catch (e) {}
  $('me-name').textContent = S.me ? S.me.nickname : '加载中…';
  $('me-acc').textContent = S.me ? '@' + S.me.account_id : '';
  $('me-acc2').textContent = S.me ? S.me.account_id : '';
  if ($('me-name2')) $('me-name2').textContent = S.me ? S.me.nickname : '';
  if ($('me-avatar')) setHTML($('me-avatar'), S.me ? avatarHTML(S.me.nickname, S.me.avatar_url, false, S.me.account_id) : '');
  const sg = S.me && typeof S.me.signature === 'string' ? S.me.signature.trim() : '';
  const sgEl = $('me-sign'); if (sgEl) { sgEl.textContent = sg; sgEl.style.display = sg ? '' : 'none'; }
  try { applyMomentCover(); } catch (e) {}
  paintPush();
}
function renderAll() { try { grpLoad(); grpInvitesLoad(); } catch (e) {} renderMe(); renderList(); renderContacts(); renderRequests(); updateTitle(); }
/* 会话预览：数据库的预览是空的（但其实有过消息）时，用本机缓存的最后一条消息算，绝不显示“开始聊天吧” */
function hiddenLastPreview(c) {   // 服务器记的最后一句，我在这边删掉了：预览改成我这边还看得到的最后一句（都删光就空着）
  if (!hidden.size || !c) return null;
  const list = c.convKey === S.conv ? S.msgs : ((MSG.mem.get(msgKey(c.convKey))) || (LS.get(mk(S.uid, c.convKey), []) || []));
  if (!list || !list.length) return null;
  const last = list[list.length - 1], lt = Date.parse(c.last_ts || 0) || 0;
  if (!last || !hidden.has(last.id) || (Date.parse(last.created_at) || 0) + 3000 < lt) return null;   // 最新一条没删、或者本机记录比服务器旧：照旧显示
  for (let i = list.length - 2; i >= 0; i--) { const m = list[i]; if (m && !isHidden(m)) { const p = previewOf(redactRecalled(m)); if (p) return p; } }
  return '';
}
let pvh = null, pvhUid = null;   // 删了最后一句的会话：预览该显示什么（存在手机里，App 重开、聊天记录还没读进来时也不会冒出被删的话）
function pvhMap() { if (pvhUid !== S.uid) { pvh = LS.get('ch2pvh:' + (S.uid || ''), {}) || {}; pvhUid = S.uid; } return pvh; }
function previousPreview(list, end) {
  for (let i = end - 1; i >= 0; i--) {
    const m = list[i];
    if (!isHidden(m)) {
      const p = previewOf(redactRecalled(m));
      if (p) return { id: m.id, p };
    }
  }
  return { id: null, p: '' };
}
function notePreview(conv) {
  if (!conv || conv !== S.conv) return;
  const map = pvhMap(), last = S.msgs[S.msgs.length - 1];
  if (last && hidden.has(last.id)) map[conv] = Object.assign({ t: ts(last) }, previousPreview(S.msgs, S.msgs.length - 1));
  else delete map[conv];
  LS.set('ch2pvh:' + S.uid, map);
}
function repairHiddenPreview(conv, list) {
  const map = pvhMap(), ov = map[conv], marks = recallMap(conv);
  if (!ov) return;
  if (ov.id) {
    if (!marks[ov.id] || ov.p === PREV.recalled) return;
    ov.p = PREV.recalled;
  } else {
    // 旧版只存预览文字。用当时被删除的最后一条定位来源，查清前隐藏可能已经撤回的文字。
    if (!Object.values(marks).some(t => Date.parse(t) <= ov.t)) return;
    let end = (list || []).length - 1;
    while (end >= 0 && (ts(list[end]) !== ov.t || !hidden.has(list[end].id))) end--;
    if (end >= 0) Object.assign(ov, previousPreview(list, end));
    else if (ov.p) ov.p = '';
    else return;
  }
  LS.set('ch2pvh:' + S.uid, map);
}
function recalledListPreview(c) {
  if (!c.last_ts || !Object.values(recallMap(c.convKey)).includes(c.last_ts)) return null;
  const key = msgKey(c.convKey);
  const list = (S.conv === c.convKey && S.msgs.length ? S.msgs : MSG.mem.get(key)) || LS.get(mk(S.uid, c.convKey));
  const last = list && list[list.length - 1];
  if (last && last.created_at === c.last_ts) return previewOf(redactRecalled(last));
  if (!MSG.mem.has(key)) msgCacheGet(c.convKey).then(() => sched('list'));
  return '[消息]';   // 会话摘要没有消息编号，同一时间可能还有另一条，读到本机消息后再判定。
}
function convPreview(c) {
  const hp = hiddenLastPreview(c); if (hp !== null) return hp;
  const ov = pvhMap()[c.convKey];
  if (ov && (Date.parse(c.last_ts || 0) || 0) <= ov.t + 3000) {
    repairHiddenPreview(c.convKey, MSG.mem.get(msgKey(c.convKey)));
    return typeof ov.p === 'string' ? maskGroupLinks(ov.p, '[群链接]', true) : ov.p;
  }
  const recalledPreview = recalledListPreview(c);
  if (recalledPreview !== null) return recalledPreview;
  const _mu = parseMusicMsg(c.last_body); if (_mu) return '[音乐] ' + _mu.t;
  const _pl = parsePollMsg(c.last_body); if (_pl) return '[投票] ' + _pl.q;
  const _lc = parseLocMsg(c.last_body); if (_lc) return '[位置] ' + _lc.name;
  const _wb = parseWebMsg(c.last_body); if (_wb) return '[网页] ' + _wb.t;
  const _pn = parsePlanMsg(c.last_body); if (_pn) return '[共同计划] ' + _pn.t;
  let t = (typeof c.last_body === 'string' && c.last_body.charAt(0) === SEP && (c.last_body.charAt(1) === 'R' || c.last_body.charAt(1) === 'T' || c.last_body.charAt(1) === 'V')) ? '' : maskGroupLinks(parseQ(c.last_body).text, '[群链接]', true);
  if (/^t:[a-z0-9]{1,8}$/.test(t)) { const st = TMAP[t.slice(2)]; return st ? ('[表情] ' + st[1]) : '[表情]'; }
  if (/^e:[^\s]{1,16}$/u.test(t)) return '[表情]';
  if (t) return t;
  if (!c.last_ts) {
    if (isGroupKey(c.convKey)) { fixPreview(c.convKey); return '群聊'; }
    return '开始聊天吧';
  }
  let list = c.convKey === S.conv ? S.msgs : ((MSG.mem.get(msgKey(c.convKey))) || (LS.get(mk(S.uid, c.convKey), []) || []));
  for (let i = list.length - 1; i >= 0; i--) { const m = list[i]; if (m && !isHidden(m)) { const p = previewOf(m); if (p) return p; } }
  fixPreview(c.convKey);
  return '[消息]';
}
const pvAsked = new Set();
function fixPreview(key) {   // 本机也没有记录：去取这个会话最后一条消息（每个会话每次打开 App 最多取一次）
  if (!sb || !S.me || pvAsked.has(key)) return; pvAsked.add(key);
  const gen = accountGeneration, uid = S.uid;
  sb.from('messages').select('type,body,created_at').eq('conv_key', key).order('created_at', { ascending: false }).limit(10).then(r => {
    if (gen !== accountGeneration || S.uid !== uid) return;
    const m = r && !r.error && Array.isArray(r.data) && r.data.find(x => !isCtrlMsg(x)), c = convOf(key);
    if (m && c && (isCtrlMsg({ type: 'text', body: c.last_body }) || !parseQ(c.last_body).text)) { c.last_body = previewOf(m); if (!c.last_ts && m.created_at) c.last_ts = m.created_at; sched('list'); }
  }, () => {});
}
function renderList() {
  const el = $('conv-list');
  const vis = S.convs.filter(c => !convGone(c)), shown = vis.filter(c => isPinned(c.convKey)).concat(vis.filter(c => !isPinned(c.convKey)));
  const gh = '';
  const obCardHTML = () => '<div class="quiet-empty" id="onboard-chat-card">' +
    '<div class="qe-t">暂无会话</div>' +
    '<div class="qe-s">去联系人搜索朋友账号，或打开「我的备忘」记录内容。</div>' +
    '<div class="qe-list">' +
      '<button class="qe-row" id="ob-go-add" type="button"><span class="qe-m"><b>去添加好友</b><small>按 Chatter 号或昵称搜索添加</small></span><span class="qe-arr">›</span></button>' +
      '<button class="qe-row" id="ob-open-memo" type="button"><span class="qe-m"><b>我的备忘</b><small>复用个人备忘会话，暂存文字、图片或链接</small></span><span class="qe-arr">›</span></button>' +
    '</div>' +
    '<div class="qe-foot">也可以 <button class="qe-link" id="ob-copy-me" type="button">复制我的账号</button> 发给朋友。</div>' +
    '</div>';
  const bindObCard = () => {
    const go = $('ob-go-add');
    if (go) go.onclick = () => { goTab('contacts'); setTimeout(() => { const inp = $('search-input'); if (inp) inp.focus(); }, 120); };
    const memo = $('ob-open-memo');
    if (memo) memo.onclick = () => { openSelfMemo(); };
    const cp = $('ob-copy-me');
    if (cp) cp.onclick = () => { if (ME()) copyText(ME(), () => toast('已复制账号：' + ME())); };
  };
  const offlineNow = (typeof navigator !== 'undefined' && navigator.onLine === false) || bootConnState === 'offline';
  const outPending = !!(S.out && Array.from(S.out.values ? S.out.values() : S.out).some(m => m && !isCtrlMsg(m) && (m._st === 'sending' || m._st === 'failed')));
  const offlineDesc = S._outSaveErr
    ? '本地缓存仍可查看；部分待发消息未能写入本机存储，请勿关闭页面并稍后重试。'
    : (outPending ? '本地缓存仍可查看；待发消息已暂存，恢复连接后将尝试重新发送。' : '本地已缓存的记录仍可查看，恢复连接后可继续同步。');
  const statusBannerHTML = (hasCache) => {
    if (S._authExpired) return '<div class="state-strip err" id="list-state-bar"><b>登录状态已失效</b><span>请重新登录以继续同步消息，未发送的本地草稿不会被清空。</span><button type="button" class="btn-primary" id="st-relogin">重新登录</button></div>';
    if (S._listErr) return '<div class="state-strip ' + (hasCache ? 'warn' : 'err') + '" id="list-state-bar"><b>' + (hasCache ? '部分内容更新失败' : '加载失败') + '</b><span>未能拉取最新内容（不影响本地已保存记录与草稿）。</span><button type="button" class="btn-primary" id="st-retry-list">' + (hasCache ? '重试同步' : '重新加载') + '</button></div>';
    if (offlineNow) return '<div class="state-strip warn" id="list-state-bar"><b>当前未连接网络</b><span>' + offlineDesc + '</span><button type="button" class="btn-soft" id="st-retry-net">重试连接</button></div>';
    return '';
  };
  const bindStateBar = () => {
    const rl = $('st-relogin'); if (rl) rl.onclick = () => { try { showAuth(); } catch (e) {} };
    const rt = $('st-retry-list'); if (rt) rt.onclick = () => { retryBootOrResync(true); };
    const rn = $('st-retry-net'); if (rn) rn.onclick = () => { retryBootOrResync(false); };
  };
  if (!shown.length && !gh) {
    const stH = statusBannerHTML(false);
    if (stH) { el.innerHTML = stH; bindStateBar(); return; }
    if (!S.me || !convsReady || S.syncing) {
      el.innerHTML = '<div class="list-loading-tip"><i class="ld-dot"></i>正在加载会话…</div>' + '<div class="sk-row"><div class="sk-av"></div><div class="sk-lines"><div class="sk-line s"></div><div class="sk-line l"></div></div></div>'.repeat(3);
      return;
    }
    el.innerHTML = obCardHTML();
    bindObCard();
    return;
  }
  const failedConvs = new Set();
  S.out.forEach(om => { if (om && om._st === 'failed' && !isCtrlMsg(om)) failedConvs.add(om.conv); });
  const listItems = shown.map(c => ({ k: 'c:' + c.convKey, h: (function () {
    const selfConv = c.convKey === SELF_KEY();
    const name = selfConv ? '我的备忘' : peerName(c.peer_acc), un = c.convKey === S.conv ? 0 : (c.unread || 0), mu = isMuted(c.convKey), gp = isGroupKey(c.convKey), gg = gp ? grpOf(c.peer_acc) : null;
    const at = c.convKey !== S.conv && atMeOf(c.convKey);
    const hasFail = failedConvs.has(c.convKey);
    return '<div class="conv-item' + (isPinned(c.convKey) ? ' pinned' : '') + (gp ? ' grp' : '') + (c.convKey === S.conv && document.body.classList.contains('chat-open') ? ' active' : '') + '" data-key="' + esc(c.convKey) + '" data-peer="' + esc(c.peer_acc) + '">' + avatarHTML(selfConv ? (nickOf(ME()) || '我') : (gp ? name : nickOf(c.peer_acc)), selfConv ? avatarOf(ME()) : (gp ? ((gg && gg.avatar_url) || '') : avatarOf(c.peer_acc)), gp ? false : (selfConv ? false : isOnline(c.peer_acc)), c.peer_acc) +
      '<div class="conv-main"><div class="conv-top"><span class="conv-name">' + esc(name) + (gp ? '<span class="grp-mark">群</span>' : '') + (mu ? '<svg class="mute-ic" viewBox="0 0 24 24" aria-label="免打扰"><path d="M6 16.5h12l-1.6-2.2V10a4.4 4.4 0 0 0-8.8 0v4.3zM10.2 19.2a2 2 0 0 0 3.6 0M4 4l16 16"/></svg>' : '') + '</span><span class="conv-time">' + fmtListTime(c.last_ts) + '</span></div>' +
      '<div class="conv-sub"><span class="preview">' + (hasFail ? '<span class="fail-tag">[发送失败] </span>' : '') + (draftOf(c.convKey) && c.convKey !== S.conv ? '<span class="draft">[草稿] </span>' + esc(maskGroupLinks(draftOf(c.convKey), '[群链接]', true).slice(0, 60)) : (at ? '<span class="at-tag">[有人@你] </span>' : '') + esc(String(selfConv && !c.last_body ? '记备忘、传文件给自己' : convPreview(c)).slice(0, 120))) + '</span>' + ((un || at) ? '<span class="badge' + (at ? ' at' : (mu ? ' mute' : '')) + '">' + (at ? '@' : (un > 99 ? '99+' : un)) + '</span>' : '') + '</div></div>' + '</div>';
  })() }));
  const stCached = statusBannerHTML(true);
  if (stCached) listItems.unshift({ k: 'sys:state-bar', h: stCached });
  patchKids(el, listItems);
  if (stCached) bindStateBar();
}
function renderContacts() {
  const el = $('friend-list');
  const cnt = $('friend-count'); if (cnt) cnt.textContent = S.friends.length ? S.friends.length + ' 人' : '';
  const ctOffline = (typeof navigator !== 'undefined' && navigator.onLine === false) || bootConnState === 'offline';
  if (!S.friends.length) {
    if (S._authExpired) {
      el.innerHTML = '<div class="state-strip err"><b>登录状态已失效</b><span>请重新登录以查看联系人列表。</span><button type="button" class="btn-primary" id="ct-relogin">重新登录</button></div>';
      const cr = $('ct-relogin'); if (cr) cr.onclick = () => { try { showAuth(); } catch (e) {} };
    } else if (S._listErr) {
      el.innerHTML = '<div class="state-strip err"><b>联系人加载失败</b><span>未能拉取联系人列表，请检查网络后重试。</span><button type="button" class="btn-primary" id="ct-retry">重新加载</button></div>';
      const crt = $('ct-retry'); if (crt) crt.onclick = () => { retryBootOrResync(true); };
    } else if (ctOffline) {
      el.innerHTML = '<div class="state-strip warn"><b>当前未连接网络</b><span>恢复连接后将自动同步联系人列表。</span><button type="button" class="btn-soft" id="ct-net-retry">重试连接</button></div>';
      const cnr = $('ct-net-retry'); if (cnr) cnr.onclick = () => { retryBootOrResync(false); };
    } else if (!S.me || !convsReady || S.syncing) {
      el.innerHTML = '<div class="list-loading-tip"><i class="ld-dot"></i>正在加载联系人…</div>' + '<div class="sk-row"><div class="sk-av"></div><div class="sk-lines"><div class="sk-line s"></div><div class="sk-line l"></div></div></div>'.repeat(3);
    } else {
      el.innerHTML = '<div class="quiet-empty"><div class="qe-t">暂无联系人</div><div class="qe-s">在上方搜索朋友的账号，或复制自己的账号发给朋友。</div><div class="qe-list"><button class="qe-row" id="ct-copy-me" type="button"><span class="qe-m"><b>我的账号：' + esc(ME() || '') + '</b><small>轻点复制，方便朋友查找</small></span><span class="qe-arr">复制</span></button></div></div>';
      const ccp = $('ct-copy-me'); if (ccp) ccp.onclick = () => { if (ME()) copyText(ME(), () => toast('已复制账号：' + ME())); };
    }
  }
  else {
    const PY = [['A', '阿'], ['B', '八'], ['C', '嚓'], ['D', '搭'], ['E', '蛾'], ['F', '发'], ['G', '噶'], ['H', '哈'], ['J', '击'], ['K', '喀'], ['L', '垃'], ['M', '妈'], ['N', '拿'], ['O', '哦'], ['P', '啪'], ['Q', '期'], ['R', '然'], ['S', '撒'], ['T', '塌'], ['W', '挖'], ['X', '昔'], ['Y', '压'], ['Z', '匝']];
    const initialOf = function (name) {
      const s = String(name || '').trim(); if (!s) return '#';
      const c = s[0];
      if (/[a-zA-Z]/.test(c)) return c.toUpperCase();
      if (!/[\u4e00-\u9fa5]/.test(c)) return '#';
      for (let i = PY.length - 1; i >= 0; i--) { if (s.localeCompare(PY[i][1], 'zh-Hans-CN') >= 0) return PY[i][0]; }
      return '#';
    };
    const sorted = S.friends.slice().sort(function (a, b) { return String(peerName(a)).localeCompare(String(peerName(b)), 'zh-Hans-CN'); });
    const groups = {}; sorted.forEach(function (a) { const k = initialOf(peerName(a)); (groups[k] = groups[k] || []).push(a); });
    const order = Object.keys(groups).sort(function (a, b) { return a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b); });
    setHTML(el, order.map(function (k) {
      return '<div class="abbr">' + k + '</div>' + groups[k].map(function (a) {
        return '<div class="friend-item" data-acc="' + esc(a) + '">' + avatarHTML(nickOf(a), avatarOf(a), isOnline(a), a) +
          '<div class="name"><div class="name-main">' + esc(peerName(a)) + '</div><div class="name-sub">@' + esc(a) + (remarkOf(a) ? '　昵称：' + esc(nickOf(a)) : '') + '</div></div>' +
          '<div class="row-actions"><button class="btn-primary act-chat">聊天</button><button class="btn-soft act-profile">资料</button></div></div>';
      }).join('');
    }).join(''));
  }
  renderGroupContacts();
}
function renderGroupContacts() {
  const el = $('grp-contacts'); if (!el) return;
  const list = (GRP.list || []).slice().sort(function (a, b) { return String(a.name || '').localeCompare(String(b.name || ''), 'zh'); });
  if (!list.length) { el.innerHTML = '<div class="grp-empty">还没有群聊，点右上角「＋ 新建」</div>'; return; }
  setHTML(el, list.map(function (g) {
    const n = GRP.count[g.id] || 0;
    return '<div class="friend-item grp-contact" data-gid="' + esc(g.id) + '">' + avatarHTML(g.name, g.avatar_url || '', false, 'g:' + g.id) +
      '<div class="name"><div class="name-main">' + esc(g.name) + '<span class="grp-mark">群</span></div><div class="name-sub">' + (n ? n + ' 人' : '群聊') + '</div></div>' +
      '<div class="row-actions"><button class="btn-primary act-grp-open">聊天</button></div></div>';
  }).join(''));
}
function renderRequests() {
  const el = $('request-list'), badge = $('req-badge'), inv = S.gInvites || [], n = S.requests.length + inv.length;
  badge.style.display = n ? '' : 'none'; badge.textContent = n;
  const sec = $('req-sec'); if (sec) sec.hidden = !n;   // 请求放在通讯录顶上“新的朋友”：没有请求时整块不显示（以前单独占一个页面）
  let html = '';
  if (inv.length) {
    html += '<div class="section-title">群邀请</div>' + inv.map(i => {
      const waiting = i.status === 'waiting';
      return '<div class="req-item" data-gi="1" data-id="' + esc(i.id) + '">' + avatarHTML(i.name || '群聊', '', false, i.group_id) +
        '<div class="name"><div class="name-main">' + esc(i.name || '群聊') + '</div><div class="name-sub">' + esc(i.from_name || i.from_acc) + ' 邀请你加入' + (waiting ? ' · 等待群主同意' : '') + '</div></div>' +
        (waiting ? '' : '<div class="row-actions"><button class="btn-ok act-gi-ok">加入</button><button class="btn-danger act-gi-no">拒绝</button></div>') + '</div>';
    }).join('');
  }
  if (!S.requests.length) {
    setHTML(el, inv.length ? html : emptyHTML('暂时没有新的好友请求'));
    return;
  }
  html += S.requests.map(r => '<div class="req-item" data-id="' + esc(r.id) + '">' + avatarHTML(r.from_name || r.from_acc, '', false, r.from_acc) +
    '<div class="name"><div class="name-main">' + esc(r.from_name || r.from_acc) + '</div><div class="name-sub">@' + esc(r.from_acc) + '</div></div>' +
    '<div class="row-actions"><button class="btn-ok act-accept">接受</button><button class="btn-danger act-decline">拒绝</button></div></div>').join('');
  setHTML(el, html);
}
function renderChatTitle() { try { } catch (e) {}
  if (!S.peer) return;
  if (S.conv === SELF_KEY()) {
    setHTML($('chat-title'), '<span>我的备忘</span><span class="sub">仅自己可见</span>');
    $('btn-voice-call').style.display = 'none'; $('btn-video-call').style.display = 'none';
    return;
  }
  if (isGroupKey(S.peer)) {
    const gid = gidOf(S.peer), n = GRP.count[gid] || 0;
    setHTML($('chat-title'), '<span>' + esc(grpName(S.peer)) + '</span><span class="sub">' + (n ? n + ' 人' : '群聊') + '</span>');
    return;
  }
  const on = isOnline(S.peer);
  setHTML($('chat-title'), '<span>' + esc(peerName(S.peer)) + '</span><span class="sub' + (on ? ' on' : '') + '"><i></i>' + (S.typingUntil > now() ? '对方正在输入…' : on ? '在线' : '离线') + '</span>');
}
function renderEnv() {
  const ua = navigator.userAgent || '';
  const inapp = /MicroMessenger|QQ\/|Alipay|DingTalk|Weibo|baiduboxapp|Quark|UCBrowser/i.test(ua);
  const L = [], ok = (b, t) => { L.push((b ? '[正常] ' : '[异常] ') + t); };
  ok(window.isSecureContext, '安全环境 (https)');
  ok(!!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), '麦克风/摄像头接口');
  ok(typeof RTCPeerConnection !== 'undefined', 'WebRTC 通话');
  ok(!!(window.AudioContext || window.webkitAudioContext), '语音录制');
  ok(!iosAppWebview(), iosAppWebview() ? 'iOS App 内置浏览器：录音/通话已禁用以防闪退，请用 Safari 打开' : '非 iOS App 内置浏览器');
  ok(!inapp, inapp ? '内置浏览器（常不支持通话/录音，请用 Safari / Chrome 打开）' : '非内置浏览器');
  if (S.rt.db) ok(true, '实时消息通道');
  else L.push(S.noInbox ? '[备用] 实时消息通道连不上 → 消息每 2 秒同步一次（运行 setup-v4.sql 后会变成即时）' : '[备用] 实时消息通道连不上 → 已切换备用通道（消息基本即时到达）');
  if (S.rt.user) ok(true, '快速通道 / 通话信令');
  else if (!S.noSigDb) L.push('[备用] 快速通道连不上 → 通话信号改走备用通道');
  else ok(false, '通话信令不可用：请在 Supabase 运行 setup-v4.sql');
  if (S.noPres) L.push('[备用] 在线状态：未运行 setup-v4.sql，网络不好时可能显示离线');
  if (S.v6 === true) ok(true, '表情包 / 视频 / 文件');
  else if (S.v6 === false) L.push('[备用] 表情包 / 视频 / 文件：要先在 Supabase 运行 setup-v6.sql');
  else L.push('正在检查表情包 / 视频 / 文件功能…');
  L.push(pushDiag());
  L.push('[说明] 中转服务器：' + turns().map(p => p.name).join('、') + '（来自' + turnFrom + '）');
  try {
    const nav = typeof performance !== 'undefined' && performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
    if (nav) {
      const dns = Math.max(0, Math.round((nav.domainLookupEnd || 0) - (nav.domainLookupStart || 0)));
      const tls = nav.secureConnectionStart > 0 ? Math.max(0, Math.round((nav.connectEnd || 0) - nav.secureConnectionStart)) : 0;
      const ttfb = Math.max(0, Math.round((nav.responseStart || 0) - (nav.requestStart || 0)));
      const dcl = Math.max(0, Math.round(nav.domContentLoadedEventEnd || 0));
      L.push('[网络] 首屏本机耗时（仅本机可见）：DNS ' + dns + 'ms · TLS ' + tls + 'ms · 首字节 ' + ttfb + 'ms · DOM就绪 ' + dcl + 'ms');
    }
    if (window.__chAuthDiag) {
      L.push('[认证] 最近一次登录/注册诊断：尝试 ' + window.__chAuthDiag.tries + ' 次 · 结果 ' + window.__chAuthDiag.cat + '（' + window.__chAuthDiag.ms + 'ms）');
    }
  } catch (e) {}
  $('diag').textContent = L.join('\n');
  $('errlog').textContent = LOG.join('\n') || '（暂无错误）';
}

/* ================= 会话 / 消息数据 ================= */
function touchConv(key, preview, t, inc) {
  let c = convOf(key);
  if (c) {
    if (!c.last_ts || Date.parse(t) >= Date.parse(c.last_ts)) { c.last_body = preview; c.last_ts = t; }
    if (inc) c.unread = (c.unread || 0) + 1; }
  else {
    const peer = peerOf(key, ME());
    S.convs.push({ convKey: key, peer_acc: peer, last_body: preview, last_ts: t, last_read_ts: null, unread: inc ? 1 : 0 });
    if (isGroupKey(peer)) { if (!grpOf(peer)) setTimeout(() => grpLoad(true), 0); }
    else if (!S.profiles[peer]) fetchProfile(peer);
  }
  S.convs.sort((a, b) => Date.parse(b.last_ts || 0) - Date.parse(a.last_ts || 0));
  sched('list'); saveCache();
}
async function fetchProfile(acc, force) {
  if (!sb) return;
  if (!force && S.profiles[acc]) return;
  const generation = accountGeneration;
  const { data } = await sb.from('profiles').select('account_id,nickname,avatar_url,signature,bg_url,cover_url').eq('account_id', acc).maybeSingle();
  if (generation === accountGeneration && data) {
    rememberProfileMeta(acc, data);
    S.profiles[acc] = Object.assign({}, S.profiles[acc] || {}, data, { _at: now() });
    if (acc === ME()) S.me = S.profiles[acc];
    sched('list'); sched('contacts'); sched('title'); saveCache();
  }
}
let readT = {};
const isMissingFn = e => /42883|PGRST202|PGRST204|schema cache|does not exist|Could not find the function/i.test(String((e && (e.code || '')) + ' ' + (e && e.message || '')));
async function fetchPeerRead(conv) {
  if (!sb || !conv || S.noPR || !S.me || isGroupKey(conv)) return;
  const generation = accountGeneration;
  try {
    const { data, error } = await sb.rpc('peer_read', { p_conv: conv });
    if (generation !== accountGeneration) return;
    if (error) { if (isMissingFn(error)) S.noPR = true; return; }
    const t = data ? Date.parse(data) : 0;
    if (t > 0 && t > peerReadOf(conv)) { S.peerRead[conv] = t; LS.set('ch2rd:' + (S.uid || ''), S.peerRead); if (S.conv === conv) refreshReads(); }
  } catch (e) { logErr('peerRead', e); }
}
function readingChat(key) {
  return !!key && S.conv === key && !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus()) && S.stick !== false;
}
function markReadSoon(key, explicitlyCleared) {
  const generation = accountGeneration;
  const canMark = () => generation === accountGeneration && !document.hidden &&
    (explicitlyCleared || readingChat(key)) && sb && S.me;
  if (!canMark()) return;
  if (readingChat(key)) setTimeout(() => { if (canMark() && readingChat(key)) sendReadAck(key); }, 120);
  const c = convOf(key);
  if (c) { c.unread = 0; c.last_read_ts = new Date().toISOString(); sched('list'); }
  try {
    const rmKey = 'ch2readTs:' + (S.uid || '');
    const rm = LS.get(rmKey, {}) || {};
    const cNow = convOf(key);
    const tsMark = Math.max(Date.now(), Date.parse((cNow && cNow.last_ts) || 0) || 0);
    if (!rm[key] || tsMark > rm[key]) { rm[key] = tsMark; LS.set(rmKey, rm); }
  } catch (e) {}
  clearTimeout(readT[key]?.timer);
  const _mrGen = accountGeneration, _mrUid = S.uid, _mrAcc = ME();
  const sameAcc = () => _mrGen === accountGeneration && S.uid === _mrUid && ME() === _mrAcc && !!sb;
  const commitRead = async () => {
    delete readT[key];
    if (!sameAcc()) return;
    if (!S.noMR) {
      try {
        const { error } = await sb.rpc('mark_read', { p_conv: key });
        if (!error || !sameAcc()) return;
        if (isMissingFn(error)) S.noMR = true;
        logErr('mark_read', error);
      } catch (e) { logErr('mark_read', e); }
    }
    if (sameAcc()) {
      try {
        const { error } = await sb.from('conversations').update({ unread: 0, last_read_ts: new Date().toISOString() }).eq('owner_acc', _mrAcc).eq('conv_key', key);
        if (error) logErr('markRead', error);
      } catch (e) { logErr('markRead', e); }
    }
  };
  readT[key] = { timer: setTimeout(commitRead, 250), commit: commitRead };
  saveCache();
}
function clampReadUnread(key, lastTs, lastReadTs, unread) {
  const u = unread || 0;
  if (u <= 0) return 0;
  if (readingChat(key)) return 0;
  const lt = Date.parse(lastTs || 0) || 0;
  const rt = Date.parse(lastReadTs || 0) || 0;
  if (lt > 0 && rt >= lt) return 0;
  try {
    const rm = LS.get('ch2readTs:' + (S.uid || ''), {}) || {};
    if (lt > 0 && rm[key] && rm[key] >= lt) return 0;
  } catch (e) {}
  return u;
}
function upsertConvRow(r) {
  const key = r.conv_key; if (!key) return;
  const c = convOf(key);
  const pinChanged = r.pinned_at !== undefined && (!c || c.pinned_at !== r.pinned_at);
  const n = { convKey: key, peer_acc: r.peer_acc || peerOf(key, ME()), last_body: r.last_body || (c && c.last_body) || r.last_body, last_ts: r.last_ts, last_read_ts: r.last_read_ts, unread: clampReadUnread(key, r.last_ts, r.last_read_ts, r.unread) };
  if (r.pinned_at !== undefined) n.pinned_at = r.pinned_at;
  if (readingChat(key)) { if (n.unread > 0) markReadSoon(key); n.unread = 0; }
  if (c) Object.assign(c, n); else S.convs.push(n);
  if (isGroupKey(key) && (n.unread || 0) > 0 && now() - (AT_CHK[key] || 0) > 4000) { AT_CHK[key] = now(); checkConvMention(key); }
  S.convs.sort((a, b) => Date.parse(b.last_ts || 0) - Date.parse(a.last_ts || 0));
  if (isGroupKey(n.peer_acc)) { if (!grpOf(n.peer_acc)) grpLoad(); }
  else if (!S.profiles[n.peer_acc]) fetchProfile(n.peer_acc);
  sched('list'); saveCache();
  if (pinChanged) syncPins();
}
async function syncMutes() {
  if (!sb || !S.uid) return;
  const _gen = accountGeneration, _uid = S.uid;
  try {
    const r = await sb.from('user_mutes').select('conv_key').eq('owner_acc', ME());
    if (r.error || _gen !== accountGeneration || S.uid !== _uid) return;
    const server = {};
    (r.data || []).forEach(function (x) { server[x.conv_key] = 1; });
    pmLoad();
    const flag = 'ch2muteOk:' + (S.uid || '');
    const synced = LS.get(flag, 0);
    if (!Object.keys(server).length && !synced && Object.keys(mutes).length) {
      Object.keys(mutes).forEach(function (k) { sb.from('user_mutes').insert({ owner_acc: ME(), conv_key: k }).then(function () {}, function () {}); });
    } else {
      mutes = server; LS.set('ch2mute:' + (S.uid || ''), mutes); sched('list'); sched('title');
    }
    LS.set(flag, 1);
  } catch (e) {}
}
let selfConvMade = false;
async function ensureSelfConv() {
  if (!sb || !S.me) return false;
  const gen = accountGeneration, uid = S.uid, owner = ME(), key = SELF_KEY();
  if (!owner) return false;
  if (selfConvMade && S.convs.some(function (c) { return c.convKey === key; })) return true;
  if (S.convs.some(function (c) { return c.convKey === key; })) { selfConvMade = true; return true; }
  if (ensureSelfConv._busy && ensureSelfConv._busy.gen === gen && ensureSelfConv._busy.uid === uid && ensureSelfConv._busy.key === key) return ensureSelfConv._busy.p;
  const p = (async function () {
    try {
      const r = await sb.from('conversations').select('conv_key').eq('owner_acc', owner).eq('conv_key', key).maybeSingle();
      if (gen !== accountGeneration || S.uid !== uid || ME() !== owner) return false;
      if (r && r.error) return false;
      if (!r || !r.data) {
        const ins = await sb.from('conversations').insert({ owner_acc: owner, conv_key: key, peer_acc: (isGroupKey(key) ? key : owner), last_body: '', last_ts: new Date().toISOString(), last_read_ts: new Date().toISOString(), unread: 0 });
        if (gen !== accountGeneration || S.uid !== uid || ME() !== owner) return false;
        if (ins && ins.error && ins.error.code !== '23505') return false;
      }
      selfConvMade = true;
      resyncSoon();
      return true;
    } catch (e) {
      if (gen === accountGeneration) selfConvMade = false;
      return false;
    } finally {
      if (ensureSelfConv._busy && ensureSelfConv._busy.p === p) ensureSelfConv._busy = null;
    }
  })();
  ensureSelfConv._busy = { gen, uid, key, p };
  return p;
}
async function openSelfMemo() {
  if (!S.me || !ME()) return false;
  const gen = accountGeneration, uid = S.uid, owner = ME(), key = SELF_KEY();
  let ok = false;
  try { ok = !!(await ensureSelfConv()); } catch (e) { ok = false; }
  if (gen !== accountGeneration || S.uid !== uid || ME() !== owner || SELF_KEY() !== key) return false;
  if (!ok) { try { toast('当前未连上云端，已先打开本地备忘；恢复连接后可继续同步'); } catch (e) {} }
  return openConv(key, owner);
}
function applyBoot(b) {
  S.me = b.me; S.profiles[b.me.account_id] = b.me;
  try { const _me = ME(); if (window.__chatterNativeApi && _me) window.__chatterNativeApi.sendWebReady(String(_me)); } catch (e) {}
  if (!LS.get('ch2loginAt', 0)) LS.set('ch2loginAt', Date.now());
  const first = !S.bootInited; S.bootInited = true;
  try { (LS.get('ch2eds:' + (S.uid || ''), []) || []).forEach(function (x) { editSeen.add(x); }); } catch (e) {}
  if (first) setTimeout(function () { try { recordDevice(); } catch (e) {} }, 1500);   // 设备登记只做一次：以前每次 resync 都会写一次库
  loadHidden();
  loadOutQueue();
  try { bubbleColorCache = LS.get('ch2profc:' + (S.uid || ''), {}) || {}; } catch (e) {}
  try { profileMetaCache = LS.get('ch2profcov:' + (S.uid || ''), {}) || {}; } catch (e) {}
  try { const _mb = LS.get('ch2mybg:' + (S.uid || ''), ''); if (_mb && S.me && !S.me.bg_url) { S.me.bg_url = _mb; warmBgImage(_mb); } } catch (e) {}
  try { paintMeBgPreview((S.me && S.me.bg_url) || ''); } catch (e) {}
  S.friends = (b.friends || []).map(p => { S.profiles[p.account_id] = p; return p.account_id; });
  (b.peers || []).forEach(p => { S.profiles[p.account_id] = p; });
  const oldConvs = S.convs || [];
  S.convs = (b.convs || []).map(c => ({ convKey: c.conv_key, peer_acc: c.peer_acc, last_body: c.last_body || ((oldConvs.find(o => o.convKey === c.conv_key) || {}).last_body) || c.last_body, last_ts: c.last_ts, last_read_ts: c.last_read_ts, unread: clampReadUnread(c.conv_key, c.last_ts, c.last_read_ts, c.unread) }));
  convsReady = true; convsHydrated = true;   // 从这里开始，未读数才是真的，可以据此设置/清除系统角标
  S.requests = b.requests || [];
  const prevReq = S.reqKnown; S.reqKnown = new Set(S.requests.map(r => String(r.id)));
  if (prevReq) S.requests.forEach(r => { if (!prevReq.has(String(r.id))) noteRequest(r); });   // 实时通道连不上时，靠定时同步发现新的好友请求
  saveCache(); renderMe(); try { window.__chatterPaintPriv && window.__chatterPaintPriv(); window.__chatterPaintNight && window.__chatterPaintNight(); } catch (e) {} sched('list'); sched('contacts'); sched('reqs'); sched('title');
  try { if ($('tab-moments') && $('tab-moments').classList.contains('active') && !MO.loading && !MO.list.length) momentsLoad(true); } catch (e) {}
  setTimeout(function () { S.convs.forEach(function (c) { if (isGroupKey(c.convKey) && (c.unread || 0) > 0) checkConvMention(c.convKey); }); }, 1500);
  if (!first) return;   // 下面这些是「登录后初始化」：每次 resync 重跑会多出好几倍请求
  const _bg = accountGeneration, _later = function (fn, ms) { setTimeout(function () { if (_bg === accountGeneration) { try { fn(); } catch (e) {} } }, ms); };
  _later(ensureSelfConv, 800);
  _later(prefetchBubbleColors, 300);
  _later(warmConvs, 700);
  _later(syncMutes, 900);
  _later(syncPins, 1500);
  _later(syncMyBubble, 1800);
  _later(retryFailed, 2600);
  if (!window.__muteSyncT) window.__muteSyncT = setInterval(function () {
    if (document.hidden) return;
    try {
      const t = Date.now();
      if (!window.__lastPS || t - window.__lastPS > ((S.rt && S.rt.db) ? 60000 : 20000)) { window.__lastPS = t; syncMutes(); syncPins(); }
    } catch (e) {}
  }, 5000);
  if (!window.__bubSyncT) window.__bubSyncT = setInterval(function () { if (document.hidden) return; try { syncMyBubble(); } catch (e) {} }, 120000);
  try { a2hsNudge(); } catch (e) {}
  if (!window.__kickT) { window.__kickT = setInterval(function () { if (document.hidden) return; try { checkKick(); } catch (e) {} }, 60000); setTimeout(function () { try { checkKick(); } catch (e) {} }, 4000); }
  try { grpLoad(); grpInvitesLoad(); } catch (e) {}
}
async function bootstrap() {
  const { data, error } = await withTimeout(() => sb.rpc('bootstrap'), 16000, '启动数据加载超时');
  if (error) {
    if (error.code === 'PGRST202' || /bootstrap/i.test(error.message || '')) { logErr('schema', 'missing bootstrap/setup.sql'); throw new Error('服务版本正在同步中，请稍后重试或联系管理员'); }
    throw error;
  }
  return data;
}
async function ensureProfile(user) {
  const meta = user.user_metadata || {};
  const acc = String(meta.account_id || ('user_' + user.id.slice(0, 6))).toLowerCase();
  await sb.from('profiles').upsert({ id: user.id, account_id: acc, nickname: meta.nickname || '新用户' }, { onConflict: 'id', ignoreDuplicates: true });
}
/* ---- 下拉刷新 ---- */
let pullDist = 0;
function paintPull(text, show) {
  const el = $('pull-tip'); if (!el) return;
  if (text) el.innerHTML = '<i class="pull-dot' + (/正在刷新/.test(text) ? ' spin' : '') + '"></i>' + esc(text);
  el.classList.toggle('show', !!show);
}
let pullBusy = false;
async function pullRefresh() {
  if (pullBusy) return;
  pullBusy = true;
  SFX.refresh();
  paintPull('正在刷新…', true);
  try {
    if ($('tab-moments').classList.contains('active')) {
      applyMomentCover(); loadMyCover(); await momentsLoad(true);
    } else if ($('tab-me').classList.contains('active')) {
      renderMe(); renderEnv();
    } else {
      await retryBootOrResync(true);
      if (S.me) {
        await grpLoad(true);
        await grpInvitesLoad(true);
      }
    }
  } catch (e) { logErr('pull', e); }
  pullBusy = false;
  paintPull('', false);
}
function bindPull(el, fn) {
  if (!el) return;
  let sx = 0, sy = 0, pulling = false, locked = false;
  const end = function () {
    if (!pulling) return;
    const dist = pullDist;
    pulling = false; locked = false;
    if (dist > 80 && !pullBusy) fn();
    else if (!pullBusy) paintPull('', false);
    // 兜底：任何情况下 1.2 秒内必须收起“松开刷新/下拉刷新”，避免卡在提示上
    setTimeout(function () { if (!pullBusy) paintPull('', false); }, 1200);
  };
  el.addEventListener('touchstart', function (e) {
    if (pullBusy || el.scrollTop > 0 || e.touches.length !== 1) { pulling = false; return; }
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; pulling = true; locked = false; pullDist = 0;
  }, { passive: true });
  el.addEventListener('touchmove', function (e) {
    if (!pulling || pullBusy) return;
    const t = e.touches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if (!locked) {
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { pulling = false; paintPull('', false); return; }   // 斜着/横着滑：不触发
      if (dy > 12 && dy > Math.abs(dx) * 1.6) locked = true; else return;
    }
    pullDist = Math.max(0, dy);
    if (el.scrollTop > 0) { pulling = false; locked = false; paintPull('', false); return; }
    if (e.cancelable) e.preventDefault();
    paintPull(pullDist > 80 ? '松开刷新' : '下拉刷新', true);
  }, { passive: false });
  el.addEventListener('touchend', end);
  el.addEventListener('touchcancel', function () { pulling = false; locked = false; if (!pullBusy) paintPull('', false); });
}
function isAuthError(e) {
  if (!e) return false;
  if (e.status === 401 || e.code === '401' || e.code === 'PGRST301') return true;
  return /jwt|token.*expired|invalid.*token|unauthoriz|auth session/i.test(String(e.message || e));
}
function applySyncError(e) {
  if (isAuthError(e)) { S._authExpired = true; S._listErr = false; setBootConnState('degraded'); }
  else if (typeof navigator !== 'undefined' && navigator.onLine === false) { S._listErr = false; setBootConnState('offline'); }
  else { S._listErr = true; setBootConnState('degraded'); }
}
async function retryBootOrResync(clearErr) {
  if (clearErr) S._listErr = false;
  if (!S.me) {
    if (S._lastUser) { S.started = false; await start(S._lastUser); return; }
    if (sb && sb.auth && sb.auth.getSession) {
      try {
        const r = await withTimeout(() => sb.auth.getSession(), 8000, 'session');
        const u = r && r.data && r.data.session && r.data.session.user;
        if (u) { S._lastUser = u; S.started = false; await start(u); return; }
      } catch (e) { logErr('retry-session', e); }
    }
    return;
  }
  await resync();
}
async function resync() {
  if (S.syncing || !sb || !S.me) return;
  S.syncing = true;
  S._listErr = false;
  const generation = accountGeneration;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) setBootConnState('offline');
  else if (bootConnState !== 'online') setBootConnState('syncing');
  try { renderList(); renderContacts(); } catch (x) {}
  try {
    const b = await bootstrap();
    if (generation !== accountGeneration) return;
    S._listErr = false; S._authExpired = false;
    setBootConnState('online');
    if (b) applyBoot(b);
    if (S.conv) await syncChat();
    if (generation !== accountGeneration) return;
    if (S.v8 !== true) checkSchema();
    if (S.v7 === true) loadRemarks();
  } catch (e) {
    if (generation !== accountGeneration) return;
    logErr('resync', e);
    applySyncError(e);
  } finally {
    if (generation === accountGeneration) {
      S.syncing = false;
      try { renderList(); renderContacts(); } catch (x) {}
    }
  }
}

/* ---- 聊天窗口 DOM（增量更新，不整页重绘）---- */
let audioEl = null, playingId = null;
const BUB_CSS = {
  violet: '#5248c2',
  blue: 'linear-gradient(135deg,#2f6fed 0%,#4f8bff 60%,#38bdf8 100%)',
  green: 'linear-gradient(135deg,#12a150 0%,#2fbf71 60%,#84cc16 100%)',
  orange: 'linear-gradient(135deg,#f97316 0%,#fb923c 60%,#f43f5e 100%)',
  pink: 'linear-gradient(135deg,#ff9ecb 0%,#ff6fb5 55%,#ff4f9f 100%)',
  black: 'linear-gradient(135deg,#3a3a44 0%,#1c1c22 60%,#0a0a0d 100%)'
};
let bubbleColorCache = {}, profileMetaCache = {};
const _preloadedBg = new Set();
function warmBgImage(u) {
  try {
    const s = safeCssBgUrl(disp(u || '')); if (!s || _preloadedBg.has(s)) return;
    if (_preloadedBg.size > 120) _preloadedBg.clear();
    _preloadedBg.add(s); const im = new Image(); im.decoding = 'async'; im.src = s;
  } catch (e) {}
}
function pruneProfileDict(dict, limit) {
  const keys = Object.keys(dict || {});
  if (keys.length <= limit) return;
  const keep = new Set();
  if (ME()) keep.add(ME());
  (S.friends || []).forEach(a => keep.add(a));
  (S.convs || []).forEach(c => { if (c && c.peer_acc) keep.add(c.peer_acc); });
  if (GRP && GRP.members) Object.values(GRP.members).forEach(arr => { if (Array.isArray(arr)) arr.forEach(m => { if (m && m.account_id) keep.add(m.account_id); }); });
  let excess = keys.length - limit;
  for (let i = 0; i < keys.length && excess > 0; i++) {
    if (!keep.has(keys[i])) { delete dict[keys[i]]; excess--; }
  }
}
function rememberColor(acc, v, batch) {
  if (!acc || !v || !S.uid) return false;
  if (bubbleColorCache[acc] === v) return false;
  bubbleColorCache[acc] = v;
  if (!batch) { pruneProfileDict(bubbleColorCache, 500); try { LS.set('ch2profc:' + (S.uid || ''), bubbleColorCache); } catch (e) {} }
  return true;
}
function rememberProfileMeta(acc, p, batch) {
  if (!acc || !p || !S.uid) return false;
  const cur = profileMetaCache[acc] || {};
  const next = { c: typeof p.cover_url === 'string' ? p.cover_url : (cur.c || ''), s: typeof p.signature === 'string' ? p.signature : (cur.s || '') };
  if (cur.c === next.c && cur.s === next.s && profileMetaCache[acc]) return false;
  profileMetaCache[acc] = next;
  if (!batch) { pruneProfileDict(profileMetaCache, 500); try { LS.set('ch2profcov:' + (S.uid || ''), profileMetaCache); } catch (e) {} }
  return true;
}
function prefetchBubbleColors() {   // 登录后一次性拉取好友和会话联系人的气泡色、背景地址与签名元数据（封面图按需加载，不预下载以省流量）
  if (!sb || !S.token) return;
  const seen = {}, uniq = [];
  const add = function (a) {
    if (!a || isGroupKey(a) || seen[a]) return;
    seen[a] = 1;
    const pm = profileMetaCache[a];
    if (bubbleColorCache[a] && pm && S.profiles[a] && S.profiles[a].bubble_color) return;
    uniq.push(a);
  };
  (S.convs || []).forEach(function (c) { add(c.peer_acc); });
  (S.friends || []).forEach(add);
  const list = uniq.slice(0, 80);
  if (!list.length) return;
  const gen = accountGeneration, uid = S.uid;
  sb.from('profiles').select('account_id,bubble_color,cover_url,signature').in('account_id', list).then(function (r) {
    if (gen !== accountGeneration || S.uid !== uid) return;
    let colorDirty = false, metaDirty = false;
    ((r && r.data) || []).forEach(function (x) {
      S.profiles[x.account_id] = Object.assign(S.profiles[x.account_id] || {}, x, { _at: now() });
      if (rememberColor(x.account_id, x.bubble_color, true)) colorDirty = true;
      if (rememberProfileMeta(x.account_id, x, true)) metaDirty = true;
    });
    pruneProfileDict(S.profiles, 600);
    if (colorDirty) { pruneProfileDict(bubbleColorCache, 500); try { LS.set('ch2profc:' + (S.uid || ''), bubbleColorCache); } catch (e) {} }
    if (metaDirty) { pruneProfileDict(profileMetaCache, 500); try { LS.set('ch2profcov:' + (S.uid || ''), profileMetaCache); } catch (e) {} }
  }, function () {});
}
function bubCss(v) {
  if (typeof v !== 'string' || !v) return '';
  if (/^#[0-9a-f]{6}$/i.test(v)) return 'linear-gradient(135deg,' + v + ' 0%,' + v + ' 100%)';
  return BUB_CSS[v] || '';
}
function bubInkMode(v) {
  if (typeof v !== 'string' || !v) return 'white';
  const src = /^#[0-9a-f]{6}$/i.test(v) ? v : (BUB_CSS[v] || '');
  const stops = src.match(/#[0-9a-f]{6}/ig);
  if (!stops || !stops.length) return 'white';
  const lin = c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  const lum = hex => 0.2126 * lin(parseInt(hex.slice(1, 3), 16) / 255) + 0.7152 * lin(parseInt(hex.slice(3, 5), 16) / 255) + 0.0722 * lin(parseInt(hex.slice(5, 7), 16) / 255);
  const darkL = 0.0052; // #111014
  let minWhite = 21, minDark = 21, minBlack = 21;
  for (let i = 0; i < stops.length; i++) {
    const l = lum(stops[i]);
    const cw = 1.05 / (l + 0.05);
    const cd = (l + 0.05) / (darkL + 0.05);
    const cb = (l + 0.05) / 0.05; // #000000
    if (cw < minWhite) minWhite = cw;
    if (cd < minDark) minDark = cd;
    if (cb < minBlack) minBlack = cb;
  }
  if (minWhite >= 4.5 && minWhite >= minDark) return 'white';
  if (minDark >= 4.5) return 'dark';
  if (minBlack >= minWhite) return 'black';
  return 'white';
}
function bubIsLight(v) { return bubInkMode(v) !== 'white'; }
const GL = { info: {}, busy: {}, fail: {}, link: {} };
function glGids(text) {
  const out = [], re = /#g=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/ig;
  let m; while ((m = re.exec(String(text || '')))) out.push(m[1].toLowerCase());
  return Array.from(new Set(out));
}
function glFailed(gid) { return !!(GL.fail[gid] && Date.now() - GL.fail[gid] < 300000); }
function glCardInner(gid) {   // 卡片里面的内容：失败 / 已取到 / 加载中，三种状态共用一套结构
  if (glFailed(gid)) return '<div class="gl-av">群</div><div class="gl-info"><div class="gl-name">群聊</div><div class="gl-meta">信息没取到</div></div><button type="button" class="gl-retry btn-primary" data-gid="' + gid + '">重试</button>';
  const i = GL.info[gid];
  if (i) return '<div class="gl-av">' + esc((i.name || '群').slice(0, 1)) + '</div><div class="gl-info"><div class="gl-name">' + esc(i.name || '群聊') + '</div><div class="gl-meta">' + (i.count || 0) + ' 人</div></div><button type="button" class="gl-go btn-primary" data-gid="' + gid + '">' + (i.member ? '进入' : '加入') + '</button>';
  return '<div class="gl-av">群</div><div class="gl-info"><div class="gl-name">群聊</div><div class="gl-meta">加载中…</div></div>';
}
function glCardHTML(gid) {
  const done = glFailed(gid) || !!GL.info[gid];
  return '<div class="gl-card" data-gid="' + gid + '"' + (done ? ' data-done="1"' : '') + '>' + glCardInner(gid) + '</div>';
}
function fillGlCards(root) {
  if (!root || !sb) return;
  const gen = accountGeneration;
  root.querySelectorAll('.gl-card[data-gid]').forEach(function (el) {
    const gid = el.dataset.gid; if (!gid) return;
    if (el.dataset.done === '1' && (el.querySelector('.gl-go') || glFailed(gid))) return;   // 已显示好 / 刚失败过：不再重复请求
    // 画到「现在页面上」所有这个群的卡片：取信息期间聊天重绘过，旧的那张已经不在页面上了，只画它会让新卡片一直“加载中…”
    const paint = function () {
      const live = Array.from(document.querySelectorAll('#chat-messages .gl-card[data-gid="' + gid + '"]'));
      if (live.indexOf(el) < 0) live.push(el);
      const info = GL.info[gid];
      live.forEach(function (c) { c.innerHTML = glCardInner(gid); c.dataset.done = '1'; c.dataset.member = info && info.member ? '1' : ''; });
    };
    if (GL.info[gid]) { paint(); return; }
    if (GL.busy[gid]) return;
    GL.busy[gid] = 1;
    const load = function (tries) {
      if (gen !== accountGeneration) return;
      sb.rpc('group_link_info', { p_gid: gid }).then(function (r) {
        if (gen !== accountGeneration) return;
        const d = r && r.data;
        if (d) { GL.info[gid] = d; delete GL.fail[gid]; delete GL.busy[gid]; paint(); return; }
        if (tries > 0) { setTimeout(function () { if (gen === accountGeneration) load(tries - 1); }, 1200); return; }
        GL.fail[gid] = Date.now(); delete GL.busy[gid]; paint();
      }, function () {
        if (gen !== accountGeneration) return;
        if (tries > 0) { setTimeout(function () { if (gen === accountGeneration) load(tries - 1); }, 1200); return; }
        GL.fail[gid] = Date.now(); delete GL.busy[gid]; paint();
      });
    };
    load(2);
  });
}
function paintPeerBubbleColor(color) {
  try {
    const bc = bubCss(color); if (!bc) return;
    const rows = document.querySelectorAll('#chat-messages .msg');
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]; if (r.classList.contains('mine')) continue;
      const b = r.querySelector('.bubble'); if (!b) continue;
      if (b.matches('.recalled,.img,.sticker,.video,.file,.voice,.call,.mu-card,.poll-card,.loc-card,.web-card,.plan-card,.gl-only')) continue;
      const _im = bubInkMode(color), _lt = _im !== 'white'; b.style.background = bc; b.style.color = _im === 'black' ? '#000000' : (_lt ? '#111014' : '#fff'); b.classList.add('has-bg'); b.classList.toggle('bub-light', _lt); b.classList.toggle('bub-black', _im === 'black');
    }
  } catch (e) {}
}
function imgFailHTML(u, gone) {
  return '<div class="imgfail" data-src="' + esc(u) + '">' + (gone ? '图片已被清理<small>发送的人清理了存储空间</small>' : '图片暂时加载不出来<small>网络不好，点一下重试</small>') + '</div>';
}
function imgFailed(im, u) {   // 重试几次还是不行：先显示“网络不好”；再去问一下服务器，确定文件没了才说“已被清理”
  IMGBAD[u] = { gone: false, at: now() };
  const me = im.closest && im.closest('.msg'); if (me) me._h = '';   // 直接改了页面：让下次刷新知道这条要按最新状态重画
  const holder = im.parentNode; if (holder) holder.innerHTML = imgFailHTML(u, false);
  try {
    fetch(u, { method: 'HEAD', mode: 'cors', cache: 'no-store' }).then(function (r) {
      if (r.status === 400 || r.status === 404) { IMGBAD[u] = { gone: true, at: now() }; document.querySelectorAll('#chat-messages .imgfail[data-src="' + u.replace(/"/g, '') + '"]').forEach(function (el) { const me2 = el.closest('.msg'); if (me2) me2._h = ''; el.outerHTML = imgFailHTML(u, true); }); }
    }, function () {});
  } catch (e) {}
}
function retryBadImgs() {   // 网络恢复 / 回到前台：没确认被删的图片再试一次
  let n = 0; Object.keys(IMGBAD).forEach(function (k) { if (!IMGBAD[k].gone) { delete IMGBAD[k]; n++; } });
  if (n && S.conv) { try { chatRender(S.stick); } catch (e) {} }
}
function msgHTML(m, msgById) {
  let _isSpecialCard = false;
  const mine = m.from_acc === ME(); let body;
  switch (m.type) {
    case 'recalled': body = '<div class="bubble recalled">' + (mine ? '你撤回了一条消息' : '对方撤回了一条消息') + '</div>'; break;
    case 'image': { const _b = String(m.body || ''); const _hi = _b.indexOf('#'); const _u = _hi >= 0 ? _b.slice(0, _hi) : _b, _fr = _hi >= 0 ? _b.slice(_hi) : ''; const _d = /#w=(\d+)&h=(\d+)/.exec(_b); const _W = _d ? _d[1] : (m._w || 0), _H = _d ? _d[2] : (m._h || 0);
      // 关键：用「具体像素」占位，不能用 width:100%。
      // 气泡是收缩布局，width:100% 会先按 min-width 70 排一次，图片加载完再撑大 —— 就是"先变小再变大"。
      let _ar = '';
      if (_W && _H) { const s = Math.min(1, 220 / _W, 300 / _H); const w = Math.max(1, Math.round(_W * s)), h = Math.max(1, Math.round(_H * s)); _ar = ' width="' + w + '" height="' + h + '" style="width:' + w + 'px;height:' + h + 'px"'; }
      const _thumb = /(^#|&)t=1(&|$)/.test(_fr), _full = disp(_u), _bad = !/^blob:/.test(_u) && IMGBAD[_full];
      if (_bad && (_bad.gone || now() - _bad.at < 60000)) body = '<div class="bubble img"' + _ar.replace(/ width="\d+" height="\d+"/, '') + '>' + imgFailHTML(_full, _bad.gone) + '</div>';
      else body = '<div class="bubble img"><img src="' + esc(_thumb ? _full + '.t' : _full + _fr) + '" data-full="' + esc(_full) + '" alt="" loading="lazy" decoding="async"' + _ar + '>' + (m._st === 'sending' && m._blob ? '<span class="uppct">' + (m._pct > 0 ? '上传中 ' + m._pct + '%' : '上传中…') + '</span>' : '') + '</div>'; } break;
    case 'sticker': body = '<div class="bubble sticker">' + stkInner(m.body) + '</div>'; break;
    case 'video': {   // 先显示封面（几十 KB），点了才加载视频：聊天里有很多视频也不卡、不费流量
      const u = disp(m.body), local = /^blob:/.test(m.body);
      const cover = (m._pu && String(m._pu).indexOf('blob:') === 0) ? '<img class="vposter" loading="lazy" decoding="async" src="' + esc(m._pu) + '" alt="">' : (m.cover && String(m.cover).indexOf(SUPABASE_URL + '/storage/v1/object/public/chat-media/') === 0) ? '<img class="vposter" loading="lazy" src="' + esc(disp(m.cover)) + '" alt="" decoding="async">' : local ? '<video src="' + esc(u) + '#t=0.1" preload="metadata" playsinline webkit-playsinline muted></video>' : '<img class="vposter" loading="lazy" src="' + esc(disp(m.body + '.jpg')) + '" alt="" decoding="async">';
      body = '<div class="bubble video" data-v="' + esc(u) + '">' + cover + (m._st === 'sending' ? '<span class="vup">' + (m._pct > 0 ? '上传中 ' + m._pct + '%' : '上传中…') + '</span><span class="upbar"><i style="width:' + (m._pct || 0) + '%"></i></span>' : '<span class="vplay"></span>') + (m.dur > 0 ? '<span class="vlen">' + fmtDur(m.dur) + '</span>' : '') + '</div>'; break;
    }
    case 'file': { const f = parseFile(m.body) || { u: '', n: '文件', s: 0 }, x = (extOfName(f.n) || '文件').slice(0, 4).toUpperCase(); body = '<div class="bubble file" data-u="' + esc(f.u) + '"><span class="fic">' + esc(x) + '</span><span class="fm"><b>' + esc(f.n) + '</b><small>' + (f.s ? fmtSize(f.s) : '') + (m._st === 'sending' ? '　<span class="fup">' + (m._pct > 0 ? '上传中 ' + m._pct + '%' : '上传中…') + '</span>' : m._st ? '' : '　点开查看') + '</small></span>' + (m._st === 'sending' ? '<span class="upbar"><i style="width:' + (m._pct || 0) + '%"></i></span>' : '') + '</div>'; break; }
    case 'voice': { const d = Math.max(1, m.dur || 1); body = '<div class="bubble voice' + (playingId === m.id && audioEl && !audioEl.paused ? ' playing' : '') + '" data-url="' + esc(m.body) + '" style="min-width:' + Math.min(200, 96 + d * 6) + 'px"><span class="vp"></span><span class="vw"><i></i><i></i><i></i><i></i><i></i><i></i></span><span class="vd">' + d + '″</span><span class="vprog"><i></i></span></div>'; break; }
    case 'call': body = '<div class="bubble call">' + (m.body === 'video' ? '<svg class="ic" viewBox="0 0 24 24" style="width:18px;height:18px"><rect x="3" y="6.5" width="12.5" height="11" rx="3"/><path d="m15.5 11 5-3v8l-5-3z"/></svg>' : '<svg class="ic" viewBox="0 0 24 24" style="width:18px;height:18px"><path d="M5.2 4h3.3l1.6 4.2-2 1.4a11 11 0 0 0 5.3 5.3l1.4-2 4.2 1.6v3.3a1.8 1.8 0 0 1-1.9 1.8C10.8 19.2 4.8 13.2 3.4 5.9A1.8 1.8 0 0 1 5.2 4z"/></svg>') + (m.dur > 0 ? '通话时长 ' + fmtDur(m.dur) : '未接通') + '</div>'; break;
    default: {
      const muCard = parseMusicMsg(m.body);
      const pollCard = !muCard ? parsePollMsg(m.body) : null;
      const locCard = (!muCard && !pollCard) ? parseLocMsg(m.body) : null;
      const webCard = (!muCard && !pollCard && !locCard) ? parseWebMsg(m.body) : null;
      const planCard = (!muCard && !pollCard && !locCard && !webCard) ? parsePlanMsg(m.body) : null;
      _isSpecialCard = !!(muCard || pollCard || locCard || webCard || planCard);
      if (muCard) {
        const art = muCard.art ? '<img class="mu-c-art" src="' + esc(muCard.art) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '<div class="mu-c-art"><svg class="ic" viewBox="0 0 24 24" style="width:20px;height:20px"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></div>';
        const tag = muCard.src === 'bili' ? 'B站音乐' : '音乐';
        body = '<div class="bubble mu-card" data-mu="' + esc(JSON.stringify(muCard)) + '"><div class="mu-c-top">' + art + '<div class="mu-c-meta"><div class="mu-c-title">' + esc(muCard.t) + '</div><div class="mu-c-sub">' + esc((muCard.a ? muCard.a + ' · ' : '') + tag) + '</div></div></div><div class="mu-c-acts"><button type="button" class="mu-c-btn pri" data-mu-act="play">播放</button>' + (muCard.src === 'au' ? '<button type="button" class="mu-c-btn" data-mu-act="next">下一首</button>' : '') + (p3ListenOn() && S.conv && S.conv !== SELF_KEY() ? '<button type="button" class="mu-c-btn" data-mu-act="listen">一起听</button>' : '') + '</div></div>';
      } else if (pollCard) {
        const byUser = (S._polls && S._polls.get(m.id)) || new Map();
        const counts = pollCard.o.map(() => 0);
        let totalVotes = 0;
        byUser.forEach(picks => { (picks || []).forEach(idx => { if (idx >= 0 && idx < counts.length) { counts[idx]++; totalVotes++; } }); });
        const myPicks = byUser.get(ME()) || [];
        const optsHTML = pollCard.o.map((opt, idx) => {
          const cnt = counts[idx], pct = totalVotes ? Math.round(cnt * 100 / totalVotes) : 0, isMe = myPicks.indexOf(idx) >= 0;
          return '<button type="button" class="poll-opt' + (isMe ? ' me' : '') + '" data-pid="' + esc(m.id) + '" data-idx="' + idx + '"><span class="poll-bar" style="width:' + pct + '%"></span><span class="poll-tx">' + esc(opt) + '</span><span class="poll-stat">' + (totalVotes ? (cnt + '票 · ' + pct + '%') : '') + '</span></button>';
        }).join('');
        const _topIdx = totalVotes ? counts.indexOf(Math.max.apply(null, counts)) : -1;
        const _topOpt = _topIdx >= 0 ? (pollCard.o[_topIdx] || '') : '';
        body = '<div class="bubble poll-card" data-pid="' + esc(m.id) + '"><div class="poll-hd"><span class="poll-q">' + esc(pollCard.q) + '</span><span class="poll-tag">' + (pollCard.m ? '多选' : '单选') + '</span></div><div class="poll-opts">' + optsHTML + '</div><div class="poll-ft"><span>' + (byUser.size ? (byUser.size + ' 人已投') : '点击选项即可投票') + '</span>' + (p2PlansOn() && _topOpt ? '<button type="button" class="poll-plan-btn" data-poll-plan-q="' + esc(pollCard.q) + '" data-poll-plan-p="' + esc(_topOpt) + '" data-poll-plan-mid="' + esc(m.id) + '">用最高票建出行计划</button>' : '<span>' + (myPicks.length ? '已投 · 可点击修改' : '实时同步') + '</span>') + '</div></div>';
      } else if (locCard) {
        body = '<div class="bubble loc-card" data-loc="' + esc(JSON.stringify(locCard)) + '"><div class="loc-c-top"><div class="loc-c-ic"><svg class="ic" viewBox="0 0 24 24" style="width:20px;height:20px"><path d="M12 21s-6-5.6-6-10.2a6 6 0 1 1 12 0C18 15.4 12 21 12 21z"/><circle cx="12" cy="10.8" r="2.2"/></svg></div><div class="loc-c-meta"><div class="loc-c-title">' + esc(locCard.name) + '</div>' + (locCard.addr ? '<div class="loc-c-sub">' + esc(locCard.addr) + '</div>' : '') + '</div></div><div class="loc-c-acts"><button type="button" class="loc-c-btn pri" data-loc-act="inapp">应用内看</button><button type="button" class="loc-c-btn" data-loc-act="amap">高德导航</button><button type="button" class="loc-c-btn" data-loc-act="apple">苹果地图</button></div></div>';
      } else if (webCard) {
        body = '<div class="bubble web-card" data-web="' + esc(JSON.stringify(webCard)) + '"><div class="web-c-host"><svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg><span>' + esc(webCard.d || '网页') + '</span></div><div class="web-c-title">' + esc(webCard.t) + '</div>' + (webCard.s ? '<div class="web-c-snip">' + esc(webCard.s) + '</div>' : '') + '<div class="web-c-acts"><button type="button" class="web-c-btn pri" data-web-act="read">阅读模式</button><button type="button" class="web-c-btn" data-web-act="open">打开网页</button></div></div>';
      } else if (planCard) {
        const _stMap = { open: '待确认', confirmed: '已确认', done: '已完成', cancelled: '已取消' };
        const _meta = [planCard.at ? ('时间：' + planCard.at) : '时间待定', planCard.pl ? ('地点：' + planCard.pl) : (planCard.tr ? '地点待定' : '')].filter(Boolean).join(' · ');
        body = '<div class="bubble plan-card" data-plan="' + esc(JSON.stringify(planCard)) + '"><div class="plan-c-top"><span>' + (planCard.tr ? '共同出行计划' : '共同计划') + '</span><span class="plan-c-badge">' + esc(_stMap[planCard.st] || '待确认') + '</span></div><div class="plan-c-title">' + esc(planCard.t) + '</div>' + (_meta ? '<div class="plan-c-meta">' + esc(_meta) + '</div>' : '') + '<div class="plan-c-acts"><button type="button" class="plan-c-btn pri" data-plan-act="open">查看计划</button><button type="button" class="plan-c-btn" data-plan-act="rsvp">表态 / 修改</button></div></div>';
      } else {
        const pq = parseQ(m.body); let qh = ''; if (pq.q) { const t = (msgById ? msgById.get(pq.q.id) : S.msgs.find(x => x.id === pq.q.id)); qh = '<div class="quote" data-qid="' + esc(pq.q.id) + '"><span class="q-who">' + esc(t ? (t.from_acc === ME() ? '我' : peerName(t.from_acc)) : '消息') + '</span><span class="q-text">' + esc(t ? previewOf(t).slice(0, 80) : pq.q.snip) + '</span></div>'; }
        const _gs = glGids(pq.text), _cleanTx = _gs.length ? maskGroupLinks(pq.text, '', false).trim() : pq.text, _glOnly = _gs.length > 0 && !_cleanTx && !pq.q && !m.edited_at;
        const _bodyInner = (m.body === NAV_INVITE_TEXT && NAV_UUID.test(m.id) ? navInviteButton(m.id) : mentionify(_cleanTx, mentionsOf(m))) + (m.edited_at ? ' <span class="edited-tag">已编辑</span>' : '');
        body = '<div class="bubble' + (pq.q ? ' hasq' : '') + (isAtMe(m) ? ' at-me' : '') + (_glOnly ? ' gl-only' : '') + '" data-links="' + esc(_gs.length ? pq.text : '') + '">' + qh + (_bodyInner ? '<div class="m-body">' + _bodyInner + '</div>' : '') + (_gs.length ? '<div class="gl-cards">' + _gs.map(glCardHTML).join('') + '</div>' : '') + '</div>';
      }
    }
  }
  // 对方选过的气泡颜色：用他自己的颜色显示（本地没同步到就保持默认；特殊卡片不覆写）
  if (!mine && m.type === 'text' && !_isSpecialCard) {
    const _pc = (S.profiles[m.from_acc] || {}).bubble_color || bubbleColorCache[m.from_acc];
    const _bc = bubCss(_pc);
    if (_bc) { const _im = bubInkMode(_pc), _lt = _im !== 'white'; body = body.replace(/class="bubble([^"]*)"/, 'class="bubble$1 has-bg' + (_lt ? ' bub-light' : '') + (_im === 'black' ? ' bub-black' : '') + '" style="background:' + _bc + ';color:' + (_im === 'black' ? '#000000' : (_lt ? '#111014' : '#fff')) + '"'); }
  }
  const st = m._st === 'sending' ? '<span class="st sending" aria-label="正在发送"></span>' : m._st === 'failed' ? '<span class="st failed" data-retry="1">!</span>' : '';
  const gp = isGroupKey(m.conv);
  let senderTag = '';
  if (gp) {
    const gm = groupMemberOf(gidOf(m.conv), m.from_acc);
    if (gm) {
      const role = gm.role === 'owner' ? '群主' : gm.role === 'admin' ? '管理员' : '';
      const title = (gm.title && gm.title_on) ? gm.title : '';
      senderTag = role + (title ? (role ? ' · ' : '') + title : '');
    }
  }
  return '<div class="msg ' + (mine ? 'mine' : 'theirs') + (gp ? ' grp' : '') + '" data-id="' + esc(m.id) + '" data-mine="' + mine + '">' +
    (mine ? avatarHTML(nickOf(ME()), avatarOf(ME()), false, ME()) : avatarHTML(nickOf(m.from_acc), avatarOf(m.from_acc), false, m.from_acc)) +
    (function () {
      let rh = '';
      const rm = S._reacts && S._reacts.get(m.id);
      if (rm && rm.size) {
        const pills = [];
        rm.forEach((who, em) => {
          if (who.size) {
            const mineR = who.has(ME());
            pills.push('<button type="button" class="react-pill' + (mineR ? ' me' : '') + '" data-rmid="' + esc(m.id) + '" data-rem="' + esc(em) + '" aria-pressed="' + (mineR ? 'true' : 'false') + '">' + esc(em) + '<span>' + who.size + '</span>' + (mineR ? '<span class="rp-ck">✓</span>' : '') + '</button>');
          }
        });
        if (pills.length) rh = '<div class="msg-reacts">' + pills.join('') + '<button type="button" class="react-who-btn" data-rwho="' + esc(m.id) + '" aria-label="查看谁点了">谁点了</button></div>';
      }
      return '<div class="msg-body">' + (gp ? '<div class="msg-sender">' + esc(peerName(m.from_acc)) + (senderTag ? '<span class="msg-tag">' + esc(senderTag) + '</span>' : '') + '</div>' : '') + '<div class="row">' + (mine ? st : '') + body + '</div>' + rh + '<div class="msg-time">' + fmtTime(m.created_at) + (isRead(m) ? ' · 已读' : '') + '</div></div>';
    })() + '</div>';
}
function dayLabel(t) {
  const d = new Date(t), n = new Date();
  if (isNaN(d.getTime())) return '';
  if (d.toDateString() === n.toDateString()) return '今天';
  if (d.toDateString() === new Date(n.getTime() - 864e5).toDateString()) return '昨天';
  if (d.getFullYear() === n.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
/* ---- 只改变化的部分（不闪）：以前每次刷新都把整片 innerHTML 重写，所有气泡重新弹一遍动画、图片头像重新解码，看起来就是“闪一下” ---- */
const _tpl = document.createElement('template');
function sameImgSrc(a, b) { return String(a || '').replace(/[?&]r=\d+$/, '') === String(b || ''); }
function morphEl(a, b) {   // 把旧节点 a 改成新节点 b 的样子，能留的节点都留着（图片不重新加载）
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) { a.replaceWith(b); return b; }
  if (a.nodeType === 3 || a.nodeType === 8) { if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue; return a; }
  if (a.nodeType !== 1) return a;
  if (a.classList.contains('playing') && (a.classList.contains('video') || a.classList.contains('mo-video'))) return a;   // 正在播放的视频别动
  const ba = b.attributes;
  for (let i = 0; i < ba.length; i++) {
    const n = ba[i].name, v = ba[i].value, o = a.getAttribute(n);
    if (o === v) continue;
    if (n === 'src' && a.nodeName === 'IMG' && (sameImgSrc(o, v) || (a.dataset.tf && v.replace(/\.t$/, '') === String(o || '').replace(/[?&]r=\d+$/, '')))) continue;   // 自动重试过（带 r=）/ 小图换成了原图：算同一张
    a.setAttribute(n, v);
  }
  const aa = Array.from(a.attributes);
  for (let i = 0; i < aa.length; i++) { const n = aa[i].name; if (!b.hasAttribute(n) && n !== 'data-rty' && n !== 'data-member' && n !== 'data-tf') a.removeAttribute(n); }
  let ac = a.firstChild, bc = b.firstChild;
  while (bc) {
    const nb = bc.nextSibling;
    if (!ac) a.appendChild(bc); else { const na = ac.nextSibling; morphEl(ac, bc); ac = na; }
    bc = nb;
  }
  while (ac) { const na = ac.nextSibling; a.removeChild(ac); ac = na; }
  return a;
}
function patchKids(box, items) {   // items: [{k: 唯一键, h: 这一项的 HTML（一个元素）}]
  const kids = Array.from(box.children);
  if (!kids.length || !kids.every(function (el) { return el._k; })) {   // 第一次画 / 里面是“加载中”之类的占位：直接整片写
    box.innerHTML = items.map(function (x) { return x.h; }).join('');
    const nk = box.children; for (let i = 0; i < nk.length && i < items.length; i++) { nk[i]._k = items[i].k; nk[i]._h = items[i].h; }
    return;
  }
  const old = new Map(); kids.forEach(function (el) { if (!old.has(el._k)) old.set(el._k, el); });
  const used = new Set();
  let ref = box.firstElementChild;
  items.forEach(function (it) {
    let el = old.get(it.k); if (el && used.has(el)) el = null;
    if (!el || el._h !== it.h) {
      _tpl.innerHTML = it.h; const nb = _tpl.content.firstElementChild;
      if (!nb) return;
      if (el && el.nodeName === nb.nodeName) el = morphEl(el, nb); else el = nb;
      el._k = it.k; el._h = it.h;
    }
    used.add(el);
    if (el === ref) ref = ref.nextElementSibling; else box.insertBefore(el, ref);
  });
  kids.forEach(function (el) { if (!used.has(el) && el.parentNode === box) el.remove(); });
}
function updateChatPinBar() {
  const bar = $('chat-pin-bar'), tx = $('chat-pin-text');
  if (!bar || !tx) return;
  const pid = computePinnedId(S.msgs);
  S._pinId = pid;
  if (!pid) { bar.classList.remove('show'); return; }
  const m = S.msgs.find(x => x.id === pid);
  if (!m) { bar.classList.remove('show'); return; }
  const who = m.from_acc === ME() ? '我' : peerName(m.from_acc);
  tx.textContent = who + '：' + (previewOf(m) || '[消息]').slice(0, 60);
  bar.classList.add('show');
}
function updateChatFailBar() {
  const bar = $('chat-fail-bar'), tx = $('chat-fail-text');
  if (!bar || !tx || !S.conv) { if (bar) bar.classList.remove('show'); return; }
  let cnt = 0;
  S.out.forEach(m => { if (m && m.conv === S.conv && m._st === 'failed' && !isCtrlMsg(m)) cnt++; });
  if (cnt > 0) { tx.textContent = '有 ' + cnt + ' 条消息发送失败'; bar.classList.add('show'); }
  else bar.classList.remove('show');
}
function updateJumpBottomUI() {
  const btn = $('chat-jump-bottom'), b = $('chat-messages');
  if (!btn || !b) return;
  const far = b.scrollHeight - b.scrollTop - b.clientHeight > 260;
  if (!far) { S._newBelow = 0; btn.classList.remove('show'); return; }
  btn.textContent = S._newBelow > 0 ? ('↓ ' + S._newBelow + ' 条新消息') : '↓ 回到底部';
  btn.classList.add('show');
}
function chatRender(stick) {
  const b = $('chat-messages');
  S._reacts = computeReactions(S.msgs);
  S._polls = computePolls(S.msgs);
  updateChatPinBar();
  try { P3Activity.refresh(); } catch (e) {}
  updateChatFailBar();
  const vis = S.msgs.filter(m => !isHidden(m) && !isCtrlMsg(m));
  if (!vis.length) {
    if (S._chatLoading) { b.innerHTML = '<div class="sk-row"><div class="sk-av"></div><div class="sk-lines"><div class="sk-line s"></div><div class="sk-line l"></div></div></div>'.repeat(3); S.rendered = 0; return; }
    if (!S._grpStarterDismissed) S._grpStarterDismissed = new Set();
    if (S.conv === SELF_KEY()) {
      b.innerHTML = '<div class="quiet-empty"><div class="qe-t">我的备忘</div><div class="qe-s">发给自己的文字、图片或文件会保存在这里，不触发系统提醒。</div></div>';
    } else if (isGroupKey(S.conv) && !S._grpStarterDismissed.has(S.conv)) {
      const _gid = gidOf(S.conv);
      b.innerHTML = '<div class="grp-starter-box" id="grp-starter-box"><div class="gs-top"><span>群聊已建好</span><button type="button" class="gs-close" id="gs-close" aria-label="关闭提示">×</button></div><p>可直接发送第一条消息，也可以先邀请成员或查看群资料。</p><div class="gs-acts"><button type="button" class="btn-soft" id="gs-info">邀请成员 / 群资料</button></div></div>';
      const _cl = $('gs-close'); if (_cl) _cl.onclick = () => { S._grpStarterDismissed.add(S.conv); chatRender(false); };
      const _gi = $('gs-info'); if (_gi) _gi.onclick = () => { grpInfo(_gid); };
    } else {
      b.innerHTML = '<div class="quiet-empty"><div class="qe-t">暂无消息</div><div class="qe-s">发送第一条消息开始对话。</div></div>';
    }
    S.rendered = 0;
    return;
  }
  const limit = Math.min(S.renderLimit || 200, vis.length);
  const shown = vis.slice(vis.length - limit);   // 只渲染最近 N 条，往上翻再扩，几百条也不卡
  const uIdx = (S._unreadSnap >= 5 && shown.length >= S._unreadSnap) ? (shown.length - S._unreadSnap) : -1;
  const msgById = new Map();
  for (let mi = 0; mi < S.msgs.length; mi++) msgById.set(S.msgs[mi].id, S.msgs[mi]);
  let prevDay = '';
  const items = [];
  shown.forEach(function (m, idx) {
    const day = new Date(m.created_at).toDateString();
    if (day !== prevDay) { prevDay = day; items.push({ k: 'd:' + day, h: '<div class="day-sep"><span>' + dayLabel(m.created_at) + '</span></div>' }); }
    if (idx === uIdx) items.push({ k: 'u:sep', h: '<div class="unread-sep" id="unread-sep">以下是新消息</div>' });
    items.push({ k: 'm:' + m.id, h: msgHTML(m, msgById) });
  });
  patchKids(b, items);
  S.rendered = shown.length;
  if (typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {}
  fillGlCards(b);
  setTimeout(function () { try { fillGlCards(b); } catch (e) {} }, 700);
  try { if (typeof P2Media !== 'undefined' && P2Media.hydrateContainer) P2Media.hydrateContainer(b); } catch (e) {}
  if (stick) { b.scrollTop = b.scrollHeight; S._newBelow = 0; }
  updateJumpBottomUI();
}
function chatAppend(m, force, skipGroup) {
  if (isHidden(m)) return;
  if (isCtrlMsg(m)) { chatRender(S.stick); return; }
  const b = $('chat-messages'), e = b.querySelector('.empty,.quiet-empty,.grp-starter-box'); if (e) e.remove();
  const h = msgHTML(m);
  b.insertAdjacentHTML('beforeend', h);
  const nel = b.lastElementChild; if (nel) { nel._k = 'm:' + m.id; nel._h = h; nel.classList.add('new'); }   // 只有新来的这条弹一下
  if (!skipGroup && typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {}
  fillGlCards(b);
  setTimeout(function () { try { fillGlCards(b); } catch (e) {} }, 700);
  if (force || S.stick) { b.scrollTop = b.scrollHeight; S._newBelow = 0; }
  else if (m.from_acc !== ME()) { S._newBelow = (S._newBelow || 0) + 1; }
  updateJumpBottomUI();
  updateChatFailBar();
}
function msgElOf(id) { return $('chat-messages').querySelector('.msg[data-id="' + id + '"]'); }
function chatReplace(m) {
  if (isHidden(m)) return;
  const el = msgElOf(m.id);
  if (!el) { chatRender(S.stick); return; }
  const h = msgHTML(m); if (el._h === h) return;
  _tpl.innerHTML = h; const nb = _tpl.content.firstElementChild; if (!nb) return;
  const ne = morphEl(el, nb); ne._k = 'm:' + m.id; ne._h = h;   // 就地改，不整条换掉（图片不重新加载）
  if (typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {}
}
function patchMsg(id, p) {
  const i = S.msgs.findIndex(x => x.id === id); if (i < 0) return null;
  const m = S.msgs[i];
  Object.assign(m, p);
  chatReplace(m); return m;
}
/* S.msgs[i] 的时间变了或是新来的：如果位置不对，只把这一条挪到正确位置（以前会整页重画，聊天里图片视频多时很卡） */
function compareMessages(a, b) {
  const ms = ts(a) - ts(b);
  if (ms) return ms;
  // PostgreSQL timestamps may differ within the same JavaScript millisecond.
  const fraction = m => ((/\.(\d+)/.exec(m.created_at) || [])[1] || '').padEnd(6, '0');
  const order = fraction(a).localeCompare(fraction(b));
  return order || a.id.localeCompare(b.id);
}
function placeMsg(i) {
  const m = S.msgs[i]; if (!m) return false; let j = i;
  while (j > 0 && compareMessages(S.msgs[j - 1], m) > 0) j--;
  if (j === i) while (j < S.msgs.length - 1 && compareMessages(S.msgs[j + 1], m) < 0) j++;
  if (j === i) return false;
  S.msgs.splice(i, 1); S.msgs.splice(j, 0, m);
  const el = msgElOf(m.id); if (!el) return false;
  let next = null; for (let k = j + 1; k < S.msgs.length && !next; k++) next = msgElOf(S.msgs[k].id);
  const box = $('chat-messages'); if (next) box.insertBefore(el, next); else box.appendChild(el);
  if (typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {}
  return true;
}
function isStaleMessage(current, next) {
  return !current._st && (
    (current.type === 'recalled' && next.type !== 'recalled') ||
    (next.type !== 'recalled' && Date.parse(current.edited_at) > (Date.parse(next.edited_at) || 0))
  );
}
function upsertMsg(m) {
  m = redactRecalled(m);
  const i = S.msgs.findIndex(x => x.id === m.id);
  if (i > -1) {
    const o = S.msgs[i];
    if (o._rx && m.created_at && !m._rx) { addSkew(Date.parse(m.created_at) - o._rx); delete o._rx; }
    if (isStaleMessage(o, m)) return;
    if (o.type === m.type && o.body === m.body && o.dur === m.dur && o.edited_at === m.edited_at && o.cover === m.cover && !o._st) { if (o.created_at !== m.created_at) { o.created_at = m.created_at; placeMsg(i); } return; }
    S.msgs[i] = Object.assign({}, m); delete S.msgs[i]._rx; if (S.out.has(m.id)) { removePending(m.id); saveOutQueue(); updateChatFailBar(); sched('list'); } chatReplace(S.msgs[i]); placeMsg(i); if (m.id === S._pinId) updateChatPinBar(); saveMsgsSoon(); return;
  }
  S.msgs.push(m); chatAppend(m, false, true); if (!placeMsg(S.msgs.length - 1) && typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {}
  saveMsgsSoon();
}

/* ---- 收到消息 ---- */
const AT_KEY = () => 'ch2at:' + (S.uid || 'anon');
function atMeMap() { if (!S.atMe) { try { S.atMe = LS.get(AT_KEY(), {}) || {}; } catch (e) { S.atMe = {}; } } return S.atMe; }
function setAtMe(key, on) { const m = atMeMap(); if (on) m[key] = 1; else delete m[key]; try { LS.set(AT_KEY(), m); } catch (e) {} }
function atMeOf(key) { return !!atMeMap()[key]; }
const AT_CHK = {};
async function checkConvMention(key) {
  if (!sb || !isGroupKey(key)) return;
  const gen = accountGeneration, me = ME(), c = S.convs.find(function (x) { return x && x.convKey === key; }), since = c && c.last_read_ts;
  try {
    let q = sb.from('messages').select('from_acc,mentions').eq('conv_key', key).neq('from_acc', me);
    if (since) q = q.gt('created_at', since);
    const r = await q.order('created_at', { ascending: false }).limit(20);
    if (gen !== accountGeneration || readingChat(key)) return;
    const hit = (r && r.data || []).some(function (m) { return m && Array.isArray(m.mentions) && m.mentions.some(function (x) { return x && (x.acc === me || x.acc === '@all'); }); });
    if (hit && !atMeOf(key)) { setAtMe(key, true); if (!isMuted(key) && !nightOnAt(new Date())) SFX.at(); sched('list'); }
  } catch (e) {}
}
// 跨重启通知与群游标去重账本（按账号隔离存于 ch2nstate:<uid>）：
// 防止冷启动/刷新/重连反复提醒同一条群/私聊消息，同时绝不误吞同毫秒不同 ID 的新消息，也不破坏未读计数
const NSTATE = (() => {
  const MAX_SEEN = 600, MAX_AT_TS = 40;
  let loadedUid = '', data = null, seenSet = new Set();

  function keyOf(uid) { return 'ch2nstate:' + (uid || ''); }
  function empty() { return { seen: [], grp: {}, notif: {} }; }

  function ensure() {
    const uid = S.uid || '';
    if (!uid) return empty();
    if (loadedUid === uid && data) return data;
    loadedUid = uid;
    const raw = LS.get(keyOf(uid), null);
    if (raw && typeof raw === 'object') {
      data = {
        seen: Array.isArray(raw.seen) ? raw.seen.slice(-MAX_SEEN) : [],
        grp: (raw.grp && typeof raw.grp === 'object') ? raw.grp : {},
        notif: (raw.notif && typeof raw.notif === 'object') ? raw.notif : {}
      };
    } else {
      data = empty();
    }
    seenSet = new Set(data.seen);
    return data;
  }

  function save() {
    if (!loadedUid || !data) return;
    try { LS.set(keyOf(loadedUid), data); } catch (e) {}
  }

  function resetMemory() {
    loadedUid = ''; data = null; seenSet = new Set();
  }

  function hasSeenId(id) {
    if (!id) return false;
    ensure();
    return seenSet.has(id);
  }

  function markSeenId(id) {
    if (!id) return;
    const d = ensure();
    if (seenSet.has(id)) return;
    seenSet.add(id);
    d.seen.push(id);
    if (d.seen.length > MAX_SEEN) {
      d.seen = d.seen.slice(-MAX_SEEN);
      seenSet = new Set(d.seen);
    }
    save();
  }

  function getGrpCursor(convKey) {
    const d = ensure();
    const rec = d.grp[convKey];
    if (!rec || typeof rec !== 'object') return null;
    return { ts: Number(rec.ts) || 0, ids: Array.isArray(rec.ids) ? rec.ids : [] };
  }

  function advanceGrpCursor(convKey, ts, id) {
    if (!convKey || !ts) return;
    const d = ensure();
    const rec = d.grp[convKey];
    if (!rec || ts > (Number(rec.ts) || 0)) {
      d.grp[convKey] = { ts, ids: id ? [id] : [] };
      save();
    } else if (ts === Number(rec.ts) && id) {
      if (!Array.isArray(rec.ids)) rec.ids = [];
      if (!rec.ids.includes(id)) {
        rec.ids.push(id);
        if (rec.ids.length > MAX_AT_TS) rec.ids = rec.ids.slice(-MAX_AT_TS);
        save();
      }
    }
  }

  function getGrpScan(convKey) {
    const d = ensure();
    const v = d.scan && d.scan[convKey];
    return Number(v) || 0;
  }

  function advanceGrpScan(convKey, ts) {
    if (!convKey || !ts) return;
    const d = ensure();
    if (!d.scan || typeof d.scan !== 'object') d.scan = {};
    if (ts > (Number(d.scan[convKey]) || 0)) {
      d.scan[convKey] = ts;
      save();
    }
  }

  function clearGrpCursor(convKey) {
    const d = ensure();
    let changed = false;
    if (d.grp && d.grp[convKey]) { delete d.grp[convKey]; changed = true; }
    if (d.scan && d.scan[convKey]) { delete d.scan[convKey]; changed = true; }
    if (changed) save();
  }

  function isAlreadyRead(convKey, ts) {
    if (!convKey || !ts) return false;
    const c = convOf(convKey);
    const lrt = c && c.last_read_ts ? (Date.parse(c.last_read_ts) || 0) : 0;
    return lrt > 0 && ts <= lrt;
  }

  function hasNotified(id, convKey, ts) {
    if (!id) return false;
    const d = ensure();
    if (seenSet.has(id)) return true;
    if (isAlreadyRead(convKey, ts)) return true;
    const rec = convKey && d.notif[convKey];
    if (rec && ts && ts === Number(rec.ts) && Array.isArray(rec.ids) && rec.ids.includes(id)) return true;
    return false;
  }

  function markNotified(id, convKey, ts) {
    if (!id) return;
    const d = ensure();
    if (!seenSet.has(id)) {
      seenSet.add(id);
      d.seen.push(id);
      if (d.seen.length > MAX_SEEN) {
        d.seen = d.seen.slice(-MAX_SEEN);
        seenSet = new Set(d.seen);
      }
    }
    if (convKey && ts) {
      const rec = d.notif[convKey];
      if (!rec || ts > (Number(rec.ts) || 0)) {
        d.notif[convKey] = { ts, ids: [id] };
      } else if (ts === Number(rec.ts)) {
        if (!Array.isArray(rec.ids)) rec.ids = [];
        if (!rec.ids.includes(id)) {
          rec.ids.push(id);
          if (rec.ids.length > MAX_AT_TS) rec.ids = rec.ids.slice(-MAX_AT_TS);
        }
      }
    }
    save();
  }

  return { ensure, resetMemory, hasSeenId, markSeenId, getGrpCursor, advanceGrpCursor, getGrpScan, advanceGrpScan, clearGrpCursor, isAlreadyRead, hasNotified, markNotified };
})();

function onIncoming(m, noInc, opts) {
  m = redactRecalled(m);
  const first = !S.seen.has(m.id); S.seen.add(m.id);
  if (isCtrlMsg(m)) { if (S.conv === m.conv) upsertMsg(m); return; }
  if (S.seen.size > 800) S.seen = new Set(Array.from(S.seen).slice(-400));
  const open = S.conv === m.conv;
  const msgTs = Date.parse(m.created_at) || 0;
  const alreadyRead = NSTATE.isAlreadyRead(m.conv, msgTs);
  const alreadyNotified = !!(opts && opts.silent) || NSTATE.hasNotified(m.id, m.conv, msgTs);
  const at = first && !alreadyRead && isGroupKey(m.conv) && mentionsOf(m).some(function (x) { return x.acc === ME() || x.acc === '@all'; });
  if (at && !readingChat(m.conv)) setAtMe(m.conv, true);   // 被 @ 了：会话列表标“有人@你”（免打扰也标，但不出声）
  if (open && m.from_acc === S.peer) { S.typingUntil = 0; sched('title'); }
  if (first && !alreadyNotified && m.type !== 'call' && !isMuted(m.conv) && !nightOnAt(new Date())) { try { const _t = now(), _burst = _t - (S.lastIncAt || 0) < 1500; S.lastIncAt = _t; if (!_burst) SFX.recv(open); } catch (e) {} if (document.hidden) flashTitle(); if ((!open || document.hidden) && m.type !== 'recalled') noteIncoming(m); }
  if (first && m.type !== 'call') NSTATE.markNotified(m.id, m.conv, msgTs);
  if (open) {
    upsertMsg(m);
    if (first && readingChat(m.conv)) markReadSoon(m.conv);
    m = S.msgs.find(x => x.id === m.id) || m;
  }
  touchConv(m.conv, previewOf(m), m.created_at, !noInc && first && !alreadyNotified && !readingChat(m.conv) && m.type !== 'call');
  if (!S.profiles[m.from_acc]) fetchProfile(m.from_acc);
}
function hideMsgPreview() { try { return !!LS.get('ch2hideBanner', false) || (typeof pushSt === 'function' && pushSt().pv === false); } catch (e) { return !!LS.get('ch2hideBanner', false); } }
let msgBannerT = 0;
function inAppBanner(m) {
  try {
    const el = $('msg-banner'); if (!el || !m) return;
    const who = m.from_acc === ME() ? '我' : (m.conv && isGroupKey(m.conv) ? (grpName(m.conv) || '群聊') + ' · ' + peerName(m.from_acc) : peerName(m.from_acc));
    const txt = hideMsgPreview() ? '发来一条新消息' : (previewOf(m) || '');
    const pf = S.profiles[m.from_acc] || {};
    const av = avatarHTML(who, pf.avatar_url, false, m.from_acc || '');
    el.innerHTML = '<span class="mb-av">' + av + '</span><b>' + esc(who) + '</b><span>' + esc(txt) + '</span>';
    el.classList.add('on');
    clearTimeout(msgBannerT);
    msgBannerT = setTimeout(function () { el.classList.remove('on'); }, 3800);
    el.onclick = function () {
      el.classList.remove('on'); clearTimeout(msgBannerT);
      if (m.conv) { try { openConv(m.conv); } catch (e) {} }
    };
  } catch (e) {}
}
function onDbMsg(row, kind) {
  if (kind === 'upd' && row && row.edited_at && row.type === 'text' && row.from_acc !== ME()) { onEditedRow(row); return; }   // 对方改了消息：实时到达就提示
  const m = confirmedMessage(row);
  if (kind === 'ins') {
    if (m.from_acc !== ME()) onIncoming(m);
    else if (S.conv === m.conv && !S.out.has(m.id)) upsertMsg(m);
  }
  else if (S.conv === m.conv) upsertMsg(m);
}
async function readBroadcastMessage(p) {
  if (!p || typeof p.id !== 'string' || !S.friends.includes(p.from)) return null;
  const me = ME(), generation = accountGeneration;
  if (p.conv !== convKeyOf(p.from, me)) return null;
  const { data, error } = await sb.from('messages').select('*').eq('id', p.id).maybeSingle();
  if (generation !== accountGeneration || error || !data) return null;
  if (String(data.id) !== p.id || data.from_acc !== p.from || data.to_acc !== me || data.conv_key !== p.conv) return null;
  return confirmedMessage(data);
}
async function onFastMsg(p) {
  const generation = accountGeneration;
  if (!p || p.to !== ME()) return;
  try {
    const m = await readBroadcastMessage(p);
    if (generation === accountGeneration && m) onIncoming(m);
  } catch (e) { logErr('fast', e); }
}
async function onFastRecall(p) {
  const generation = accountGeneration;
  try {
    const m = await readBroadcastMessage(p);
    if (generation !== accountGeneration || !m || m.type !== 'recalled') return;
    S.seen.add(m.id);
    if (S.conv === m.conv) upsertMsg(m);
    touchConv(m.conv, previewOf(m), m.created_at, false);
  } catch (e) { logErr('fast-r', e); }
}

/* ---- 发送 ---- */
async function bcast(topic, event, payload, keep) {
  if (!S.token) return false;
  try {
    const r = await fetch(API_URL + '/realtime/v1/api/broadcast', {
      method: 'POST', keepalive: !!keep,
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: 'Bearer ' + S.token },
      body: JSON.stringify({ messages: [{ topic, event, payload, private: true }] })
    });
    if (!r.ok) { logErr('bcast', event + ' HTTP ' + r.status); return false; }
    return true;
  } catch (e) { logErr('bcast', e); return false; }
}
function newMsg(type, body, dur, extra) {
  return Object.assign({ id: uuid(), conv: S.conv, from_acc: ME(), to_acc: S.peer, type, body, dur: dur || null, created_at: stampAfterClr(S.conv), _st: 'sending' }, extra || {});
}
function addLocal(m) {
  S.out.set(m.id, m); S.msgs.push(m); chatAppend(m, true);
  touchConv(m.conv, previewOf(m), m.created_at, false);
  deliver(m); SFX.send();
}
async function makeThumb(file) {   // 聊天/朋友圈里显示用的小图（长边 720）：原图照样上传，点开大图看的还是原图
  try {
    if (!window.createImageBitmap) return null;
    let bmp; try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { bmp = await createImageBitmap(file); }
    const w = bmp.width, h = bmp.height, r = Math.min(1, 720 / Math.max(w, h));
    if (!w || !h || (r >= 1 && file.size < 150 * 1024)) { if (bmp.close) bmp.close(); return null; }
    const cw = Math.max(1, Math.round(w * r)), ch = Math.max(1, Math.round(h * r));
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch); ctx.drawImage(bmp, 0, 0, cw, ch); if (bmp.close) bmp.close();
    const b = await new Promise(function (res) { cv.toBlob(res, 'image/jpeg', 0.72); });
    return b && b.size < file.size * 0.8 ? b : null;
  } catch (e) { return null; }
}
const IMGBAD = {};   // 加载失败过的图片：{ 地址: { gone: 是否确认被删, at: 时间 } }，重画时直接显示占位，不反复去拉
function normalizeMimeAlias(type) {
  const raw = String(type || '').toLowerCase().split(';')[0].trim();
  const aliases = {
    'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg', 'image/x-png': 'image/png',
    'video/x-m4v': 'video/mp4', 'video/mp4v-es': 'video/mp4',
    'audio/mp3': 'audio/mpeg', 'audio/x-mpeg': 'audio/mpeg', 'audio/x-wav': 'audio/wav',
    'audio/wave': 'audio/wav', 'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4'
  };
  return aliases[raw] || raw;
}
function uploadContentType(type) {
  const ct = normalizeMimeAlias(type);
  if (/^(audio|video)\/[\w.+-]+$/.test(ct)) return ct;
  if (/^image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff|x-icon|vnd\.microsoft\.icon|svg\+xml)$/.test(ct)) return ct;
  if (ct === 'text/plain' || ct === 'application/pdf') return ct;
  return 'application/octet-stream';
}
function isImageFile(f) {
  if (!f) return false;
  const t = String(f.type || '').toLowerCase().trim();
  if (/^image\//.test(t)) return true;
  if (!t || t === 'application/octet-stream') return /\.(?:jpe?g|png|gif|webp|avif|heic|heif|bmp|tiff?|ico|svg)$/i.test(String(f.name || ''));
  return false;
}
function isVideoFile(f) {
  if (!f) return false;
  const t = String(f.type || '').toLowerCase().trim();
  if (/^video\//.test(t)) return true;
  if (!t || t === 'application/octet-stream') return /\.(?:mp4|mov|m4v|webm|3gp|mkv|avi)$/i.test(String(f.name || ''));
  return false;
}
function inferMediaMime(f, fallback) {
  const t = normalizeMimeAlias(f && f.type);
  if (t && t !== 'application/octet-stream') return uploadContentType(t);
  const name = String((f && f.name) || '').toLowerCase();
  const extMap = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
    '.webp': 'image/webp', '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif',
    '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.3gp': 'video/3gpp', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg', '.aac': 'audio/aac', '.flac': 'audio/flac', '.opus': 'audio/ogg',
    '.pdf': 'application/pdf', '.txt': 'text/plain'
  };
  const m = /(\.[a-z0-9]{2,5})$/.exec(name);
  if (m && extMap[m[1]]) return uploadContentType(extMap[m[1]]);
  return uploadContentType(fallback || 'application/octet-stream');
}
function isInvalidCredErr(err) {
  if (!err || isNetErr(err)) return false;
  const st = Number(err.status || 0);
  if (st === 429 || st >= 500) return false;
  const code = String(err.code || '').toLowerCase();
  if (code === 'invalid_credentials') return true;
  const msg = String(err.message || err.error_description || '').toLowerCase();
  if (/email not confirmed|banned|disabled|rate|too many|limit|timeout|unavailable|service|internal|bad gateway|network/.test(msg)) return false;
  return /invalid login credentials|invalid_credentials|invalid email or password/.test(msg);
}
function extForMime(ct, filename, fallbackExt) {
  const map = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/avif': 'avif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/bmp': 'bmp',
    'image/tiff': 'tiff', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp',
    'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi',
    'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg',
    'audio/webm': 'webm', 'audio/aac': 'aac', 'audio/flac': 'flac',
    'application/pdf': 'pdf', 'text/plain': 'txt'
  };
  const key = normalizeMimeAlias(ct);
  if (map[key]) return map[key];
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(filename || ''));
  if (m) return m[1].toLowerCase();
  return fallbackExt || 'bin';
}
function prepareMediaUpload(fileOrBlob, opts) {
  const o = opts || {};
  const rawName = String((fileOrBlob && fileOrBlob.name) || '');
  const rawType = normalizeMimeAlias(fileOrBlob && fileOrBlob.type);
  let ct = inferMediaMime(fileOrBlob, o.fallbackMime || 'application/octet-stream');
  if (o.safeDoc && (/html|xml|javascript|ecmascript|svg/i.test(rawType) || /html|xml|javascript|ecmascript|svg/i.test(ct) || /\.(?:html?|xhtml|xml|m?js|cjs|svg)$/i.test(rawName))) {
    ct = 'text/plain';
  }
  const nameExt = (rawName.match(/\.([a-z0-9]{1,6})$/i) || [])[1];
  const ext = o.safeDoc
    ? (nameExt ? nameExt.toLowerCase() : extForMime(ct, rawName, o.fallbackExt || 'bin'))
    : extForMime(ct, rawName, o.fallbackExt || 'bin');
  return { contentType: ct, ext };
}
function storageKeyFromUrl(url) {
  try {
    const m = url && /\/chat-media\/([^?#]+)/.exec(String(url));
    return m ? decodeURIComponent(m[1]) : '';
  } catch (e) { return ''; }
}
const storagePathOwners = new Map();
let storageOpSeq = 0;
function claimStoragePath(path) {
  const opId = ++storageOpSeq;
  const cur = storagePathOwners.get(path);
  if (!cur || cur.state !== 'committed') storagePathOwners.set(path, { opId, state: 'inflight' });
  return opId;
}
function commitStoragePath(path, opId) {
  if (!path) return;
  storagePathOwners.set(path, { opId: opId || ++storageOpSeq, state: 'committed' });
}
function releaseStoragePathIfUncommitted(path, opId) {
  if (!path) return false;
  const cur = storagePathOwners.get(path);
  if (cur && (cur.state === 'committed' || (opId != null && cur.opId !== opId))) return false;
  if (cur && (opId == null || cur.opId === opId)) storagePathOwners.delete(path);
  removeStoragePathSilent(path);
  return true;
}
function newOpId() {
  try { if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID(); } catch (e) {}
  return 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10) + '_' + Math.random().toString(36).slice(2, 6);
}
function removeStoragePathSilent(path) {
  try {
    if (!path || !sb || !sb.storage) return;
    sb.storage.from('chat-media').remove([path]).catch(function () {});
  } catch (e) {}
}
async function withTimeout(fn, ms, errMsg) {
  let tm = 0;
  try {
    return await Promise.race([
      (typeof fn === 'function' ? Promise.resolve().then(fn) : Promise.resolve(fn)),
      new Promise((_, rej) => { tm = setTimeout(() => rej(new Error(errMsg || '请求超时，请检查网络后重试')), ms); })
    ]);
  } finally {
    if (tm) clearTimeout(tm);
  }
}
async function verifyUploadedSize(path, expectedSize) {
  try {
    if (!sb || !sb.storage || typeof fetch !== 'function') return false;
    const store = sb.storage.from('chat-media');
    const pub = store && store.getPublicUrl ? store.getPublicUrl(path) : null;
    const url = pub && pub.data && pub.data.publicUrl;
    if (!url) return false;
    const r = await withTimeout(() => fetch(typeof disp === 'function' ? disp(canon(url)) : url, { method: 'HEAD', cache: 'no-store' }), 8000, 'HEAD timeout');
    if (!r || !r.ok) return false;
    const cl = r.headers && r.headers.get && r.headers.get('content-length');
    if (cl == null || cl === '') return false;
    return Number(cl) === Number(expectedSize);
  } catch (e) { return false; }
}
async function storageUploadWithTimeout(path, blob, opts, timeoutMs, ctrl) {
  if (!sb || !sb.storage) return { data: null, error: new Error('尚未连接服务器，请稍候重试'), ambiguous: false, cancelled: false };
  const ms = timeoutMs || 45000;
  const expectedSize = blob && typeof blob.size === 'number' ? blob.size : -1;
  const isActive = () => !ctrl || typeof ctrl.isActive !== 'function' || !!ctrl.isActive();
  const opId = claimStoragePath(path);
  let lastErr = null, ambiguous = false, settled = false, accepted = false, lateCleaned = false;
  const cleanupOnce = () => { if (!lateCleaned) { lateCleaned = true; releaseStoragePathIfUncommitted(path, opId); } };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isActive()) { settled = true; return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
    let ut = 0;
    const uploadPromise = Promise.resolve().then(() => sb.storage.from('chat-media').upload(path, blob, opts));
    uploadPromise.then(function (lateRes) {
      if ((settled && !accepted) || !isActive()) {
        if (lateRes && !lateRes.error) cleanupOnce();
      }
    }, function () {});
    try {
      const res = await Promise.race([
        uploadPromise,
        new Promise((_, rej) => { ut = setTimeout(() => rej(new Error('上传超时，请检查网络后重试')), ms); })
      ]);
      if (res && res.error) {
        if (attempt > 0 && /already exists|duplicate/i.test(String(res.error.message || ''))) {
          if (!isActive()) { settled = true; cleanupOnce(); return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
          if (expectedSize >= 0 && await verifyUploadedSize(path, expectedSize)) {
            if (!isActive()) { settled = true; cleanupOnce(); return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
            accepted = true; settled = true; commitStoragePath(path, opId);
            return { data: { path }, error: null, ambiguous: false, cancelled: false };
          }
          settled = true;
          return { data: null, error: new Error('上传结果不确定，请重试'), ambiguous: true, cancelled: false };
        }
        throw res.error;
      }
      if (!isActive()) {
        settled = true;
        cleanupOnce();
        return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true };
      }
      accepted = true; settled = true; commitStoragePath(path, opId);
      return Object.assign({ ambiguous: false, cancelled: false }, res || { data: { path }, error: null });
    } catch (e) {
      if (attempt > 0 && /already exists|duplicate/i.test(String((e && e.message) || ''))) {
        if (!isActive()) { settled = true; cleanupOnce(); return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
        if (expectedSize >= 0 && await verifyUploadedSize(path, expectedSize)) {
          if (!isActive()) { settled = true; cleanupOnce(); return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
          accepted = true; settled = true; commitStoragePath(path, opId);
          return { data: { path }, error: null, ambiguous: false, cancelled: false };
        }
        settled = true;
        return { data: null, error: new Error('上传结果不确定，请重试'), ambiguous: true, cancelled: false };
      }
      lastErr = e;
      const retryable = isNetErr(e) || /超时|timeout|aborted|load failed|failed to fetch/i.test(String((e && e.message) || ''));
      if (retryable) ambiguous = true;
      if (attempt === 0 && retryable) {
        await new Promise(r => setTimeout(r, 800));
        if (!isActive()) { settled = true; return { data: null, error: new Error('操作已取消'), ambiguous: false, cancelled: true }; }
        continue;
      }
      settled = true;
      return { data: null, error: lastErr, ambiguous, cancelled: false };
    } finally {
      if (ut) clearTimeout(ut);
    }
  }
  settled = true;
  return { data: null, error: lastErr || new Error('上传失败，请重试'), ambiguous, cancelled: false };
}
const uncertainUploads = new WeakMap();
async function upload(blob, ext, ct, pre, fixed, onPct) {
  ct = uploadContentType(ct);
  const path = fixed || ME() + '/' + (pre || '') + now() + '_' + Math.random().toString(36).slice(2, 7) + '.' + ext;
  const generation = accountGeneration;
  const opId = claimStoragePath(path);
  const store = sb.storage.from('chat-media');
  const url = canon(store.getPublicUrl(path).data.publicUrl);
  if (fixed && uncertainUploads.get(blob) === path) {
    try {
      const found = await fetch(disp(url), { method: 'HEAD', cache: 'no-store' });
      if (generation !== accountGeneration) throw new Error('账号已切换');
      if (found.ok && Number(found.headers.get('content-length')) === blob.size) {
        uncertainUploads.delete(blob); commitStoragePath(path, opId); return url;
      }
    } catch (e) { if (generation !== accountGeneration) throw e; }
  }
  let token;
  if (onPct && typeof XMLHttpRequest !== 'undefined' && typeof FormData !== 'undefined') {
    const session = await sb.auth.getSession();
    token = session.data && session.data.session && session.data.session.access_token;
  }
  if (generation !== accountGeneration) throw new Error('账号已切换');
  try {
    if (token) {
      onPct(0); await xhrUpload(path, blob, ct, token, onPct);
      if (generation !== accountGeneration) { releaseStoragePathIfUncommitted(path, opId); throw new Error('账号已切换'); }
    } else {
      let ut = 0, timedOut = false;
      const upP = Promise.resolve().then(() => store.upload(path, blob, { contentType: ct, cacheControl: '31536000' }));
      upP.then(function (lateRes) {
        if (!lateRes || lateRes.error) return;
        // 固定路径用于可重试外发附件：超时后由后续重试接管，绝不误删已被重试占用或已提交的文件
        if (generation !== accountGeneration || (!fixed && timedOut)) {
          releaseStoragePathIfUncommitted(path, opId);
        }
      }, function () {});
      const result = await Promise.race([
        upP.finally(() => clearTimeout(ut)),
        new Promise((_, rej) => { ut = setTimeout(() => { timedOut = true; rej(new Error('上传超时，请检查网络后重试')); }, Number(window.__UPLOAD_TIMEOUT_MS) || 30000); })
      ]);
      if (generation !== accountGeneration) { if (result && !result.error) releaseStoragePathIfUncommitted(path, opId); throw new Error('账号已切换'); }
      if (result.error) throw result.error;
    }
  } catch (e) {
    if (fixed && /already exists|duplicate/i.test(String(e.message || ''))) {
      const okSize = await verifyUploadedSize(path, blob && blob.size);
      if (!okSize) { uncertainUploads.set(blob, path); throw e; }
    } else {
      if (fixed) uncertainUploads.set(blob, path);
      throw e;
    }
  }
  uncertainUploads.delete(blob);
  commitStoragePath(path, opId);
  return url;
}
const writeTurns = new Map();
async function writeMessage(row) {
  const controller = new AbortController();
  let query = sb.from('messages').insert(row).select('*').single();
  if (query.abortSignal) query = query.abortSignal(controller.signal);
  let timer;
  try {
    return await Promise.race([query, new Promise((resolve,reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('发送超时')); }, 15000);
    })]);
  } finally { clearTimeout(timer); }
}
const OUTBOX_MAX_CONCURRENT = 3;
const OUTBOX_MAX_AUTO_TRIES = 6;
const cancelledOutIds = new Set();
async function deliver(m, silent) {
  const id = m.id, generation = accountGeneration;
  if (m.from_acc !== ME() || (typeof cancelledOutIds !== 'undefined' && cancelledOutIds.has(id)) || (typeof isHidden === 'function' && isHidden(m))) return;
  if (m._inFlight) return;   // 防止手动点重发与自动重试并发竞态
  m._inFlight = true;
  const tracked = S.out.get(id) === m;
  // 同一会话按点击发送的顺序串行入库（不同会话独立 lane 并行）；上传具备 30 秒停滞超时，避免永久死锁。
  const lane = S.uid + ':' + m.conv, previous = writeTurns.get(lane) || Promise.resolve();
  let release = null;
  const turn = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => turn);
  writeTurns.set(lane, tail);
  const active = () => generation === accountGeneration && (!tracked || S.out.get(id) === m);
  try {
    if (tracked) {
      if (m._blob) savePendingFile(m);
      saveOutQueue();
      if (m._savingFile) await m._savingFile;
      if (m._filePending && !m._blob) await restorePendingFile(m, S.uid);
      if (!active()) return;
    }
    if (m._blob) {
      const old = m.body, base = m.from_acc + '/' + id + '.' + m._ext;
      // 图片：同时传一张长边 720 的小图（文件名 = 原图 + “.t”），聊天里先显示小图，快很多；小图没传上也不影响发送
      const wantT = m.type === 'image' && !/gif|svg/i.test(m._ct || '') && m._blob.size > 120 * 1024;
      const pT = wantT ? makeThumb(m._blob).then(function (tb) { return tb && generation === accountGeneration ? upload(tb, 'jpg', 'image/jpeg', '', base + '.t').then(function () { return true; }) : false; }).catch(function (e) { logErr('thumb', e); return false; }) : Promise.resolve(false);
      const url = await upload(m._blob, m._ext, m._ct, '', base, m._blob.size > 300 * 1024 ? f => upPct(m, f) : null);
      const hasT = await pT;
      if (!active()) { try { if (m._pu) URL.revokeObjectURL(m._pu); URL.revokeObjectURL(m._fm ? (parseFile(old) || {}).u : old); } catch (e) {} return; }
      setTimeout(() => { if (generation === accountGeneration) checkStorage(); }, 1500);
      const frag = m.type === 'image' ? [m._w && m._h ? 'w=' + m._w + '&h=' + m._h : '', hasT ? 't=1' : ''].filter(Boolean).join('&') : '';
      const nb = m._fm ? JSON.stringify({ u: url, n: m._fm.n, s: m._fm.s }) : (frag ? url + '#' + frag : url);
      if (m._poster) {   // 视频封面：和视频同名加 .jpg，传不上也不影响视频本身
        const vp = /\/chat-media\/([^?#]+)/.exec(url);
        if (vp) { try { await upload(m._poster, 'jpg', 'image/jpeg', '', decodeURIComponent(vp[1]) + '.jpg'); } catch (x) { logErr('poster', x); } }
        m._poster = null;
      }
      if (!active()) { try { if (m._pu) URL.revokeObjectURL(m._pu); URL.revokeObjectURL(m._fm ? (parseFile(old) || {}).u : old); } catch (e) {} return; }
      if (m._filePending || m._fileSaved) { idbDel(pendingFileKey(S.uid, id)); m._fileSaved = false; }
      m.body = nb; m._blob = null; m._filePending = false;
      saveOutQueue();
      try { if (m._pu) URL.revokeObjectURL(m._pu); } catch (e) {}
      delete m._pu;
      patchMsg(id, { body: nb, _blob: undefined, _pu: undefined });
      try { URL.revokeObjectURL(m._fm ? (parseFile(old) || {}).u : old); } catch (e) {}
    }
    await previous;
    if (!active()) return;
    const gp = isGroupKey(m.conv);
    const fast = () => bcast('u:' + m.to_acc, 'm', { id: m.id, conv: m.conv, from: m.from_acc, to: m.to_acc });
    // 先写库、再广播：接收方收到广播会按 id 查库，广播太早会查不到
    const row = { id: m.id, conv_key: m.conv, from_acc: m.from_acc, to_acc: m.to_acc, type: m.type, body: m.body, dur: m.dur, mentions: m.mentions || null, cover: m.cover || null };
    const t0 = now();
    let { data, error } = await writeMessage(row);
    if (generation !== accountGeneration) return;
    if (error && (error.code === '23505' || (isNetErr(error) && (m._tries || 0) > 0))) {
      // 主键冲突或重试阶段遇响应丢失：先按客户端唯一 id 查库确认是否已落库，实现严格幂等不重复发消息
      try {
        const persisted = await sb.from('messages').select('*').eq('id', id)
          .eq('conv_key', m.conv).eq('from_acc', m.from_acc).eq('to_acc', m.to_acc).maybeSingle();
        if (generation !== accountGeneration) return;
        if (!persisted.error && persisted.data) { data = persisted.data; error = null; }
      } catch (x) {}
    }
    if (error) throw error;
    if (!data) throw new Error('服务器未返回发送结果');
    if (data && data.created_at && now() - t0 < 3000) addSkew(Date.parse(data.created_at) - (t0 + now()) / 2);
    if (!gp && S.token && m.type !== 'call' && !(S.rt && S.rt.db)) fast();   // 实时库连着就不走快通道，省一次广播+一次查询
    removePending(id); saveOutQueue(); delete m._blob; updateChatFailBar(); sched('list');
    const committed = rowToMsg(data), t = committed.created_at;
    if (S.conv === m.conv) upsertMsg(committed);
    if (!isCtrlMsg(committed)) touchConv(m.conv, previewOf(committed), t, false);
    if (!isCtrlMsg(committed) && m.from_acc === ME() && m.to_acc === ME()) {   // 我的备忘：服务端触发器不更新自己的会话预览，这里补一下
      try {
        const owner = m.from_acc, last = previewOf(committed);
        sb.from('conversations').update({ last_body: last, last_ts: t, unread: 0 })
          .eq('owner_acc', owner).eq('conv_key', m.conv).lte('last_ts', t).select('conv_key').then(function (r) {
          if (generation === accountGeneration && r && !r.error && Array.isArray(r.data) && !r.data.length) {
            sb.from('conversations').insert({ owner_acc: owner, conv_key: m.conv, peer_acc: owner, last_body: last, last_ts: t, unread: 0 }).then(function () {}, function () {});
          }
        }, function () {});
      } catch (e) {}
    }
    saveMsgsSoon();
    if (committed.type !== 'recalled') pushAfterSend(committed);
  } catch (e) {
    if (generation !== accountGeneration) return;
    if (tracked && S.out.get(id) !== m) return;   // 回包丢失期间已由同步行确认，或用户已取消。
    logErr('send', e);
    SFX.error();
    const em = String((e && (e.message || '')) || '') + ' ' + String((e && (e.statusCode || e.status)) || '');
    const noType = /invalid message type/i.test(em), tooBig = /maximum allowed size|exceeded|too large|413/i.test(em);
    if (noType && m.type !== 'recalled') S.v6 = false;
    if (m.type === 'recalled') { m._fatal = true; }
    const stCode = Number(e && (e.statusCode || e.status)) || 0;
    const pgCode = String((e && e.code) || '');
    const nonRetryable = pgCode === '42501' || pgCode === '23503' || pgCode === '22P02' || [400, 401, 403, 404, 422].includes(stCode) || noType || tooBig;
    m._st = 'failed'; if (nonRetryable) m._fatal = true; patchMsg(id, { _st: 'failed' }); saveOutQueue(); updateChatFailBar(); sched('list');
    m._nextRetry = now() + Math.min(60000, 3000 * Math.pow(2, Math.min(m._tries || 0, 5)));
    if (!silent || m._fatal) toast(m._filePending && m._fatal && !m._blob ? '本机未能保留待发附件，请重新选择文件' : pgCode === '42501' ? (isGroupKey(m.conv) ? '发送失败：你不在这个群里了' : '发送失败：对方不是你的好友') : noType ? '发送失败：' + NEED_V6 : tooBig ? '发送失败：文件超过当前大小限制，请选择较小的文件' : nonRetryable ? '发送失败（不可重试错误），请检查内容或重新登录' : '发送失败，网络恢复后会自动重发，也可点消息左边的 ! 重试');
  } finally {
    m._inFlight = false;
    if (release) release();
    if (tail) tail.then(() => { if (writeTurns.get(lane) === tail) writeTurns.delete(lane); });
    if (generation === accountGeneration && (typeof navigator === 'undefined' || navigator.onLine !== false) && typeof retryFailed === 'function') {
      setTimeout(() => { if (generation === accountGeneration) retryFailed(false); }, 80);
    }
  }
}
/* ---- @某人 ---- */
let pendingMentions = [];
let MENT = { open: false, start: -1 };
function takeMentions(body) {
  const t = String(body || '');
  const list = pendingMentions.filter(function (x) { return t.indexOf('@' + x.name) >= 0; });
  pendingMentions = [];
  const seen = {};
  return list.filter(function (x) { if (seen[x.acc]) return false; seen[x.acc] = 1; return true; });
}
function closeMention() { MENT.open = false; MENT.start = -1; const el = $('mention-pop'); if (el) el.classList.remove('show'); }
function mentionMembers() {
  const gid = S.conv && isGroupKey(S.conv) ? gidOf(S.conv) : '';
  if (!gid) return [];
  const list = (GRP.members[gid] || []).filter(function (m) { return m.account_id !== ME(); })
    .map(function (m) { return { acc: m.account_id, name: peerName(m.account_id) }; });
  const mine = (GRP.members[gid] || []).find(function (m) { return m.account_id === ME(); });
  const g = grpOf(S.conv);
  const canAll = (mine && (mine.role === 'owner' || mine.role === 'admin')) || (g && g.owner_acc === ME());
  if (canAll) list.unshift({ acc: '@all', name: '所有人' });
  return list;
}
function openMention(q) {
  const el = $('mention-pop'); if (!el) return;
  const items = mentionMembers().filter(function (x) { return !q || String(x.name).toLowerCase().indexOf(String(q).toLowerCase()) >= 0; });
  el.innerHTML = items.length ? items.slice(0, 30).map(function (x) {
    return '<button type="button" class="mp-item" data-acc="' + esc(x.acc) + '" data-name="' + esc(x.name) + '">' + avatarHTML(x.name, avatarOf(x.acc), false, x.acc) + '<span class="mp-name">' + esc(x.name) + '</span></button>';
  }).join('') : '<div class="mp-empty">没有匹配的成员</div>';
  el.classList.add('show');
  MENT.open = true;
}
function mentionInput() {
  const inp = $('chat-input'); if (!inp) return;
  if (!isGroupKey(S.conv)) { closeMention(); return; }
  const v = inp.value, pos = inp.selectionStart == null ? v.length : inp.selectionStart;
  const m = /@([^\s@]{0,12})$/.exec(v.slice(0, pos));
  if (!m) { closeMention(); return; }
  MENT.start = pos - m[0].length;
  const gid = gidOf(S.conv);
  if (!(GRP.members[gid] || []).length && (!GRP.membersAt[gid] || now() - GRP.membersAt[gid] >= 10000)) { grpMembers(gid).then(function (ms) { if (ms && ms.length && MENT.open && gidOf(S.conv) === gid) mentionInput(); }, function () {}); }
  openMention(m[1]);
}
function pickMention(acc, name) {
  const inp = $('chat-input'); if (!inp) return;
  const v = inp.value, pos = inp.selectionStart == null ? v.length : inp.selectionStart;
  const start = MENT.start >= 0 ? MENT.start : pos;
  inp.value = v.slice(0, start) + '@' + name + ' ' + v.slice(pos);
  const np = start + name.length + 2;
  try { inp.setSelectionRange(np, np); } catch (e) {}
  pendingMentions.push({ acc: acc, name: name });
  draftSave(S.conv, inp.value, true);
  closeMention(); try { inp.focus(); } catch (e) {}
}
function chatGrow() {
  const i = $('chat-input'); if (!i) return;
  i.style.height = 'auto';
  const minH = parseFloat(getComputedStyle(i).minHeight) || 44; i.style.height = Math.min(132, Math.max(minH, i.scrollHeight)) + 'px';
  if (document.activeElement === i) i.scrollTop = i.scrollHeight;   // 打字时始终看见刚输入的那行
}
function sendText() {
  const input = $('chat-input'), v = input.value.trim();
  if (!v || !S.conv) return;
  if (!canSendHere()) return;
  input.value = ''; draftSave(S.conv, '', true); lastTy = 0; hideSuggest();   // 发出消息后，对方的“正在输入”会被清掉；下次打字要立刻重新通知
  syncSendReady();
  requestAnimationFrame(chatGrow);
  let body = v.replace(/\u2063/g, '');
  if (body.length > TEXT_MAX - 80) { body = body.slice(0, TEXT_MAX - 80); toast('消息太长，已截到 2 万字'); }
  if (!body) return;
  const men = takeMentions(body);
  if (S.reply) { body = encQ(S.reply, body); clearReply(); }
  addLocal(newMsg('text', body, null, men.length ? { mentions: men } : null));
  closeMention();
}
function setReply(m) {
  S.reply = { id: m.id, snip: previewOf(m).slice(0, 40) };
  $('reply-text').textContent = (m.from_acc === ME() ? '我' : peerName(m.from_acc)) + '：' + S.reply.snip;
  $('reply-bar').classList.add('active'); $('chat-input').focus();
}
function clearReply() { S.reply = null; $('reply-bar').classList.remove('active'); }
let lastTy = 0;
function sendTyping() {
  if (!S.conv || !S.peer || S.peer === ME() || !S.token || isGroupKey(S.conv) || now() - lastTy < 3000) return;
  lastTy = now(); const p = { t: 'ty', from: ME(), conv: S.conv, sq: sqOf() };
  bcast('u:' + S.peer, 'ty', p); dbSignal(S.peer, p);
}
function onTyping(p) {
  if (!p || typeof p.from !== 'string' || !S.friends.includes(p.from) || p.conv !== convKeyOf(p.from, ME())) return;
  if (sigDup(p)) return;
  if (S.conv !== p.conv || S.peer !== p.from) return;
  if (now() - (S.lastTypingAt || 0) < 1500) return;   // 节流：伪造的连续“正在输入”不会反复刷新
  S.lastTypingAt = now();
  S.typingUntil = now() + 4500; renderChatTitle();
  setTimeout(() => { if (S.typingUntil <= now()) renderChatTitle(); }, 4600);
}
/* 已读回执 */
let lastAck = 0;
function sendReadAck(conv, force) {
  if (!conv || !S.token || document.hidden || isGroupKey(conv)) return;
  if (!force && now() - lastAck < 400) return; lastAck = now();
  const peer = peerOf(conv, ME());
  let t = 0; if (S.conv === conv) S.msgs.forEach(m => { if (m.from_acc === peer && !m._st) t = Math.max(t, ts(m)); });
  if (!t) return;
  bcast('u:' + peer, 'rd', { from: ME(), conv, ts: new Date(t).toISOString() });
}
function refreshReads() {
  if (!S.conv) return;
  $('chat-messages').querySelectorAll('.msg.mine').forEach(el => {
    const m = S.msgs.find(x => x.id === el.dataset.id); if (!m) return;
    const rd = isRead(m);
    const tEl = el.querySelector('.msg-time'); if (tEl) tEl.textContent = fmtTime(m.created_at) + (rd ? ' · 已读' : '');
    const hasMeta = !!(rd || m._st === 'sending' || m._st === 'failed' || (S._reacts && S._reacts.get(m.id) && S._reacts.get(m.id).size));
    el.classList.toggle('has-meta', hasMeta);
  });
}
function onReadAck(p) {
  if (!p || typeof p.from !== 'string' || !S.friends.includes(p.from) || p.conv !== convKeyOf(p.from, ME())) return;
  const t = Date.parse(p.ts); if (!(t > 0)) return;
  if (t <= peerReadOf(p.conv)) return;
  fetchPeerRead(p.conv);   // 不信任广播里的时间，以服务器 peer_read 为准，防止伪造已读
}
function onReadReq(p) {
  if (!p || typeof p.from !== 'string' || !S.friends.includes(p.from) || p.conv !== convKeyOf(p.from, ME())) return;
  if (S.conv === p.conv && !document.hidden) { sendReadAck(p.conv, true); return; }
  const c = convOf(p.conv);
  if (c && !(c.unread > 0) && c.last_ts && S.token) bcast('u:' + p.from, 'rd', { from: ME(), conv: p.conv, ts: c.last_ts });
}
/* 图片压缩：只有在“我 → 图片：压缩”时才用（默认发原图，画质优先）；压到长边 1600、JPEG 80%，能省一大半存储空间 */
function loadImgEl(file) {
  return new Promise(function (res, rej) {
    const u = URL.createObjectURL(file), im = new Image();
    im.onload = function () { URL.revokeObjectURL(u); res(im); };
    im.onerror = function (e) { URL.revokeObjectURL(u); rej(e); };
    im.src = u;
  });
}
async function compressImage(file) {
  const t = String((file && file.type) || '');
  if (!isImageFile(file) || /gif|svg/i.test(t) || /\.(?:gif|svg)$/i.test(String((file && file.name) || '')) || file.size < 250 * 1024) return file;
  try {
    let src, w, h;
    if (window.createImageBitmap) {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return createImageBitmap(file); });
      src = bmp; w = bmp.width; h = bmp.height;
    } else {
      const im = await loadImgEl(file);
      src = im; w = im.naturalWidth || im.width; h = im.naturalHeight || im.height;
    }
    if (!w || !h) return file;
    const max = 1600, r = Math.min(1, max / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * r)), ch = Math.max(1, Math.round(h * r));
    const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch); ctx.drawImage(src, 0, 0, cw, ch);
    if (src.close) { try { src.close(); } catch (e) {} }
    const blob = await new Promise(function (res) { cv.toBlob(res, 'image/jpeg', 0.8); });
    if (!blob || blob.size >= file.size * 0.92) return file;
    return new File([blob], String(file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch (e) { logErr('img-compress', e); return file; }
}
const imgOrig = () => { try { return LS.get('ch2imgq', 'orig') !== 'auto'; } catch (e) { return true; } };   // 默认发原图（画质优先）；“我”里可以改成压缩
/* ---- 发送前编辑图片：裁剪 / 画笔 / 文字 / 旋转（不依赖 ctx.filter，手机也能用） ---- */
const IE = { file: null, img: null, tool: 'crop', color: '#ff3b30', size: 10, sel: null, origin: null, drag: null, last: null, hist: [], resolve: null };
const IE_COLORS = ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#0a84ff', '#af52de', '#ffffff', '#111111'];
function imgEditOn() { try { return LS.get('ch2imgedit', true) !== false; } catch (e) { return true; } }

function ieCanvas() { return $('ie-canvas'); }
function ieOverlay() { return $('ie-overlay'); }
function ieWrap() { return $('ie-wrap'); }
function ieScale() { const cv = ieCanvas(), r = ieWrap().getBoundingClientRect(), w = r.width || 1; return cv.width / w; }

function iePushHist() {
  try {
    const cv = ieCanvas();
    IE.changeCount++;
    IE.hist.push(cv.toDataURL('image/png'));
    if (IE.hist.length > 4) IE.hist.shift();
  } catch (e) {}
}
function ieUndo() {
  const u = IE.hist.pop(); if (!u) { toast('没有可撤销的步骤'); return; }
  const session = IE.resolve;
  const im = new Image();
  im.onload = function () {
    if (!session || IE.resolve !== session) return;
    IE.changeCount--;
    const cv = ieCanvas(); cv.width = im.width; cv.height = im.height;
    cv.getContext('2d').drawImage(im, 0, 0);
    IE.sel = null; ieLayout();
  };
  im.src = u;
}
let ieHintT = 0;
function ieShowHint() {
  const h = $('ie-hint'); if (!h) return;
  if (!(IE.tool === 'crop' && !IE.sel)) { h.style.display = 'none'; return; }
  h.style.display = 'block';
  clearTimeout(ieHintT);
  ieHintT = setTimeout(function () { const x = $('ie-hint'); if (x) x.style.display = 'none'; }, 2600);
}
function ieLayout() {
  const cv = ieCanvas(), ov = ieOverlay(), wrap = ieWrap(); if (!cv || !ov || !wrap) return;
  const r = wrap.getBoundingClientRect(), w = r.width || 0, h = r.height || 0;
  if (!w || !h) return;
  ov.width = w; ov.height = h;
  ieDrawOverlay();
  ieShowHint();
}
let IEZOOM = 1;
function ieZoomApply() {
  const w = ieWrap(); if (!w) return;
  w.style.zoom = IEZOOM;
  const v = $('ie-zoom-v'); if (v) v.textContent = Math.round(IEZOOM * 100) + '%';
  ieLayout();
}
function ieZoomBy(d) {
  IEZOOM = Math.max(0.5, Math.min(3, Math.round((IEZOOM + d) * 100) / 100));
  ieZoomApply();
}
function ieHandles(s) {
  return [
    { k: 'nw', x: s.x, y: s.y }, { k: 'n', x: s.x + s.w / 2, y: s.y }, { k: 'ne', x: s.x + s.w, y: s.y },
    { k: 'w', x: s.x, y: s.y + s.h / 2 }, { k: 'e', x: s.x + s.w, y: s.y + s.h / 2 },
    { k: 'sw', x: s.x, y: s.y + s.h }, { k: 's', x: s.x + s.w / 2, y: s.y + s.h }, { k: 'se', x: s.x + s.w, y: s.y + s.h }
  ];
}
function ieHit(p) {
  const s = IE.sel; if (!s) return null;
  const T = 24;
  let best = null, bd = 1e9;
  ieHandles(s).forEach(function (h) {
    const d = Math.hypot(p.x - h.x, p.y - h.y);
    if (d <= T && d < bd) { bd = d; best = h.k; }
  });
  if (best) return best;
  if (p.x >= s.x && p.x <= s.x + s.w && p.y >= s.y && p.y <= s.y + s.h) return 'move';
  return null;
}
function ieDrawOverlay() {
  const ov = ieOverlay(); if (!ov) return;
  const ctx = ov.getContext('2d'); if (!ctx) return;
  ctx.clearRect(0, 0, ov.width, ov.height);
  if (IE.tool !== 'crop') return;
  if (!IE.sel) return;
  const s = IE.sel;
  ctx.fillStyle = 'rgba(0,0,0,.45)';
  ctx.fillRect(0, 0, ov.width, ov.height);
  ctx.clearRect(s.x, s.y, s.w, s.h);
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.strokeRect(Math.round(s.x) + 1, Math.round(s.y) + 1, Math.max(0, Math.round(s.w) - 2), Math.max(0, Math.round(s.h) - 2));
  ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.lineWidth = 1;
  ieHandles(s).forEach(function (h) {
    ctx.beginPath(); ctx.rect(h.x - 7, h.y - 7, 14, 14); ctx.fill(); ctx.stroke();
  });
}
function ieSetTool(t) {
  IE.tool = t; IE.sel = null; IE.drag = null; IE.origin = null;
  document.querySelectorAll('#imgedit-sheet .ie-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.t === t); });
  const pc = $('ie-panel-crop'), pd = $('ie-panel-draw'), pt = $('ie-panel-text'), pm = $('ie-panel-mosaic'), ps = $('ie-panel-stk');
  if (pc) pc.style.display = t === 'crop' ? '' : 'none';
  if (pd) pd.style.display = t === 'draw' ? '' : 'none';
  if (pt) pt.style.display = t === 'text' ? '' : 'none';
  if (pm) pm.style.display = t === 'mosaic' ? '' : 'none';
  if (ps) ps.style.display = t === 'stk' ? '' : 'none';
  if (t === 'stk' && ps && !ps.dataset.full) { paintIeStks(); ps.dataset.full = '1'; }
  ieLayout();
}
function iePoint(e) {
  const r = ieWrap().getBoundingClientRect();
  return { x: Math.max(0, Math.min(r.width, e.clientX - r.left)), y: Math.max(0, Math.min(r.height, e.clientY - r.top)) };
}
function paintIeColors() {
  ['ie-colors', 'ie-colors2'].forEach(function (id) {
    const box = $(id); if (!box) return;
    box.innerHTML = IE_COLORS.map(function (c) {
      return '<button type="button" class="ie-sw' + (c === IE.color ? ' on' : '') + '" data-c="' + c + '" style="background:' + c + '" aria-label="' + c + '"></button>';
    }).join('');
  });
}
function openImgEditor(file) {
  return new Promise(function (resolve) {
    IE.file = file; IE.resolve = resolve; IE.hist = []; IE.changeCount = 0; IE.sel = null; IE.drag = null; IE.origin = null;
    IE.mosaicSize = IE.mosaicSize || 14; IE.stk = IE.stk || '😀'; IE.stkSize = IE.stkSize || 64;
    const finish = function () {
      if (IE.resolve !== resolve) return;
      toast('这张图打不开，可继续发原图');
      ieClose();
    };
    const done = function (src) {
      if (IE.resolve !== resolve) { if (src.close) src.close(); return; }
      const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight;
      if (!w || !h) { if (src.close) src.close(); finish(); return; }
      const cv = ieCanvas();
      const sc = Math.min(1, 8192 / Math.max(w, h), Math.sqrt(16000000 / (w * h)));
      if (sc < 1) toast('照片较大，编辑后会缩小；直接点完成可保留原文件');
      cv.width = Math.max(1, Math.round(w * sc)); cv.height = Math.max(1, Math.round(h * sc));
      cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
      IE.img = true;
      if (src.close) src.close();
      raiseSheet('imgedit-sheet', 'imgedit-backdrop');
      $('imgedit-backdrop').classList.add('active'); $('imgedit-sheet').classList.add('active');
      paintIeColors(); ieSetTool('crop');
      setTimeout(function () { IEZOOM = 1; ieZoomApply(); }, 40);
    };
    const loadImage = function () {
      if (IE.resolve !== resolve) return;
      const im = new Image(), url = URL.createObjectURL(file);
      im.onload = function () { try { done(im); } finally { URL.revokeObjectURL(url); } };
      im.onerror = function () { URL.revokeObjectURL(url); finish(); };
      im.src = url;
    };
    if (window.createImageBitmap) createImageBitmap(file).then(done, loadImage);
    else loadImage();
  });
}
function ieMosaicAt(x, y) {
  const cv = ieCanvas(), ctx = cv.getContext('2d'), k = ieScale();
  const R = Math.max(8, IE.mosaicSize || 14) * k;
  const sx = Math.max(0, Math.round(x * k - R)), sy = Math.max(0, Math.round(y * k - R));
  const sw = Math.min(cv.width - sx, Math.round(R * 2)), sh = Math.min(cv.height - sy, Math.round(R * 2));
  if (sw < 3 || sh < 3) return;
  const b = Math.max(4, Math.round(7 * k));
  const tw = Math.max(1, Math.round(sw / b)), th = Math.max(1, Math.round(sh / b));
  const tmp = IE.tmp || (IE.tmp = document.createElement('canvas'));
  tmp.width = tw; tmp.height = th;
  const tc = tmp.getContext('2d');
  tc.imageSmoothingEnabled = false;
  tc.drawImage(cv, sx, sy, sw, sh, 0, 0, tw, th);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, 0, 0, tw, th, sx, sy, sw, sh);
  ctx.imageSmoothingEnabled = true;
}
const IE_STKS = ['😀', '😄', '😎', '🥳', '😭', '😡', '👍', '❤️', '🔥', '🎉', '🌹', '🍺', '🐶', '🐱', '💩', '✨'];
function paintIeStks() {
  const box = $('ie-stks'); if (!box) return;
  box.innerHTML = IE_STKS.map(function (e) {
    return '<button type="button" class="ie-stk' + (e === IE.stk ? ' on' : '') + '" data-e="' + e + '">' + e + '</button>';
  }).join('');
}
function iePlaceStk(x, y) {
  const cv = ieCanvas(), ctx = cv.getContext('2d'), k = ieScale();
  const size = Math.max(16, IE.stkSize || 64) * k;
  ctx.save();
  ctx.font = size + 'px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(IE.stk || '😀', x * k, y * k);
  ctx.restore();
}
function ieDown(e) {
  if (!IE.img) return;
  if (e.cancelable) e.preventDefault();
  const p = iePoint(e);
  if (IE.tool === 'crop') {
    const hit = ieHit(p);
    if (hit) { IE.drag = hit; IE.origin = p; IE.base = { x: IE.sel.x, y: IE.sel.y, w: IE.sel.w, h: IE.sel.h }; }
    else { IE.drag = 'new'; IE.origin = p; IE.base = { x: p.x, y: p.y, w: 0, h: 0 }; IE.sel = { x: p.x, y: p.y, w: 0, h: 0 }; }
    ieDrawOverlay();
  } else if (IE.tool === 'draw') {
    iePushHist();
    IE.drag = 'draw'; IE.last = p;
    const ctx = ieCanvas().getContext('2d'), k = ieScale();
    ctx.beginPath(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.strokeStyle = IE.color; ctx.lineWidth = Math.max(1, IE.size * k);
    ctx.moveTo(p.x * k, p.y * k); ctx.lineTo(p.x * k + 0.1, p.y * k + 0.1); ctx.stroke();
  } else if (IE.tool === 'text') {
    ieAddText(p);
  } else if (IE.tool === 'mosaic') {
    iePushHist(); IE.drag = 'mosaic'; IE.last = p; ieMosaicAt(p.x, p.y);
  } else if (IE.tool === 'stk') {
    iePushHist(); iePlaceStk(p.x, p.y);
  }
}
function ieMove(e) {
  if (!IE.drag) return;
  if (e.cancelable) e.preventDefault();
  const p = iePoint(e);
  if (IE.drag === 'crop') {
    const o = IE.origin;
    IE.sel = { x: Math.min(o.x, p.x), y: Math.min(o.y, p.y), w: Math.abs(p.x - o.x), h: Math.abs(p.y - o.y) };
    ieDrawOverlay();
  } else if (IE.drag === 'new' || IE.drag === 'move' || { n: 1, s: 1, e: 1, w: 1, nw: 1, ne: 1, sw: 1, se: 1 }[IE.drag]) {
    const ov = ieOverlay(), W = ov.width, H = ov.height, o = IE.origin, b = IE.base, min = 28;
    let nx = b.x, ny = b.y, nw = b.w, nh = b.h;
    const dx = p.x - o.x, dy = p.y - o.y, d = IE.drag;
    if (d === 'new') {
      nx = Math.min(o.x, p.x); ny = Math.min(o.y, p.y);
      nw = Math.max(min, Math.abs(p.x - o.x)); nh = Math.max(min, Math.abs(p.y - o.y));
      nw = Math.min(nw, W - nx); nh = Math.min(nh, H - ny);
    } else if (d === 'move') {
      nx = Math.max(0, Math.min(W - b.w, b.x + dx));
      ny = Math.max(0, Math.min(H - b.h, b.y + dy));
    } else {
      if (d.indexOf('w') >= 0) { nx = Math.max(0, Math.min(b.x + b.w - min, b.x + dx)); nw = b.x + b.w - nx; }
      if (d.indexOf('e') >= 0) { nw = Math.max(min, Math.min(W - b.x, b.w + dx)); }
      if (d.indexOf('n') >= 0) { ny = Math.max(0, Math.min(b.y + b.h - min, b.y + dy)); nh = b.y + b.h - ny; }
      if (d.indexOf('s') >= 0) { nh = Math.max(min, Math.min(H - b.y, b.h + dy)); }
    }
    IE.sel = { x: nx, y: ny, w: nw, h: nh };
    ieDrawOverlay();
  } else if (IE.drag === 'draw') {
    const ctx = ieCanvas().getContext('2d'), k = ieScale();
    ctx.strokeStyle = IE.color; ctx.lineWidth = Math.max(1, IE.size * k);
    ctx.beginPath(); ctx.moveTo(IE.last.x * k, IE.last.y * k); ctx.lineTo(p.x * k, p.y * k); ctx.stroke();
    IE.last = p;
  } else if (IE.drag === 'mosaic') {
    const a = IE.last, dx = p.x - a.x, dy = p.y - a.y, dist = Math.hypot(dx, dy);
    const step = Math.max(4, (IE.mosaicSize || 14) * 0.6);
    const n = Math.max(1, Math.ceil(dist / step));
    for (let i = 1; i <= n; i++) ieMosaicAt(a.x + dx * i / n, a.y + dy * i / n);
    IE.last = p;
  }
}
function ieUp() {
  if (IE.drag === 'new') { const s = IE.sel; if (s && (s.w < 12 || s.h < 12)) IE.sel = null; ieDrawOverlay(); }
  IE.drag = null; IE.origin = null; IE.last = null;
  ieShowHint();
}
function ieCropApply() {
  const s = IE.sel; if (!s || s.w < 10 || s.h < 10) { toast('先在图片上拖出要保留的区域'); return; }
  iePushHist();
  const k = ieScale(), cv = ieCanvas();
  const sx = Math.round(s.x * k), sy = Math.round(s.y * k), sw = Math.max(1, Math.round(s.w * k)), sh = Math.max(1, Math.round(s.h * k));
  const tmp = document.createElement('canvas'); tmp.width = sw; tmp.height = sh;
  tmp.getContext('2d').drawImage(cv, sx, sy, sw, sh, 0, 0, sw, sh);
  cv.width = sw; cv.height = sh;
  cv.getContext('2d').drawImage(tmp, 0, 0);
  IE.sel = null; ieLayout(); toast('已裁剪');
}
function ieRotate() {
  iePushHist();
  const cv = ieCanvas(), w = cv.width, h = cv.height;
  const tmp = document.createElement('canvas'); tmp.width = h; tmp.height = w;
  const c = tmp.getContext('2d');
  c.translate(h / 2, w / 2); c.rotate(Math.PI / 2); c.drawImage(cv, -w / 2, -h / 2);
  cv.width = h; cv.height = w;
  cv.getContext('2d').drawImage(tmp, 0, 0);
  IE.sel = null; ieLayout();
}
function ieAddText(p) {
  openForm('添加文字', [{ ph: '输入文字（最多 30 字）', max: 30 }], function (vals) {
    const t = String((vals && vals[0]) || '').trim();
    if (!t) return null;
    iePushHist();
    const cv = ieCanvas(), ctx = cv.getContext('2d'), k = ieScale();
    const fs = Math.max(12, Math.round(30 * k));
    ctx.fillStyle = IE.color;
    ctx.font = 'bold ' + fs + 'px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText(t, p.x * k, p.y * k);
    return null;
  }, '添加');
}
function ieFinish() {
  const cv = ieCanvas(); if (!cv) return;
  const src = IE.file, finish = IE.resolve;
  if (!finish) return;
  function done(file) {
    if (IE.resolve !== finish) return;
    $('imgedit-backdrop').classList.remove('active'); $('imgedit-sheet').classList.remove('active');
    IE.resolve = null; IE.file = null; IE.img = null; IE.hist = [];
    finish(file);
  }
  if (!IE.changeCount) { done(src); return; }
  const jpeg = src.type === 'image/jpeg';
  cv.toBlob(function (blob) {
    if (IE.resolve !== finish) return;
    if (!blob) { toast('图片尚未保存，可再试一次或取消编辑'); return; }
    done(new File([blob], jpeg ? 'edit.jpg' : 'edit.png', { type: blob.type }));
  }, jpeg ? 'image/jpeg' : 'image/png', 0.92);
}
function ieClose() {
  $('imgedit-backdrop').classList.remove('active'); $('imgedit-sheet').classList.remove('active');
  try { if (IE.bmp && IE.bmp.close) IE.bmp.close(); } catch (e) {}
  IE.bmp = null;
  const r = IE.resolve; IE.resolve = null; IE.img = null; IE.file = null; if (r) r(null);
}

async function sendImageNow(file, orig) {
  if (!file || !S.conv) return;
  if (file.size > 100 * MB) { toast('图片文件过大，无法处理'); return; }
  const generation = chatGeneration;
  const skipCmp = orig || /gif|svg/i.test(file.type);
  const out = skipCmp ? file : await compressImage(file);
  if (generation !== chatGeneration) return;
  if (out.size > fileMax()) { toast((skipCmp ? '原图超过 ' : '图片压缩后仍超过 ') + (fileMax() / MB) + 'MB，已跳过（' + Math.round(out.size / MB) + 'MB）'); return; }
  let _w = 0, _h = 0;
  try { const bm = await createImageBitmap(out); _w = bm.width; _h = bm.height; if (bm.close) bm.close(); } catch (e) {}
  if (generation !== chatGeneration || !canSendHere()) return;
  const { contentType: ct, ext } = prepareMediaUpload(out, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  addLocal(newMsg('image', URL.createObjectURL(out), null, { _blob: out, _ext: ext, _ct: ct, _w: _w, _h: _h }));
}
let IPV = { file: null, orig: false, resolve: null, url: '' };
function openImgPreview(file) {
  return new Promise(function (resolve) {
    if (IPV.resolve) closeImgPreview(false);
    IPV.file = file; IPV.orig = imgOrig(); IPV.resolve = resolve;
    try { if (IPV.url) URL.revokeObjectURL(IPV.url); } catch (e) {}
    IPV.url = URL.createObjectURL(file);
    $('ipv-img').src = IPV.url;
    $('ipv-orig').classList.toggle('on', IPV.orig);
    raiseSheet('ipv-sheet', 'ipv-backdrop');
    $('ipv-backdrop').classList.add('active'); $('ipv-sheet').classList.add('active');
  });
}
function closeImgPreview(send) {
  $('ipv-backdrop').classList.remove('active'); $('ipv-sheet').classList.remove('active');
  const r = IPV.resolve, file = IPV.file, orig = IPV.orig;
  IPV.resolve = null; IPV.file = null;
  $('ipv-img').removeAttribute('src');
  try { if (IPV.url) URL.revokeObjectURL(IPV.url); } catch (e) {}
  IPV.url = '';
  if (r) r(send ? { file, orig } : null);
}
function cancelMediaPreviews() {
  if (IE.resolve) ieClose();
  if (IPV.resolve) closeImgPreview(false);
  if (VPV.resolve) closeVideoPreview(null);
}
async function sendImage(file, direct) {
  if (!isImageFile(file) || !S.conv) return;
  if (!canSendHere()) return;
  if (direct || !imgEditOn() || /gif|svg/i.test(file.type)) return sendImageNow(file, imgOrig());
  const generation = chatGeneration;
  const r = await openImgPreview(file);
  if (r && generation === chatGeneration) await sendImageNow(r.file, r.orig);
}
function sendVoice(blob, dur, ext, ct) {
  if (!S.conv) return;
  if (!canSendHere()) return;
  const { contentType: vct, ext: vext } = prepareMediaUpload(blob, { fallbackMime: ct || 'audio/wav', fallbackExt: ext || 'wav' });
  addLocal(newMsg('voice', URL.createObjectURL(blob), dur, { _blob: blob, _ext: vext, _ct: vct }));
}
function outKey() { return 'ch2outq:' + (S.uid || ''); }
// 正文和附件索引同步保存；二进制只写 IndexedDB，不把临时 blob: URL 当成可恢复的数据。
function pendingFileKey(uid, id) { return 'out:' + uid + ':' + id; }
function bytesOf(blob) {
  if (blob.arrayBuffer) return blob.arrayBuffer();
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}
function savePendingFile(m) {
  if (!m._blob || m._savingFile) return;
  const uid = S.uid, key = pendingFileKey(uid, m.id), generation = accountGeneration;
  m._filePending = true;
  m._savingFile = (async () => {
    const bytes = await bytesOf(m._blob);
    const poster = m._poster ? await bytesOf(m._poster) : null;
    if (generation !== accountGeneration || S.out.get(m.id) !== m) return;
    await idbSet(key, { bytes, poster });
    m._fileSaved = true;
  })().catch(() => {
    m._fileSaveFailed = true;
    if (uid === S.uid && S.out.get(m.id) === m) toast('这台设备无法保存待发附件（存储受限或空间不足）。请保持页面打开，直到发送成功。');
  });
}
async function restorePendingFile(m, uid) {
  const saved = await idbGet(pendingFileKey(uid, m.id));
  if (uid !== S.uid || S.out.get(m.id) !== m) return;
  if (!saved || !saved.bytes) {
    m._fatal = true;
    throw new Error('本机未能保留待发附件，请重新选择文件');
  }
  m._blob = new Blob([saved.bytes], { type: m._ct });
  const url = URL.createObjectURL(m._blob);
  m.body = m._fm ? JSON.stringify({ u:url, n:m._fm.n, s:m._fm.s }) : url;
  if (saved.poster) { m._poster = new Blob([saved.poster], { type:'image/jpeg' }); m._pu = URL.createObjectURL(m._poster); }
  m._fileSaved = true;
  if (S.conv === m.conv) patchMsg(m.id, { body:m.body, _blob:m._blob, _pu:m._pu });
}
function removePending(id) {
  const opts = arguments[1];
  if (opts && opts.cancelled && id && typeof cancelledOutIds !== 'undefined') cancelledOutIds.add(id);
  const m = S.out.get(id);
  if (!m) return;
  S.out.delete(id);
  if (opts && opts.revoke) {
    try {
      const url = m._fm ? (parseFile(m.body) || {}).u : m.body;
      if (String(url).startsWith('blob:')) URL.revokeObjectURL(url);
      if (m._pu && String(m._pu).startsWith('blob:')) URL.revokeObjectURL(m._pu);
    } catch (e) {}
  }
  if (m._filePending || m._fileSaved) idbDel(pendingFileKey(S.uid, id));
}
function saveOutQueue() {
  try {
    const arr = [];
    S.out.forEach(function (m) {
      if (!m || !m._st || m.type === 'call' || (typeof cancelledOutIds !== 'undefined' && cancelledOutIds.has(m.id))) return;
      const row = { uid:S.uid || '', id:m.id, conv:m.conv, from_acc:m.from_acc, to_acc:m.to_acc, type:m.type, body:m._filePending ? '' : m.body, dur:m.dur, mentions:m.mentions || null, created_at:m.created_at, cover:m.cover || null };
      if (m._filePending) Object.assign(row, { _filePending:true, _ext:m._ext, _ct:m._ct, _fm:m._fm, _w:m._w, _h:m._h });
      if (m._fatal) row._fatal = true;
      arr.push(row);
    });
    const ok = LS.set(outKey(), arr, true);
    S._outSaveErr = !ok && arr.length > 0;
    if (!ok && arr.length && typeof toast === 'function' && now() - lsWarnAt > 8000) {
      lsWarnAt = now();
      toast('待发送消息队列写入本机失败（存储空间不足），请保持页面打开直到发送完成');
    }
    return ok;
  } catch (e) { return false; }
}
function loadOutQueue() {
  try {
    const arr = LS.get(outKey(), []) || [];
    let removed = false;
    arr.forEach(function (o) {
      if (!o || !o.id || !o.conv || o.from_acc !== ME() || (o.uid && S.uid && o.uid !== S.uid)) return;
      if (isHidden(o) || (typeof cancelledOutIds !== 'undefined' && cancelledOutIds.has(o.id))) { if (o._filePending) idbDel(pendingFileKey(S.uid, o.id)); removed = true; return; }
      if (!S.out.has(o.id)) S.out.set(o.id, Object.assign({}, o, { _st: 'failed', _inFlight: false }));
    });
    if (removed) saveOutQueue();
  } catch (e) {}
}
function retryMsg(id) {
  const m = S.out.get(id); if (!m || m._st !== 'failed' || m._inFlight || (typeof cancelledOutIds !== 'undefined' && cancelledOutIds.has(id))) return;
  m._tries = 0; m._fatal = false; m._st = 'sending'; patchMsg(id, { _st: 'sending' }); updateChatFailBar(); sched('list'); deliver(m);
}
function retryFailed(immediate) {
  if (!sb || !S.me || navigator.onLine === false) return;
  let inFlight = 0;
  const readyList = [];
  S.out.forEach(m => {
    if (!m || (typeof cancelledOutIds !== 'undefined' && cancelledOutIds.has(m.id))) return;
    if (m._st === 'sending' || m._inFlight) { inFlight++; return; }
    if (m._st !== 'failed' || m._fatal) return;
    if (!immediate && ((m._nextRetry || 0) > now() || (m._tries || 0) >= OUTBOX_MAX_AUTO_TRIES)) return;
    readyList.push(m);
  });
  const slots = Math.max(0, OUTBOX_MAX_CONCURRENT - inFlight);
  if (!slots || !readyList.length) return;
  // 按原始发送时间升序依次补发，限制并发上限防弱网拥塞
  readyList.sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0));
  readyList.slice(0, slots).forEach(m => {
    m._tries = (m._tries || 0) + 1; m._st = 'sending'; patchMsg(m.id, { _st: 'sending' }); deliver(m, true);
  });
  saveOutQueue(); updateChatFailBar(); sched('list');
}

/* ---- 撤回 ---- */
let menuId = null;
let menuOpenAt = 0;
/* ================= 20261206r 消息收藏夹 + 输入栏快捷加号 ================= */
function msgFavKey() { return 'ch2mfav:' + (S.uid || 'guest'); }
function getMsgFavs() { try { const a = LS.get(msgFavKey(), []); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function isMsgFav(id) { return !!id && getMsgFavs().some(x => x && x.id === id); }
function toggleMsgFav(m) {
  if (!m || !m.id || !S.uid || m.type === 'recalled' || m.type === 'call' || m._st) return;
  const list = getMsgFavs();
  const idx = list.findIndex(x => x && x.id === m.id);
  if (idx >= 0) {
    list.splice(idx, 1);
    LS.set(msgFavKey(), list);
    toast('已取消收藏');
    return;
  }
  const conv = m.conv || S.conv || '';
  const peer = isGroupKey(conv) ? conv : (m.from_acc === ME() ? m.to_acc : m.from_acc);
  const isCard = m.type !== 'text' || parsePollMsg(m.body) || parseMusicMsg(m.body) || parseLocMsg(m.body) || parseWebMsg(m.body) || parsePlanMsg(m.body);
  const text = (isCard ? previewOf(m) : parseQ(m.body).text).slice(0, 140);
  list.unshift({ id: m.id, conv, peer, from: m.from_acc, fromName: m.from_acc === ME() ? (nickOf(ME()) || '我') : peerName(m.from_acc), convName: isGroupKey(conv) ? grpName(conv) : peerName(peer), text: String(text || '').slice(0, 140), ts: m.created_at || new Date().toISOString(), savedAt: Date.now() });
  LS.set(msgFavKey(), list.slice(0, 200));
  toast('已加入「我的消息收藏」');
}
function openMsgFavs() {
  const list = getMsgFavs();
  if (!list.length) { toast('还没有收藏消息，长按任意聊天消息即可收藏'); return; }
  const items = list.map(item => ({
    label: (item.convName ? '[' + item.convName + '] ' : '') + (item.fromName ? item.fromName + '：' : '') + (item.text || '[消息]').slice(0, 34),
    fn: () => {
      const sub = [];
      if (item.conv) sub.push({ label: '跳回原对话查看', fn: async () => {
        if (isGroupKey(item.conv) && !grpOf(item.conv)) { toast('你已不在该群聊中'); return; }
        const ct = clrOf(item.conv);
        if (ct && item.ts && Date.parse(item.ts) <= ct) { toast('该会话记录已被清空'); return; }
        await openConv(item.conv, item.peer || item.conv);
        const g = chatGeneration;
        setTimeout(() => { if (S.conv === item.conv && chatGeneration === g) { try { jumpTo(item.id); } catch (e) {} } }, 150);
      } });
      if (item.text) sub.push({ label: '复制内容', fn: () => copyText(item.text) });
      sub.push({ label: '取消收藏', danger: true, fn: () => { const next = getMsgFavs().filter(x => x && x.id !== item.id); LS.set(msgFavKey(), next); toast('已取消收藏'); } });
      sub.push({ label: '返回', fn: () => setTimeout(openMsgFavs, 30) });
      openActs((item.fromName || '') + ' · ' + (item.ts ? new Date(item.ts).toLocaleDateString('zh-CN') : '') + '\n' + (item.text || ''), sub);
    }
  }));
  items.push({ label: '关闭', fn: null });
  openActs('我的消息收藏（共 ' + list.length + ' 条）', items);
}
function showMsgMenu(id) {
  const m = S.msgs.find(x => x.id === id);
  if (!m || m._st === 'sending') return;
  const mine = m.from_acc === ME(), plain = m.type !== 'recalled' && m.type !== 'call' && !m._st;
  const canRecall = mine && plain && now() + skewMs - ts(m) <= RECALL_MS;
  $('msg-menu-reply').style.display = plain ? '' : 'none';
  $('msg-menu-copy').style.display = plain && (m.type === 'text' || m.type === 'image') ? '' : 'none';
  if ($('msg-menu-pin')) { $('msg-menu-pin').style.display = plain ? '' : 'none'; $('msg-menu-pin').textContent = (S._pinId === m.id) ? '取消置顶' : '置顶此消息'; }
  const isPlainText = plain && m.type === 'text' && !parseMusicMsg(m.body) && !parsePollMsg(m.body) && !parseLocMsg(m.body) && !parseWebMsg(m.body) && !parsePlanMsg(m.body);
  if ($('msg-menu-zoom')) $('msg-menu-zoom').style.display = isPlainText ? '' : 'none';
  if ($('msg-menu-search')) $('msg-menu-search').style.display = 'none';
  if ($('msg-menu-trans')) $('msg-menu-trans').style.display = isPlainText ? '' : 'none';
  if ($('msg-menu-space')) $('msg-menu-space').style.display = 'none';
  if ($('msg-menu-plan')) $('msg-menu-plan').style.display = 'none';
  if ($('msg-menu-reacts')) {
    $('msg-menu-reacts').style.display = plain ? 'flex' : 'none';
    const rm = S._reacts && S._reacts.get(m.id);
    $('msg-menu-reacts').querySelectorAll('.mm-rbtn').forEach(btn => {
      const who = rm && rm.get(btn.dataset.em);
      btn.classList.toggle('me', !!(who && who.has(ME())));
    });
  }
  $('msg-menu-fwd').style.display = plain ? '' : 'none';
  const favEl = $('msg-menu-fav'); if (favEl) { favEl.style.display = plain ? '' : 'none'; favEl.textContent = isMsgFav(m.id) ? '取消收藏' : '收藏此消息'; }
  $('msg-menu-stk').style.display = plain && (m.type === 'image' || (m.type === 'sticker' && isStoreUrl(m.body))) ? '' : 'none';
  $('msg-menu-save').style.display = plain && (m.type === 'image' || m.type === 'video' || m.type === 'file' || (m.type === 'sticker' && isStoreUrl(m.body))) ? '' : 'none';
  $('msg-menu-recall').style.display = canRecall ? '' : 'none';
  $('msg-menu-edit').style.display = (mine && isPlainText && !m._st && !m.edited_at && now() + skewMs - ts(m) <= 60000) ? '' : 'none';   // 只能改一次：改过就不显示编辑
  $('msg-menu-del').style.display = '';
  $('msg-menu-title').textContent = canRecall ? '2 分钟内可撤回' : '消息';
  menuId = id; menuOpenAt = now(); $('msg-menu-backdrop').classList.add('active'); $('msg-menu').classList.add('active');
}
function closeMenu() { $('msg-menu-backdrop').classList.remove('active'); $('msg-menu').classList.remove('active'); menuId = null; }
function editMsg(m) {
  if (!m || m.type !== 'text' || m.from_acc !== ME()) return;
  if (now() + skewMs - ts(m) > 60000) { toast('超过 1 分钟，不能编辑了'); return; }
  const pq = parseQ(m.body), generation = accountGeneration;
  openForm('编辑消息', [{ ph: '消息内容', val: pq.text, max: TEXT_MAX, multiline: true }], async function (vals) {
    const body = String(vals[0] || '');
    if (body === pq.text) return '';
    if (!body.trim()) return '不能为空';
    const nb = pq.q ? encQ(pq.q, body) : body;
    const t = new Date().toISOString();
    if (generation !== accountGeneration) return '';
    try {
      const r = await sb.from('messages').update({ body: nb, edited_at: t }).eq('id', m.id)
        .eq('from_acc', ME()).eq('type', 'text').select('*').maybeSingle();
      if (generation !== accountGeneration) return '';
      if (r.error || !r.data) return /edit window passed/i.test(r.error && r.error.message) ? '超过 1 分钟，不能再修改。可以复制这里的文字。' : '保存失败，请检查网络或消息状态后重试';
      const committed = rowToMsg(r.data);
      if (S.conv === m.conv) upsertMsg(committed);
      touchConv(m.conv, previewOf(committed), committed.created_at, false);
      toast('已保存');
      if (!isGroupKey(m.conv)) firePush('edit', m.to_acc, m.id);
      return '';
    } catch (e) { return '保存失败，请检查网络后重试'; }
  }, '保存');
}
async function copyImageMsg(m) {
  try {
    const raw = String(m.body || '');
    const url = raw.indexOf('#') >= 0 ? raw.slice(0, raw.indexOf('#')) : raw;
    if (!url) { toast('这张图还没传完'); return; }
    if (!(window.ClipboardItem) || !navigator.clipboard || !navigator.clipboard.write) { toast('这个浏览器不支持复制图片，长按图片保存到相册'); return; }
    const src = disp(url);
    // Safari 要求「点击当下」就交出 ClipboardItem，所以这里先把 Promise 塞进去，图片在 Promise 里再下载/转码
    const png = (async function () {
      const blob = await (await fetch(src)).blob();
      if (blob.type === 'image/png') return blob;
      return await new Promise(function (res, rej) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () {
          try {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
            c.getContext('2d').drawImage(img, 0, 0);
            c.toBlob(function (b) { b ? res(b) : rej(new Error('toBlob 失败')); }, 'image/png');
          } catch (e) { rej(e); }
        };
        img.onerror = function () { rej(new Error('图片读不到')); };
        img.src = src;
      });
    })();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    toast('图片已复制');
  } catch (e) {
    logErr('copyImage', e);
    toast('这台设备不支持复制图片，长按图片保存');
  }
}
function copyText(t, onDone) {  const done = () => { SFX.tap(); if (onDone) onDone(); else toast('已复制'); };
  try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t).then(done, () => fb()); return; } } catch (e) {}
  fb();
  function fb() { try { const ta = document.createElement('textarea'); ta.value = t; ta.style.cssText = 'position:fixed;left:-999px;top:0;opacity:0'; document.body.appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, t.length); const ok = document.execCommand('copy'); ta.remove(); if (ok) done(); else toast('复制失败，请长按手动复制'); } catch (e) { toast('复制失败，请长按手动复制'); } }
}
function showReactWho(targetId) {
  const rm = S._reacts && S._reacts.get(targetId);
  if (!rm || !rm.size) return;
  const items = [];
  rm.forEach((who, em) => {
    if (!who.size) return;
    const arr = Array.from(who);
    const mineFirst = arr.filter(a => a === ME()).concat(arr.filter(a => a !== ME()));
    const names = mineFirst.map(a => a === ME() ? '我（已点）' : peerName(a)).join('、');
    items.push({ label: em + ' ' + who.size + ' 人：' + names, fn: null });
  });
  items.push({ label: '关闭', fn: null });
  openActs('表情回应名单', items);
}
function sendReaction(targetId, emoji) {
  if (!S.conv || !targetId || !emoji || !canSendHere()) return;
  const body = SEP + 'R' + targetId + SEP + emoji;
  const m = newMsg('text', body);
  S.out.set(m.id, m); S.msgs.push(m);
  chatRender(S.stick);
  deliver(m, true);
  SFX.tap();
}
function togglePinMsg(m) {
  if (!S.conv || !m || !canSendHere()) return;
  const unpin = S._pinId === m.id;
  const body = unpin ? (SEP + 'T') : (SEP + 'T' + m.id);
  const cm = newMsg('text', body);
  S.out.set(cm.id, cm); S.msgs.push(cm);
  chatRender(S.stick);
  deliver(cm, true);
  toast(unpin ? '已取消置顶' : '已置顶到聊天顶部');
}
function menuAction(kind) {
  const id = menuId, m = S.msgs.find(x => x.id === id); closeMenu(); if (!m) return;
  if (kind === 'reply') setReply(m);
  else if (kind === 'copy') { if (m.type === 'image') copyImageMsg(m); else { const _mc = parseMusicMsg(m.body); const _pl = !_mc && parsePollMsg(m.body); const _lc = !_mc && !_pl && parseLocMsg(m.body); const _wb = !_mc && !_pl && !_lc && parseWebMsg(m.body); copyText(_mc ? (_mc.t + (_mc.a ? ' — ' + _mc.a : '') + (m.body.split(SEP)[3] ? '\n' + m.body.split(SEP)[3] : '')) : _pl ? ('[投票] ' + _pl.q + '\n' + _pl.o.map((x, i) => (i + 1) + '. ' + x).join('\n')) : _lc ? ('[位置] ' + _lc.name + (_lc.addr ? '（' + _lc.addr + '）' : '')) : _wb ? (_wb.t + '\n' + _wb.u) : parseQ(m.body).text); } }
  else if (kind === 'fwd') setTimeout(() => openForward(m), 50);
  else if (kind === 'stk') addToStickers(m);
  else if (kind === 'save') saveMsg(m);
  else if (kind === 'zoom') { openTextZoom(parseQ(m.body).text); }
  else if (kind === 'search') { const q = parseQ(m.body).text.trim().slice(0, 120); if (!q) { toast('没有可搜索的文字'); return; } openWS(() => { if (window.ChatterSearch && window.ChatterSearch.search) window.ChatterSearch.search(q); }); }
  else if (kind === 'trans') { translateMsg(m); }
  else if (kind === 'space') { addMsgToSharedSpace(m); }
  else if (kind === 'plan') { openPlanComposerFromMsg(m); }
  else if (kind === 'pin') { togglePinMsg(m); }
  else if (kind === 'edit') setTimeout(function () { editMsg(m); }, 50);
  else if (kind === 'del') {
    const pending = S.out.get(id), owner = accountGeneration, delUid = S.uid;
    const deferFileDel = !!(pending && pending._filePending && !pending._blob);
    let undone = false;
    hidden.add(id); saveHidden();
    if (deferFileDel) { S.out.delete(id); setTimeout(() => { if (!undone && delUid) idbDel(pendingFileKey(delUid, id)); }, 6500); }
    else removePending(id);
    saveOutQueue();
    const el = msgElOf(id); if (el) { el.remove(); if (typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {} }
    if (!$('chat-messages').querySelector('.msg')) chatRender(true);
    updateChatFailBar(); updateChatPinBar(); notePreview(S.conv); sched('list');   // 消息页的预览跟着变（删的是最后一句时不再显示它）
    toastUndo('已删除（仅在你这边）', '撤销', function () {
      if (owner !== accountGeneration) return;
      undone = true;
      hidden.delete(id); saveHidden();
      if (pending && pending._st === 'failed') {
        S.out.set(id, pending);
        if (pending._blob) { pending._savingFile = null; savePendingFile(pending); }
        saveOutQueue();
      }
      chatRender(true); updateChatFailBar(); updateChatPinBar(); notePreview(m.conv); sched('list'); toast('已恢复');
    });
  }
}
async function doRecall() {
  const id = menuId; closeMenu(); if (!id) return;
  const m = S.msgs.find(x => x.id === id);
  if (!m || m._st || m.from_acc !== ME() || m.type === 'recalled' || now() + skewMs - ts(m) > RECALL_MS) { toast('超过 2 分钟，无法撤回'); return; }
  const generation = accountGeneration;
  const isMedia = m.type === 'image' || m.type === 'voice' || m.type === 'audio' || m.type === 'video' || m.type === 'file';
  const mediaPaths = [];
  if (isMedia) {
    try {
      const ownPre = ME() + '/';
      const isOwnChatFile = k => !!k && k.startsWith(ownPre) && !/^(?:moment_|moment_v_|mcover_|avatar_|bg_|cover_|fbg_|g_)/.test(k.slice(ownPre.length));
      const rawUrl = m.type === 'file' ? ((parseFile(m.body) || {}).u || '') : m.body;
      const key = storageKeyFromUrl(rawUrl);
      if (isOwnChatFile(key)) {
        mediaPaths.push(key);
        if (m.type === 'image') mediaPaths.push(key + '.t');
        if (m.type === 'video') mediaPaths.push(key + '.jpg');
      }
      if (m.cover) {
        const ck2 = storageKeyFromUrl(m.cover);
        if (isOwnChatFile(ck2) && !mediaPaths.includes(ck2)) mediaPaths.push(ck2);
      }
    } catch (e) {}
  }
  try {
    const { data, error } = await sb.from('messages').update({ type: 'recalled', body: '', cover: null, edited_at: new Date().toISOString() })
      .eq('id', id).eq('from_acc', ME()).neq('type', 'recalled').select('*').maybeSingle();
    if (generation !== accountGeneration) return;
    if (error || !data) { toast(/recall window passed/i.test(error && error.message) ? '超过 2 分钟，无法撤回' : '撤回失败，请检查网络或消息状态后重试'); return; }
    const committed = confirmedMessage(data);
    if (S.conv === m.conv) upsertMsg(committed);
    touchConv(m.conv, previewOf(committed), committed.created_at, false);
    if (S.token && !isGroupKey(m.conv)) bcast('u:' + m.to_acc, 'r', { id, from: ME(), conv: m.conv });
    SFX.cancel();
    saveMsgsSoon();
    if (isMedia) {
      if (mediaPaths.length) {
        sb.storage.from('chat-media').remove(mediaPaths).then(function (res) {
          if (generation !== accountGeneration) return;
          if (res && res.error) toast('消息已撤回；注意：云端原文件删除失败，旧公开链接可能仍可访问');
          else toast('已撤回并清理云端原文件；若对方已缓存旧公开链接，可能仍有短时残留');
        }, function () {
          if (generation === accountGeneration) toast('消息已撤回；注意：云端原文件删除失败，旧公开链接可能仍可访问');
        });
      } else {
        toast('消息已撤回；注意：旧版公开文件链接可能仍可访问');
      }
    }
  } catch (e) { if (generation === accountGeneration) toast('撤回失败，请检查网络'); }
}

/* ---- 打开 / 关闭聊天 ---- */
function beforeMessage(query, cursor) {
  return cursor ? query.or('created_at.lt.' + cursor.created_at +
    ',and(created_at.eq.' + cursor.created_at + ',id.lt.' + cursor.id + ')') : query;
}
let olderCursor = null, syncGeneration = -1;
async function fetchMsgs(conv, before) {
  const generation = accountGeneration;
  const q = sb.from('messages').select('*').eq('conv_key', conv)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(PAGE);
  const { data, error } = await beforeMessage(q, before); if (error) throw error;
  if (generation !== accountGeneration) return [];
  return (data || []).reverse().map(confirmedMessage);
}
async function warmConvs() {   // 启动后先把最近几个会话的消息拉进内存缓存：点进去立刻有气泡，不用再等一个来回
  if (!sb || !S.token || !S.me) return;
  const list = (S.convs || []).filter(function (c) { return !((MSG.mem.get(msgKey(c.convKey))) || []).length; }).slice(0, 3);
  const generation = accountGeneration;
  for (let i = 0; i < list.length; i++) {
    if (document.hidden || generation !== accountGeneration) return;
    try {
      const rows = await fetchMsgs(list[i].convKey);
      if (generation === accountGeneration && rows && rows.length && !((MSG.mem.get(msgKey(list[i].convKey))) || []).length) MSG.mem.set(msgKey(list[i].convKey), rows.map(redactRecalled));
    } catch (e) {}
  }
}
async function openConv(key, peer) {
  if (!S.me) return;
  if (S.conv && S.conv !== key) {
    try { draftSave(S.conv, $('chat-input') ? $('chat-input').value : ''); } catch (e) {}
    const pr = readT[S.conv]; if (pr && readingChat(S.conv)) { clearTimeout(pr.timer); pr.commit(); }
    stopAudio(); exitMulti(); closeMenu();
    clearInterval(GRP.chatT); GRP.chatT = 0; clearInterval(GRP.muteT); GRP.muteT = 0; clearInterval(GC.tipT); GC.tipT = 0; gcTipHide();
  }
  closeNavigation(false);
  closeSharedSpace();
  try { P3Listen.minimize(); } catch (e) {}
  const generation = ++chatGeneration;
  cancelMediaPreviews();
  olderCursor = null; S.loadingOlder = false;
  try { if (window.ChatterSearch && window.ChatterSearch.isOpen()) window.ChatterSearch.closeNow(); } catch (e) {}   // 在搜索里点了消息横幅：先收起搜索，不然聊天被盖在下面
  try { if (window.ChatterMusic && window.ChatterMusic.isOpen()) window.ChatterMusic.closeNow(); } catch (e) {}
  recAbort();
  if (!document.hidden) setAtMe(key, false);
  ['chat-pin-bar', 'chat-jump-bottom', 'chat-jump-unread', 'chat-fail-bar'].forEach(i => { const e = $(i); if (e) e.classList.remove('show'); }); clearTimeout(S._juT); closeTextZoom();
  const _uSnap = (convOf(key) && convOf(key).unread) || 0;
  S._unreadSnap = _uSnap >= 5 ? _uSnap : 0; S._newBelow = 0; S._pinId = '';
  const ju = $('chat-jump-unread'); if (ju) { if (S._unreadSnap) { ju.textContent = '↑ ' + S._unreadSnap + ' 条未读'; ju.classList.add('show'); clearTimeout(S._juT); S._juT = setTimeout(() => ju.classList.remove('show'), 7000); } else ju.classList.remove('show'); }
  S.conv = key; S.peer = peer || peerOf(key, ME()); S.hasMore = true; S.stick = true; S.typingUntil = 0; S.renderLimit = Math.max(200, S._unreadSnap + 40); S.rendered = 0; S.editSince = new Date().toISOString(); clearReply(); pendingMentions = []; closeMention(); loadHidden(); loadPeerRead(); closeSearch(); closeMediaGallery(); $('chat-input').value = draftOf(key); syncSendReady(); sched('list');
  requestAnimationFrame(chatGrow);
  if (!draftOf(key) && !draftSTMap[key] && sb && S.token) {
    sb.from('conversations').select('draft').eq('owner_acc', ME()).eq('conv_key', key).maybeSingle().then(function (r) {
      const d = r && r.data && r.data.draft;
      const inp = document.getElementById('chat-input');
      if (d && generation === chatGeneration && !draftSTMap[key] && inp && !inp.value) { inp.value = d; draftsLoad(); drafts[key] = d; LS.set('ch2dr:' + (S.uid || ''), drafts); syncSendReady(); requestAnimationFrame(chatGrow); }
    }, function () {});
  }
  applyChatFor(key, S.peer);
  if (!isGroupKey(key) && sb && S.token) {
    const _pr = S.profiles[S.peer];
    if ((!_pr || !_pr.bubble_color) && !bubbleColorCache[S.peer]) sb.from('profiles').select('account_id,bubble_color').eq('account_id', S.peer).maybeSingle().then(function (r) {
      if (generation === chatGeneration && r && r.data) { S.profiles[S.peer] = Object.assign(S.profiles[S.peer] || {}, r.data); rememberColor(S.peer, r.data.bubble_color); if (S.conv === key && S.msgs.length) paintPeerBubbleColor(r.data.bubble_color); }
    }, function () {});
  }
  S.msgs = []; S.out.forEach(m => { if (m.conv === key) S.msgs.push(m); });
  document.body.classList.add('chat-open');
  try { document.body.classList.remove('kb'); if (viewportApply) viewportApply(); } catch (e) {}
  if (!S.hist) { try { history.pushState({ chat: 1 }, ''); S.hist = true; } catch (e) {} }
  $('emoji-panel').classList.remove('active'); hideSuggest();
  grpChatMode();
  renderChatTitle();
  renderGrpNotice();
  recallMap(key, true);
  const mem = MSG.mem.get(msgKey(key));
  if (mem && mem.length) { S.msgs = mem.map(redactRecalled); S.out.forEach(m => { if (m.conv === key && !S.msgs.some(x => x.id === m.id)) S.msgs.push(m); }); chatRender(true); }
  else $('chat-messages').innerHTML = '<div class="empty">正在打开…</div>';
  markReadSoon(key); sendReadAck(key, true);
  if (S.token && !isGroupKey(key)) bcast('u:' + S.peer, 'rq', { from: ME(), conv: key });
  clearChatNotes(key);
  if (isGroupKey(key)) { grpOpenMeta(key); refreshMyMuteState(gidOf(key)); }
  const pCache = msgCacheGet(key), pRows = fetchMsgs(key).catch(function (e) { return { __err: e }; });   // 缓存和网络并行，不等缓存读完再发请求
  S._chatLoading = true;
  const cachedMsgs = await pCache;
  if (generation !== chatGeneration) return;
  const byId = new Map(cachedMsgs.map(m => [m.id, redactRecalled(m)]));
  S.msgs.forEach(m => byId.set(m.id, redactRecalled(m)));
  S.msgs = Array.from(byId.values()).sort(compareMessages);
  if (S.msgs.length) chatRender(true);             // 仅在有缓存消息时先渲染，空缓存等网络返回后再判断真正空白
  try {
    let rows = await pRows;
    if (generation !== chatGeneration) return;
    if (rows && rows.__err) throw rows.__err;
    try { if (navigator.onLine !== false) showBanner(''); } catch (x) {}
    // 离开后对方又发了很多条：缓存和最新一页之间会有缺口，往上翻也会跳过。这里先补齐（最多 4 页）
    const have = new Set(cachedMsgs.map(m => m.id));
    if (cachedMsgs.length && rows.length >= PAGE) {
      let guard = 0; const gt0 = Date.now();
      while (guard < 8 && Date.now() - gt0 < 6000 && rows.length >= PAGE && !rows.some(r => have.has(r.id))) {
        const older = await fetchMsgs(key, rows[0]);
        if (generation !== chatGeneration) return;
        if (!older.length) break;
        rows = older.concat(rows);
        guard++;
      }
    }
    if (cachedMsgs.length && rows.length >= PAGE && !rows.some(r => have.has(r.id))) {
      S.msgs = S.msgs.filter(m => m._st || !have.has(m.id));
    }   // 接不上旧缓存就直接丢，只显示最新一页，避免 40 次查询还缺一段
    S._chatLoading = false;
    rows.forEach(r => S.seen.add(r.id));
    const map = new Map(); rows.forEach(r => map.set(r.id, redactRecalled(r)));
    S.msgs.forEach(m => {
      const found = map.get(m.id);
      if ((!found || isStaleMessage(m, found)) && !isHidden(m)) map.set(m.id, m);
    });
    rows.forEach(m => removePending(m.id));
    saveOutQueue();
    S.msgs = Array.from(map.values()).sort(compareMessages);
    olderCursor = rows[0] || null;
    S.hasMore = rows.length >= PAGE;
    chatRender(true); saveMsgsSoon(); sendReadAck(key, true); fetchPeerRead(key);
  } catch (e) {
    if (generation !== chatGeneration) return;
    logErr('open', e);
    S._chatLoading = false;
    const box = $('chat-messages');
    if (!S.msgs.length) {
      box.innerHTML = '<div class="state-strip err"><b>加载失败</b><span>请求超时，未能拉取最新内容（不影响本地已保存记录与草稿）。</span><button type="button" id="chat-retry" class="btn-primary">重新加载</button></div>';
      const rb = document.getElementById('chat-retry');
      if (rb) rb.onclick = function () { openConv(key, peer); };
    } else {
      try { if (navigator.onLine === false) showBanner('当前离线，显示的是本地缓存'); else showBanner(''); } catch (x) {}
    }
  }
}
let lastChat = null;   // 刚关掉的聊天（“前进”手势用）
let chatBackTimer = 0;
let lastChatClosedAt = 0;
function backFromChat() {
  if (!S.conv || chatBackTimer) return;
  // 仅退自己为聊天添加的记录，避免状态失配或连点把浏览器带到上一站。
  if (S.hist && history.state && history.state.chat) {
    const generation = chatGeneration;
    chatBackTimer = setTimeout(() => {
      chatBackTimer = 0;
      if (generation === chatGeneration && S.conv) closeChat();
    }, 800);
    try { history.back(); return; } catch (e) {}
  }
  closeChat();
}
function closeChat() {
  const pendingRead = readT[S.conv];
  if (pendingRead && readingChat(S.conv)) {
    clearTimeout(pendingRead.timer);
    pendingRead.commit();
  }
  clearTimeout(chatBackTimer); chatBackTimer = 0;
  lastChatClosedAt = now();
  closeNavigation(false);
  closeSharedSpace();
  try { P3Listen.minimize(); P3Activity.hide(); } catch (e) {}
  ++chatGeneration; cancelMediaPreviews(); olderCursor = null; S.loadingOlder = false;
  const generation = accountGeneration, revision = MSG.revision;
  if (S.conv) lastChat = { key: S.conv, peer: S.peer };
  recAbort(); stopAudio();
  clearTimeout(saveMT);
  var _ck = S.conv, _cms = cacheList(S.msgs);   // 先挑好（很快），真正写盘放到下一轮
  if (_ck) draftSave(_ck, $('chat-input') ? $('chat-input').value : '');
  closeSearch(); closeMediaGallery(); closeActs(); exitMulti();
  // 原来这里当场把整段聊天写进 IndexedDB：会话一长（200 条）就要卡几秒。现在页面先切走，写盘延后一帧。
  setTimeout(function () { try { if (_ck && generation === accountGeneration && revision === MSG.revision) msgCacheSave(_ck, _cms); } catch (e) {} }, 0);
  clearInterval(GRP.chatT); GRP.chatT = 0;
  clearInterval(GRP.muteT); GRP.muteT = 0;
  clearInterval(GC.tipT); GC.tipT = 0; gcTipHide();
  ['chat-pin-bar', 'chat-jump-bottom', 'chat-jump-unread', 'chat-fail-bar'].forEach(i => { const e = $(i); if (e) e.classList.remove('show'); }); clearTimeout(S._juT); closeTextZoom();
  S._unreadSnap = 0; S._newBelow = 0; S._pinId = ''; S._polls = new Map(); S._reacts = new Map();
  S.conv = null; S.peer = null; S.msgs = []; S.hist = false; S.typingUntil = 0; clearReply();
  document.body.classList.remove('chat-open'); $('emoji-panel').classList.remove('active'); hideSuggest(); closeMenu();
  $('btn-voice-call').style.display = ''; $('btn-video-call').style.display = '';
  try {
    const hd = document.querySelector('#app-view .app-header');
    if (hd) { hd.style.transform = 'translate3d(0,0,0)'; requestAnimationFrame(() => { try { hd.style.transform = ''; } catch (e) {} }); }
  } catch (e) {}
  sched('list');
}
async function pollConv(conv) {
  if (!conv || !sb) return;
  if (document.hidden) return;
  const generation = chatGeneration;
  try {
    const last = S.msgs.length ? ts(S.msgs[S.msgs.length - 1]) : 0;
    const since = new Date((last || now() - 60000) - 5000).toISOString();
    const { data, error } = await sb.from('messages').select('*').eq('conv_key', conv).gt('created_at', since).order('created_at', { ascending: true }).limit(50);
    if (error) throw error;
    if (generation !== chatGeneration || S.conv !== conv) return;
    (data || []).forEach(function (r) {
      const m = confirmedMessage(r);
      if (m.from_acc !== ME() && !S.msgs.some(function (x) { return x.id === m.id; })) onIncoming(m);
      else upsertMsg(m);
    });
  } catch (e) { logErr('poll', e); }
}
async function syncChat() {
  const conv = S.conv, generation = chatGeneration;
  if (!conv || !sb || syncGeneration === generation) return;
  syncGeneration = generation;
  try {
    const known = new Set(S.msgs.filter(m => !m._st).map(m => m.id));
    const pages = [];
    let before = null;
    while (true) {
      const page = await fetchMsgs(conv, before);
      if (generation !== chatGeneration) return;
      pages.push(page);
      if (!known.size || page.length < PAGE || page.some(m => known.has(m.id))) break;
      if (before && compareMessages(page[0], before) >= 0) throw new Error('消息分页没有向前移动');
      before = page[0];
    }
    if (!olderCursor && pages[0].length) { olderCursor = pages[pages.length - 1][0] || pages[0][0]; S.hasMore = pages[pages.length - 1].length >= PAGE; }
    pages.reverse().forEach(page => page.forEach(r => {
      if (r.from_acc !== ME() && !S.msgs.some(x => x.id === r.id)) onIncoming(r);
      else upsertMsg(r);
    }));
    fetchPeerRead(conv);
  } catch (e) { logErr('syncChat', e); }
  finally { if (syncGeneration === generation) syncGeneration = -1; }
}
async function syncEdited() {
  const conv = S.conv, generation = chatGeneration; if (!conv || !sb) return;
  try {
    const since = S.editSince || new Date(Date.now() - 86400000).toISOString();
    const { data, error } = await sb.from('messages').select('*').eq('conv_key', conv).gt('edited_at', since).order('edited_at', { ascending: true }).limit(30);
    if (error || !data || !data.length || generation !== chatGeneration) return;
    let changed = false, peerEdited = null;
    data.forEach(function (r) {
      const m = S.msgs.find(function (x) { return x.id === String(r.id); });
      if (r.type === 'recalled') { upsertMsg(confirmedMessage(r)); }
      else if (m && m.type !== 'recalled' && r.body !== m.body) { if (m.from_acc !== ME()) peerEdited = m.id; m.body = r.body; m.edited_at = r.edited_at; changed = true; }
      S.editSince = r.edited_at;
    });
    if (changed) { chatRender(S.stick); if (peerEdited) { try { toast('对方修改了一条消息'); } catch (e) {} try { const el = msgElOf(peerEdited); if (el) el.classList.add('just-edited'); setTimeout(function () { try { el.classList.remove('just-edited'); } catch (e) {} }, 2200); } catch (e) {} } }
  } catch (e) {}
}
let editWatchAt = 0; const editSeen = new Set();
async function editWatch() {   // 别人改了消息：不管你在不在那个会话里，都要有反应（以前只在打开的那个会话里查，等于“软件内也不提示”）
  if (!sb || !S.me || document.hidden) return;
  const gen = accountGeneration, uid = S.uid;
  // 用「上次时间 - 60 秒」当窗口，不拿本机时钟直接当边界（手机时间快一点就会把新编辑全漏掉，这就是“第二次没横幅”）
  const from = editWatchAt ? (editWatchAt - 60000) : (Date.now() - 180000);
  const since = new Date(from).toISOString();
  editWatchAt = Date.now();
  try {
    const { data, error } = await sb.from('messages').select('*').gt('edited_at', since).order('edited_at', { ascending: true }).limit(50);
    if (gen !== accountGeneration || S.uid !== uid) return;
    if (error || !data || !data.length) return;
    data.forEach(onEditedRow);
  } catch (e) {}
}
function onEditedRow(row) {   // 一条“别人改过的消息”：轮询查到的、实时通道推来的都走这里，用 id@编辑时间 去重，只提示一次
  if (!row || row.from_acc === ME() || !row.edited_at || row.type !== 'text') return;
  if (recallMap(row.conv_key)[row.id]) return;
  const sig = String(row.id) + '@' + String(row.edited_at);
  if (editSeen.has(sig)) return;
  editSeen.add(sig);
  if (editSeen.size > 300) editSeen.delete(editSeen.values().next().value);
  try { LS.set('ch2eds:' + (S.uid || ''), Array.from(editSeen).slice(-200)); } catch (e) {}
  const key = row.conv_key;
  if (key === S.conv) {                               // 正看着这个会话：就地更新 + 闪一下
    const id = String(row.id), m = S.msgs.find(function (x) { return x.id === id; });
    if (m) {
      m.body = row.body; m.edited_at = row.edited_at;
      try { chatRender(S.stick); } catch (e) {}
      try { const el = msgElOf(id); if (el) { el.classList.add('just-edited'); setTimeout(function () { try { el.classList.remove('just-edited'); } catch (e) {} }, 2200); } } catch (e) {}
    }
    return;
  }
  const m = rowToMsg(row);
  const c0 = convOf(key); const latest = !c0 || (Date.parse(row.created_at) >= Date.parse(c0.last_ts || 0));
  if (latest) touchConv(key, '（已编辑）' + previewOf(m), row.created_at, false);   // 只有改的是最新一条才动预览，否则会把最新消息顶掉
  if (!isMuted(key)) { try { inAppBanner(m); } catch (e) {} if (!nightOnAt(new Date())) { try { SFX.recv(false); } catch (e) {} } }   // 免打扰时段不响
}
async function loadOlder() {
  if (S.loadingOlder) return 'busy';
  if (!S.hasMore || !S.conv || !olderCursor) return 'end';
  S.loadingOlder = true; const conv = S.conv, generation = chatGeneration;
  try {
    const rows = await fetchMsgs(conv, olderCursor); if (generation !== chatGeneration) return 'end';
    const have = new Set(S.msgs.map(m => m.id)), add = rows.filter(r => !have.has(r.id));
    S.hasMore = rows.length >= PAGE;
    if (rows.length) olderCursor = rows[0];
    if (add.length) {
      const b = $('chat-messages'), h = b.scrollHeight, t = b.scrollTop;
      S.msgs = add.concat(S.msgs); S.renderLimit = Math.max(S.renderLimit || 200, S.msgs.length); chatRender(false); b.scrollTop = b.scrollHeight - h + t;
    }
    return S.hasMore ? 'ok' : 'end';
  } catch (e) { logErr('older', e); return 'err'; } finally { if (generation === chatGeneration) S.loadingOlder = false; }
}

/* ---- 语音播放 ---- */
const vspeed = () => { try { const v = +LS.get('ch2vs', 1); return (v === 1.5 || v === 2) ? v : 1; } catch (e) { return 1; } };
function paintSpeed() { const b = $('voice-speed'); if (!b) return; const v = vspeed(); b.textContent = v === 1 ? '1.0x' : v + 'x'; }
function cycleSpeed() {
  const order = [1, 1.5, 2], i = order.indexOf(vspeed());
  LS.set('ch2vs', order[(i + 1) % 3]);
  paintSpeed();
  try { if (audioEl) audioEl.playbackRate = vspeed(); } catch (e) {}
}
function stopAudio() { if (audioEl) { try { audioEl.pause(); } catch (e) {} if (audioEl._blobUrl) { try { URL.revokeObjectURL(audioEl._blobUrl); } catch (e) {} audioEl._blobUrl = ''; } audioEl = null; } const id = playingId; playingId = null; if (id) markPlaying(id, false); }
function markPlaying(id, on) {
  const el = msgElOf(id); const v = el && el.querySelector('.voice');
  if (v) { v.classList.toggle('playing', on); if (!on && playingId !== id) { const i = v.querySelector('.vprog i'); if (i) i.style.width = '0'; } }
  const sp = $('voice-speed'); if (sp) sp.style.display = on ? 'block' : 'none';
  if (on) paintSpeed();
}
let voicePointer = null, suppressVoiceClick = null;
function voiceSeek(e, b) {
  if (!audioEl || !isFinite(audioEl.duration) || !audioEl.duration) return;
  const r = b.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  try { audioEl.currentTime = ratio * audioEl.duration; } catch (err) {}
  const bar = b.querySelector('.vprog i'); if (bar) bar.style.width = (ratio * 100).toFixed(1) + '%';
}
function voiceProgress(id, a) {
  const upd = function () {
    if (playingId !== id) return;
    const el = msgElOf(id), bar = el && el.querySelector('.vprog i');
    if (bar && isFinite(a.duration) && a.duration) bar.style.width = (a.currentTime / a.duration * 100).toFixed(1) + '%';
  };
  a.addEventListener('timeupdate', upd);
  return upd;
}
function togglePlay(id, url) {
  if (playingId === id && audioEl) {
    const current = audioEl;
    if (!current.paused) { current.pause(); markPlaying(id, false); }
    else {
      markPlaying(id, true);
      Promise.resolve(current.play()).catch(() => {
        if (audioEl === current) { markPlaying(id, false); toast('无法播放语音，请再点一次'); }
      });
    }
    return;
  }
  stopAudio();
  const src = disp(url);
  const a = new Audio(); audioEl = a; playingId = id; a.preload = 'auto'; a.src = src; a.playbackRate = vspeed(); markPlaying(id, true);
  voiceProgress(id, a);
  const end = () => { if (playingId === id) { playingId = null; audioEl = null; markPlaying(id, false); } };
  a.onended = end;
  let tried = false;
  // 直接播放失败时：先把文件下载成 Blob 再播（绕开服务器返回的类型/分段请求问题），仍失败就说明具体原因
  a.onerror = async () => {
    const code = a.error ? a.error.code : 0;
    logErr('voice-play', 'MediaError ' + code + ' ' + src.slice(0, 120));
    if (tried || playingId !== id || src.indexOf('blob:') === 0) { end(); toast('语音播放失败（错误码 ' + code + '）'); return; }
    tried = true;
    try {
      const r = await fetch(src, { cache: 'no-store' });
      if (!r.ok) { end(); toast('语音文件读取失败（HTTP ' + r.status + '）'); logErr('voice-http', r.status + ' ' + src.slice(0, 120)); return; }
      const buf = await r.arrayBuffer();
      if (playingId !== id) return;
      const typ = /\.m4a(\?|$)/i.test(src) || /\.mp4(\?|$)/i.test(src) ? 'audio/mp4' : /\.webm(\?|$)/i.test(src) ? 'audio/webm' : 'audio/wav';
      const b = new Blob([buf], { type: typ }), u = URL.createObjectURL(b);
      const a2 = new Audio(); a2._blobUrl = u; audioEl = a2; a2.preload = 'auto'; a2.src = u; a2.playbackRate = vspeed();
      const freeU = () => { if (a2._blobUrl) { try { URL.revokeObjectURL(a2._blobUrl); } catch (e) {} a2._blobUrl = ''; } };
      voiceProgress(id, a2);
      a2.onended = () => { end(); freeU(); };
      a2.onerror = () => { end(); freeU(); toast('语音无法解码，请重试'); };
      const p2 = a2.play(); if (p2 && p2.catch) p2.catch(e => { if (e && e.name === 'NotAllowedError') { end(); freeU(); toast('无法播放语音，请再点一次'); } });
    } catch (e) { end(); toast('语音下载失败：网络连不上存储服务'); logErr('voice-fetch', e); }
  };
  const p = a.play(); if (p && p.catch) p.catch(e => { if (e && e.name === 'NotAllowedError') { end(); toast('无法播放语音'); } });
}

/* ================= 录音（优先 AAC/M4A，失败回退 WAV；通话不受影响）================= */
const rec = { state: 'idle', token: 0, ctx: null, stream: null, src: null, proc: null, chunks: [], len: 0, rate: 44100, t0: 0, y0: 0, cancel: false, tm: 0, mr: null, mrChunks: [], mime: '' };
function pickVoiceMime() {
  if (!window.MediaRecorder || !window.MediaRecorder.isTypeSupported) return '';
  const list = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];   // AAC：iPhone/安卓/电脑都能放
  for (const m of list) { try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (e) {} }
  return '';
}
function recProblem() {
  if (iosAppWebview()) return IOS_APP_MSG;
  if (!window.isSecureContext) return '录音需要 https 地址（或 localhost）';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return '当前浏览器不支持录音（微信/QQ 等内置浏览器常见），请用 Safari / Chrome 打开';
  if (!(window.AudioContext || window.webkitAudioContext)) return '当前浏览器不支持录音';
  return '';
}
function recUI(on, text) {
  const o = $('record-overlay'); o.classList.toggle('active', !!on); if (!on) o.classList.remove('cancel');
  if (text) $('record-text').textContent = text;
  $('btn-audio').textContent = on ? '松开 发送' : '按住 说话';
}
function recCleanup() {
  clearInterval(rec.tm);
  try { if (rec.mr && rec.mr.state !== 'inactive') rec.mr.stop(); } catch (e) {}
  try { if (rec.proc) { rec.proc.onaudioprocess = null; rec.proc.disconnect(); } if (rec.src) rec.src.disconnect(); } catch (e) {}
  stopStream(rec.stream);
  try { if (rec.ctx && rec.ctx.state !== 'closed') { const p = rec.ctx.close(); if (p && p.catch) p.catch(() => {}); } } catch (e) {}
  rec.stream = rec.src = rec.proc = rec.ctx = rec.mr = null; rec.chunks = []; rec.len = 0; rec.mrChunks = []; rec.mime = ''; rec.state = 'idle';
  recUI(false);
}
function recAbort() { if (rec.state === 'idle') return; rec.token++; recCleanup(); }
function recTick() {
  const s = (now() - rec.t0) / 1000;
  $('record-overlay').classList.toggle('cancel', rec.cancel);
  $('record-text').textContent = Math.floor(s) + '″  ' + (rec.cancel ? '松开手指，取消发送' : '手指上滑，取消发送');
  if (s >= 60) recEnd(false);
}
function recStart(y) {
  if (rec.state !== 'idle' || !S.conv) return;
  if (!canSendHere()) return;
  musicPause();   // 录语音：音乐先停，不然会录进去
  const pr = recProblem(); if (pr) { toast(pr); return; }
  const token = ++rec.token; rec.state = 'starting'; rec.y0 = y || 0; rec.cancel = false; rec.chunks = []; rec.len = 0; rec.mrChunks = []; rec.mime = ''; rec.mr = null;
  recUI(true, '手指上滑，取消发送');
  let ctx;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC(); rec.ctx = ctx; rec.rate = ctx.sampleRate || 44100;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});   // iOS：必须在手势里创建/恢复
  } catch (e) { logErr('rec-ctx', e); recCleanup(); toast('无法初始化录音'); return; }
  gum({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }, 20000).then(stream => {
    if (token !== rec.token || rec.state !== 'starting') { stopStream(stream); return; }
    try {
      rec.stream = stream;
      const src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = e => { if (rec.state !== 'recording') return; const d = e.inputBuffer.getChannelData(0); rec.chunks.push(new Float32Array(d)); rec.len += d.length; };
      src.connect(proc); proc.connect(ctx.destination); rec.src = src; rec.proc = proc;
      rec.mime = pickVoiceMime();
      if (rec.mime) {
        try {
          const mr = new MediaRecorder(stream, { mimeType: rec.mime, audioBitsPerSecond: 48000 });
          mr.ondataavailable = e => { if (e.data && e.data.size) rec.mrChunks.push(e.data); };
          mr.start(250); rec.mr = mr;
        } catch (e) { logErr('mr-start', e); rec.mime = ''; rec.mr = null; }
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      rec.state = 'recording'; rec.t0 = now(); rec.tm = setInterval(recTick, 200);
    } catch (e) { logErr('rec-start', e); recCleanup(); toast('无法开始录音'); }
  }).catch(e => { if (token !== rec.token) return; logErr('rec-gum', e); recCleanup(); toast('无法录音：' + micError(e)); });
}
function recMove(y) {
  if (rec.state === 'idle') return;
  const next = rec.y0 - y > 60;
  if (next !== rec.cancel) {
    rec.cancel = next;
    $('record-overlay').classList.toggle('cancel', next);
    const s = rec.t0 ? Math.floor((now() - rec.t0) / 1000) : 0;
    $('record-text').textContent = (rec.state === 'recording' ? (s + '″  ') : '') + (next ? '松开手指，取消发送' : '手指上滑，取消发送');
    if ($('btn-audio')) $('btn-audio').textContent = next ? '松开 取消' : '松开 发送';
  }
}
async function recEnd(cancel) {
  if (rec.state === 'idle') return;
  if (rec.state === 'starting') { rec.token++; recCleanup(); if (!cancel) toast('按住时间太短'); return; }
  if (rec.state !== 'recording') return;
  const token = rec.token;
  const dc = cancel || rec.cancel, sec = (now() - rec.t0) / 1000;
  rec.state = 'stopping';
  let blob = null, ext = 'wav', ct = 'audio/wav';
  if (!dc && rec.mr) {
    blob = await new Promise(function (res) {
      let done = false;
      const fin = function () {
        if (done) return; done = true;
        const b = new Blob(rec.mrChunks, { type: (rec.mime || 'audio/mp4').split(';')[0] });
        res(b.size ? b : null);
      };
      try { rec.mr.onstop = fin; if (rec.mr.state !== 'inactive') rec.mr.stop(); else fin(); } catch (e) { fin(); }
      setTimeout(fin, 1800);
    });
    if (blob) {
      if (/mp4/i.test(rec.mime)) { ext = 'm4a'; ct = 'audio/mp4'; }
      else if (/webm/i.test(rec.mime)) { ext = 'webm'; ct = 'audio/webm'; }
    }
  }
  const wav = (!dc && !blob) ? encodeWav(rec.chunks, rec.len, rec.rate) : null;
  recCleanup();
  if (token !== rec.token) return;          // 这期间被取消/关了聊天
  if (dc) { SFX.cancel(); return; }
  if (sec < 0.8) { toast('说话时间太短'); return; }
  if (blob && blob.size) { sendVoice(blob, Math.max(1, Math.round(sec)), ext, ct); return; }
  if (wav && wav.size) { sendVoice(wav, Math.max(1, Math.round(sec)), 'wav', 'audio/wav'); return; }
  toast('录音失败，请再试一次');
}
function encodeWav(chunks, len, srcRate) {
  const target = 12000, ratio = srcRate / target, outLen = Math.max(1, Math.floor(len / ratio));
  const merged = new Float32Array(len); let o = 0, peak = 0;
  for (const c of chunks) { merged.set(c, o); o += c.length; }
  for (let i = 0; i < len; i++) { const a = Math.abs(merged[i]); if (a > peak) peak = a; }
  const gain = peak > 0.0001 ? Math.min(4, 0.9 / peak) : 1;
  const buf = new ArrayBuffer(44 + outLen * 2), v = new DataView(buf);
  const w = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + outLen * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, target, true); v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    const s = Math.floor(i * ratio), e = Math.min(len, Math.max(s + 1, Math.floor((i + 1) * ratio)));
    let sum = 0; for (let j = s; j < e; j++) sum += merged[j];
    let x = (sum / Math.max(1, e - s)) * gain; x = Math.max(-1, Math.min(1, x));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/* ================= 好友 ================= */
let searchT = 0, friendSearchSequence = 0;
async function runSearch(q) {
  const sequence = ++friendSearchSequence, generation = accountGeneration;
  const el = $('search-results'); q = (q || '').trim();
  if (!q) { el.innerHTML = ''; return; }
  const safe = q.replace(/[,%\\()[\]*]/g, ''); if (!safe) { el.innerHTML = ''; return; }
  const likeQ = safe.replace(/_/g, '\\_');
  el.innerHTML = '<div class="empty">搜索中…</div>';
  const acc = safe.toLowerCase(), sel = 'account_id,nickname,avatar_url,signature';
  const isCurrent = () => sequence === friendSearchSequence && generation === accountGeneration && $('search-input').value.trim() === q;
  let ex, fz;
  try {
    [ex, fz] = await Promise.all([
      sb.from('profiles').select(sel).eq('account_id', acc).neq('account_id', ME()).maybeSingle(),
      sb.from('profiles').select(sel).or('account_id.ilike.%' + likeQ + '%,nickname.ilike.%' + likeQ + '%').neq('account_id', ME()).order('account_id').limit(20)
    ]);
  } catch (e) {
    if (isCurrent()) el.textContent = '搜索失败，请检查网络后重试';
    return;
  }
  if (!isCurrent()) return;
  if (fz.error && (ex.error || !ex.data)) { el.innerHTML = '<div class="empty">搜索失败，请重试</div>'; return; }
  const rows = [];
  if (!ex.error && ex.data) rows.push(ex.data);
  const rank = p => p.account_id === acc ? 0 : String(p.account_id).indexOf(acc) === 0 ? 1 : String(p.nickname || '').toLowerCase() === acc ? 2 : String(p.nickname || '').toLowerCase().indexOf(acc) === 0 ? 3 : 4;
  (fz.data || []).slice().sort((a, b) => rank(a) - rank(b)).forEach(p => { if (!rows.some(x => x.account_id === p.account_id)) rows.push(p); });
  const data = rows.filter(p => !isBlocked(p.account_id)).slice(0, 20);
  if (!data.length) { el.innerHTML = '<div class="quiet-empty"><div class="qe-t">未找到匹配结果</div><div class="qe-s">未找到包含「' + esc(q || '') + '」的用户，可检查拼写或更换关键词。</div></div>'; return; }
  data.forEach(p => { S.profiles[p.account_id] = Object.assign({}, S.profiles[p.account_id] || {}, p); });
  el.innerHTML = data.map(p => '<div class="search-result">' + avatarHTML(p.nickname, p.avatar_url, isOnline(p.account_id), p.account_id) +
    '<div class="name"><div class="name-main">' + esc(p.nickname) + (p.account_id === acc ? '<span class="exact-tag">账号</span>' : '') + '</div><div class="name-sub">@' + esc(p.account_id) + '</div></div>' +
    '<div class="row-actions">' + (S.friends.includes(p.account_id) ? '<button class="btn-primary act-chat" data-acc="' + esc(p.account_id) + '">聊天</button>' : '<button class="btn-primary act-add" data-acc="' + esc(p.account_id) + '">加好友</button>') + '</div></div>').join('');
}
async function addFriend(btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  const generation = accountGeneration, acc = btn.dataset.acc;
  let data, error;
  try { ({ data, error } = await sb.rpc('send_friend_request', { p_to: acc })); }
  catch (e) { error = e; }
  if (generation !== accountGeneration || btn.dataset.acc !== acc) { btn.disabled = false; return; }
  if (error) { btn.disabled = false; toast('发送失败：' + error.message); return; }
  if (data === 'ok' || data === 'exists') { btn.textContent = '已发送'; if (data === 'exists') toast('请求已发送过，等待对方处理'); else firePush('req', acc); }
  else if (data === 'friends' || data === 'accepted') { btn.textContent = '已是好友'; resync(); }
  else { btn.disabled = false; toast('无法发送（' + data + '）'); }
}
const pendingFriendRequests = new Map();
async function respondToRequest(id, accept) {
  id = String(id);
  if (pendingFriendRequests.has(id)) return;
  const generation = accountGeneration, to = ME();
  pendingFriendRequests.set(id, generation);
  const action = accept ? '接受' : '拒绝';
  try {
    const r = accept
      ? await sb.rpc('accept_friend_request', { p_req_id: id })
      : await sb.from('friend_requests').update({ status: 'declined' })
        .eq('id', id).eq('to_acc', to).eq('status', 'pending').select('id').maybeSingle();
    if (generation !== accountGeneration) return;
    if (r.error) throw r.error;
    if (!accept && !r.data) {
      await resync();
      if (generation === accountGeneration) toast('该申请状态已变化，请刷新后查看');
      return;
    }
    S.requests = S.requests.filter(r => String(r.id) !== id); sched('reqs');
    if (accept) resync();
  } catch (e) {
    if (generation === accountGeneration) toast(action + '失败：' + (e.message || '请检查网络后重试'));
  } finally {
    if (pendingFriendRequests.get(id) === generation) pendingFriendRequests.delete(id);
  }
}
function acceptRequest(id) { return respondToRequest(id, true); }
function declineRequest(id) { return respondToRequest(id, false); }
function confirmRemoveFriend(acc) {
  openActs('删除好友“' + peerName(acc) + '”（@' + acc + '）？\n删除后双方都要重新加好友才能聊天', [{ label: '删除好友', danger: true, fn: () => removeFriend(acc) }, { label: '取消', fn: null }]);
}
async function removeFriend(acc) {
  const generation = accountGeneration;
  let error;
  try { ({ error } = await sb.rpc('remove_friendship', { p_me: ME(), p_peer: acc })); }
  catch (e) { error = e; }
  if (generation !== accountGeneration) return;
  if (error) { toast('删除失败：' + error.message); return; }
  bcast('u:' + acc, 'fr', {});
  S.friends = S.friends.filter(a => a !== acc);
  if (S.remarks) delete S.remarks[acc];
  if (FBG && FBG[acc]) { delete FBG[acc]; LS.set('ch2fbg:' + S.uid, FBG); }
  if (S.mperm) delete S.mperm[acc];
  if (S.peer === acc && !isGroupKey(S.conv)) closeChat();
  if (pfAcc === acc) renderProfile();
  sched('contacts'); resync();
}
/* ================= 黑名单 / 拉黑 ================= */
function isBlocked(acc) { return !!acc && S.blocks && S.blocks.has(acc); }
function paintBlocksBtn() { setBtnVal('btn-blocks', '黑名单', S.blocks && S.blocks.size ? (S.blocks.size + ' 人') : ''); }
async function loadBlocks() {
  if (!sb || !S.uid) return;
  const generation = accountGeneration;
  try {
    const { data, error } = await sb.rpc('my_blocks');
    if (generation !== accountGeneration || error) return;
    S.blocks = new Set((data || []).map(x => x.account_id).filter(Boolean));
    paintBlocksBtn();
    if (pfAcc) renderProfile();
  } catch (e) {}
}
async function blockUser(acc) {
  if (!sb || !S.uid || !acc || acc === ME()) return;
  const generation = accountGeneration;
  try {
    const { error } = await sb.rpc('block_user', { p_target: acc });
    if (generation !== accountGeneration) return;
    if (error) { toast('拉黑失败：' + (error.message || '请先运行最新的数据库安全与拉黑脚本')); return; }
    S.blocks.add(acc); paintBlocksBtn();
    if (Array.isArray(MO.list)) { MO.list = MO.list.filter(m => m && m.author_acc !== acc); MO.sig = ''; if ($('tab-moments')?.classList.contains('active')) renderMoments(); }
    toast('已将 ' + peerName(acc) + ' 加入黑名单');
    if (pfAcc === acc) renderProfile();
    sched('contacts'); sched('list');
  } catch (e) { toast('拉黑失败：' + (e.message || e)); }
}
async function unblockUser(acc) {
  if (!sb || !S.uid || !acc) return;
  const generation = accountGeneration;
  try {
    const { error } = await sb.rpc('unblock_user', { p_target: acc });
    if (generation !== accountGeneration) return;
    if (error) { toast('解除拉黑失败：' + (error.message || '')); return; }
    S.blocks.delete(acc); paintBlocksBtn(); MO.sig = '';
    toast('已将 ' + peerName(acc) + ' 移出黑名单');
    if (pfAcc === acc) renderProfile();
    sched('contacts'); sched('list');
  } catch (e) { toast('解除拉黑失败：' + (e.message || e)); }
}
function confirmBlockToggle(acc) {
  if (!acc || acc === ME()) return;
  if (isBlocked(acc)) {
    openActs('要把 ' + peerName(acc) + ' 移出黑名单吗？', [
      { label: '解除拉黑', fn: () => unblockUser(acc) },
      { label: '取消', fn: null }
    ]);
  } else {
    openActs('拉黑 ' + peerName(acc) + ' 后，双方无法互发私聊、通话、好友申请，也看不见彼此朋友圈。确定吗？', [
      { label: '确定拉黑', danger: true, fn: () => blockUser(acc) },
      { label: '取消', fn: null }
    ]);
  }
}
async function openBlockList() {
  if (!sb || !S.uid) return;
  const gen = accountGeneration, uid = S.uid;
  try {
    const { data, error } = await sb.rpc('my_blocks');
    if (gen !== accountGeneration || S.uid !== uid) return;
    if (error) { toast('读取黑名单失败：请先运行最新数据库脚本'); return; }
    const rows = data || [];
    S.blocks = new Set(rows.map(x => x.account_id).filter(Boolean)); paintBlocksBtn();
    const items = rows.map(x => ({
      label: (x.nickname || x.account_id) + '（@' + x.account_id + '） · 点此解除',
      fn: () => confirmBlockToggle(x.account_id)
    }));
    if (!items.length) items.push({ label: '黑名单里还没有人', fn: null });
    items.push({ label: '关闭', fn: null });
    openActs('黑名单（' + rows.length + '）', items);
  } catch (e) { toast('读取黑名单失败'); }
}

/* ================= 通话 ================= */
function envProblem() {
  if (iosAppWebview()) return IOS_APP_MSG;
  if (!window.isSecureContext) return '通话需要 https 地址（或 localhost）';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return '当前浏览器不支持通话（微信/QQ 等内置浏览器常见），请用 Safari / Chrome 打开';
  if (typeof RTCPeerConnection === 'undefined') return '当前浏览器不支持 WebRTC 通话';
  return '';
}
let sigSeq = 0;
const sqOf = () => ME() + ':' + now().toString(36) + (++sigSeq).toString(36);
function dbSignal(peer, payload, keep) {
  if (S.noSigDb || !sb) return Promise.resolve(false);
  if (keep) return restRpc('send_signal', { p_to: peer, p_payload: payload });   // 页面关闭时：用 keepalive 请求，关掉也能发出去
  return sb.rpc('send_signal', { p_to: peer, p_payload: payload }).then(r => {
    if (r && r.error) { if (isMissingFn(r.error)) S.noSigDb = true; logErr('send_signal', r.error); return false; }
    return true;
  }, e => { logErr('send_signal', e); return false; });
}
async function sig(peer, t, data) {
  const p = Object.assign({ t, from: ME(), sq: sqOf() }, data);
  const [a, b] = await Promise.all([bcast('u:' + peer, 'sig', p), dbSignal(peer, p)]);
  return a || b;
}
function restRpc(fn, body) {   // 直接发 HTTP（带 keepalive），用于页面关闭的那一刻
  if (!S.token) return Promise.resolve(false);
  try {
    return fetch(API_URL + '/rest/v1/rpc/' + fn, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: 'Bearer ' + S.token }, body: JSON.stringify(body || {}) })
      .then(r => r.ok, () => false);
  } catch (e) { return Promise.resolve(false); }
}
let lastPr = null;
function announcePresence(on, keep) {   // 在线状态变化了才发：上线 / 下线各通知好友一次
  if (!S.me || !S.token || lastPr === on) return;
  lastPr = on;
  const p = { t: 'pr', from: ME(), on: on ? 1 : 0, n: now(), sq: sqOf() };
  S.friends.forEach(a => { if (!a || a === ME()) return; bcast('u:' + a, 'pr', p, keep); dbSignal(a, p, keep); });
}
const prLast = {}, prAt = {};
function onPresence(p) {
  if (!p || typeof p.from !== 'string' || !S.friends.includes(p.from) || sigDup(p)) return;
  const n = +p.n || 0; if (n && prLast[p.from] && n <= prLast[p.from]) return;   // 两条路到达顺序可能颠倒：只认更新的
  prLast[p.from] = n; prAt[p.from] = { on: !!p.on, t: now() };
  if (p.on) S.fbOnline.add(p.from); else { S.fbOnline.delete(p.from); S.online.delete(p.from); }
  sched('list'); sched('contacts'); sched('title');
}
const sigSeen = new Set();
function sigDup(p) {
  if (!p || typeof p.sq !== 'string') return false;
  if (sigSeen.has(p.sq)) return true;
  sigSeen.add(p.sq); if (sigSeen.size > 600) { const a = Array.from(sigSeen).slice(-300); sigSeen.clear(); a.forEach(x => sigSeen.add(x)); }
  return false;
}
const QUAL = { hd1080: { w: 1920, h: 1080, fps: 30, br: 4000000, name: '超清' }, hd: { w: 1280, h: 720, fps: 30, br: 2500000, name: '清晰' }, sd: { w: 854, h: 480, fps: 30, br: 1000000, name: '流畅' } };
function loadQ() { const q = LS.get('callq', 'hd'); return QUAL[q] ? q : 'hd'; }
function vcons(call, facing) {
  const q = QUAL[call.q] || QUAL.hd;
  return { facingMode: { ideal: facing || call.facing || 'user' }, width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: 30 } };
}
function mkCall(peer, video, caller, id) {
  return { id: id || uuid(), peer, video, caller, pc: null, local: null, remote: null, connected: false, startedAt: 0, candBuf: [], candT: 0, timers: [], dcT: 0, clock: 0, muted: false, camOff: false, ended: false, facing: 'user', q: loadQ(), statsT: 0, prevStats: null, flipping: false };
}
function ctimer(call, fn, ms) { const t = setTimeout(fn, ms); call.timers.push(t); return t; }
function clearTimers(call) { call.timers.forEach(clearTimeout); call.timers = []; }
function setCallStatus(t) { $('call-status').textContent = t; }
let wl = null;
async function wakeOn() {
  if (!navigator.wakeLock || wl) return;
  try {
    const l = await navigator.wakeLock.request('screen');
    if (!S.call) { try { l.release(); } catch (e) {} return; }
    wl = l; if (l.addEventListener) l.addEventListener('release', () => { if (wl === l) wl = null; });
  } catch (e) { logErr('wakeLock', e); }
}
function wakeOff() { const l = wl; wl = null; try { if (l) l.release(); } catch (e) {} }
function showCallUI(call, status) {
  wakeOn();
  clearTimeout(S.callHideT);
  $('call-name').textContent = peerName(call.peer); setCallStatus(status);
  $('remote-video').style.display = call.video ? 'block' : 'none';
  $('local-video').style.display = call.video ? 'block' : 'none';
  $('btn-cam').style.display = call.video ? '' : 'none';
  $('btn-mute').classList.remove('off'); $('btn-cam').classList.remove('off'); $('call-tip').style.display = 'none';
  $('call-avatar').innerHTML = avatarHTML(nickOf(call.peer), avatarOf(call.peer), false, call.peer);
  $('call-ui').classList.remove('connected', 'swap'); $('call-ui').classList.toggle('video', !!call.video); $('call-stats').classList.remove('show'); $('call-sig').className = 'l4';
  const _sp = $('call-speak'); if (_sp) { _sp.textContent = ''; _sp.classList.remove('on'); }
  $('call-ui').classList.add('active');
}
function hideCallUI() {
  SFX.ringStop();
  $('call-ui').classList.remove('active', 'connected', 'video', 'swap'); $('call-stats').classList.remove('show');
  $('remote-video').srcObject = null; $('local-video').srcObject = null; $('remote-audio').srcObject = null; $('remote-audio')._key = '';
  const _sp = $('call-speak'); if (_sp) { _sp.textContent = ''; _sp.classList.remove('on'); }
}
function playEl(el) { try { const p = el.play(); if (p && p.catch) p.catch(() => { $('call-tip').style.display = 'block'; }); } catch (e) {} }
/* 声音只由 remote-audio 播放（它只装对方的声音轨道，轨道一变就换一个新的流，iPhone 才会跟着更新）；
   画面元素 remote-video 一直静音，避免两个元素同时放同一路声音（iPhone 上会出问题） */
function attachRemote(call) {
  if (!call.remote) return;
  const a = $('remote-audio'), at = call.remote.getAudioTracks(), key = at.map(t => t.id).join(',');
  if (at.length && a._key !== key) { a.srcObject = new MediaStream(at); a._key = key; }
  a.muted = false; a.volume = 1; if (at.length) playEl(a);
  if (call.video) { const v = $('remote-video'); v.muted = true; if (v.srcObject !== call.remote) v.srcObject = call.remote; playEl(v); }
}
async function getMedia(call) {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const fail = e => e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'NotFoundError' && false);
  if (call.video) {
    try { return await gum({ audio, video: vcons(call) }, 30000); }
    catch (e) {
      if (S.call !== call || call.ended || fail(e)) throw e;
      try { return await gum({ audio, video: { facingMode: 'user' } }, 30000); } catch (e2) { if (S.call !== call || call.ended || fail(e2)) throw e2; }
    }
    if (S.call !== call || call.ended) throw new Error('已取消');
    try {
      const s = await gum({ audio }, 30000);
      if (S.call !== call) { stopStream(s); return s; }
      call.video = false;
      $('remote-video').style.display = 'none'; $('local-video').style.display = 'none'; $('btn-cam').style.display = 'none'; $('call-ui').classList.remove('video');
      toast('摄像头不可用，已切换为语音通话'); return s;
    } catch (e3) { throw e3; }
  }
  return await gum({ audio, video: false }, 30000);
}
function vSender(call) { return call.pc && call.pc.getSenders().find(x => x.track && x.track.kind === 'video'); }
const relaySave = () => LS.get('ch2relaysave2', false) === true;   // 默认关：走中转也不降画质，想省流量由用户自己打开
const saving = call => !!(call && call.relay && relaySave());
function aSender(call) { return call.pc && call.pc.getSenders().find(x => x.track && x.track.kind === 'audio'); }
async function applyAudioParams(call) {
  const want = saving(call) ? 24000 : 0;
  if ((call._aBr || 0) === want) return;            // 没有变化就不碰声音发送设置（默认一次都不会改）
  const sd = aSender(call); if (!sd || !sd.getParameters || !sd.setParameters) return;
  try {
    const pr = sd.getParameters();
    if (!pr.encodings || !pr.encodings.length) return;
    if (want) pr.encodings[0].maxBitrate = want; else delete pr.encodings[0].maxBitrate;
    await sd.setParameters(pr); call._aBr = want;
  } catch (e) { logErr('setParameters-a', e); }
}
async function applyCallParams(call) { await applyAudioParams(call); await applyVideoParams(call); }
async function applyVideoParams(call) {
  if (!call.video || !call.pc) return;
  const q = QUAL[call.q] || QUAL.hd;
  const vt = call.local && call.local.getVideoTracks()[0];
  try { if (vt && 'contentHint' in vt) vt.contentHint = call.q === 'sd' ? 'motion' : 'detail'; } catch (e) {}
  const sd = vSender(call); if (!sd || !sd.getParameters || !sd.setParameters) return;
  try {
    const pr = sd.getParameters();
    if (!pr.encodings || !pr.encodings.length) pr.encodings = [{}];
    if (saving(call)) {                                         // 走中转：约 300kbps、分辨率减半，节省中转额度
      pr.encodings[0].maxBitrate = 300000; pr.encodings[0].scaleResolutionDownBy = 2; pr.encodings[0].maxFramerate = Math.min(q.fps, 24);
      try { pr.degradationPreference = 'balanced'; } catch (e) {}
    } else {                                                    // 直连：按画质设置，不限
      pr.encodings[0].maxBitrate = q.br; pr.encodings[0].scaleResolutionDownBy = 1; pr.encodings[0].maxFramerate = q.fps;
      try { pr.degradationPreference = call.q === 'sd' ? 'balanced' : 'maintain-resolution'; } catch (e) {}
    }
    await sd.setParameters(pr);
  } catch (e) { logErr('setParameters', e); }
}
async function setQuality(call, key) {
  if (!QUAL[key]) return;
  call.q = key; LS.set('callq', key); $('btn-q').textContent = '画质：' + QUAL[key].name;
  const vt = call.local && call.local.getVideoTracks()[0], q = QUAL[key];
  if (vt && vt.applyConstraints) { try { await vt.applyConstraints({ width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps, max: 30 } }); } catch (e) { logErr('applyConstraints', e); } }
  await applyVideoParams(call);
}
async function flipCam(call) {
  if (!call || call.flipping || !call.video || call.ended || !call.local) return;
  const old = call.local.getVideoTracks()[0]; if (!old) return;
  call.flipping = true;
  const prevFacing = call.facing, next = prevFacing === 'user' ? 'environment' : 'user';
  const wasOff = call.camOff;
  try { old.stop(); } catch (e) {}                 // iOS 不允许同时打开两个摄像头：先关旧的
  let nt = null, used = next;
  try { nt = (await gum({ video: vcons(call, next) }, 15000)).getVideoTracks()[0]; }
  catch (e) {
    logErr('flipCam', e);
    try { nt = (await gum({ video: vcons(call, prevFacing) }, 15000)).getVideoTracks()[0]; used = prevFacing; toast('无法切换摄像头，已恢复原摄像头'); } catch (e2) { logErr('flipCam-restore', e2); }
  }
  if (call.ended || S.call !== call) { if (nt) try { nt.stop(); } catch (e) {} call.flipping = false; return; }
  if (!nt) { call.flipping = false; toast('摄像头出错，已关闭视频'); call.camOff = true; $('btn-cam').classList.add('off'); return; }
  try {
    nt.enabled = !wasOff;
    const sd = vSender(call) || (call.pc && call.pc.getSenders().find(x => !x.track && x.dtmf === undefined));
    if (sd) await sd.replaceTrack(nt);
    try { call.local.removeTrack(old); } catch (e) {}
    call.local.addTrack(nt);
    call.facing = used;
    const lv = $('local-video'); lv.muted = true; lv.srcObject = call.local; playEl(lv);
    lv.classList.toggle('mirror', used === 'user');
    await applyVideoParams(call);
  } catch (e) { logErr('flipCam-replace', e); toast('切换失败，请再试一次'); }
  call.flipping = false;
}
function sigLevel(loss, rtt, br) {
  if (rtt == null && loss == null) return 4;
  let l = 4;
  if (loss != null) { if (loss > 8) l = Math.min(l, 1); else if (loss > 4) l = Math.min(l, 2); else if (loss > 1.5) l = Math.min(l, 3); }
  if (rtt != null) { if (rtt > 600) l = Math.min(l, 1); else if (rtt > 350) l = Math.min(l, 2); else if (rtt > 180) l = Math.min(l, 3); }
  return l;
}
async function pollStats(call) {
  if (!call.pc || call.ended || S.call !== call || !call.connected) return;
  let rep; try { rep = await call.pc.getStats(); } catch (e) { return; }
  const now0 = Date.now(), cur = { t: now0, rx: 0, tx: 0, lost: 0, rcv: 0 };
  let inV = null, outV = null, pair = null, byId = {};
  rep.forEach(r => { byId[r.id] = r; });
  rep.forEach(r => {
    if (r.type === 'inbound-rtp') { cur.rx += r.bytesReceived || 0; cur.lost += r.packetsLost || 0; cur.rcv += r.packetsReceived || 0; if (r.kind === 'video') inV = r; }
    else if (r.type === 'outbound-rtp') { cur.tx += r.bytesSent || 0; if (r.kind === 'video') outV = r; }
    else if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded' && (!pair || (r.bytesReceived || 0) + (r.bytesSent || 0) > (pair.bytesReceived || 0) + (pair.bytesSent || 0))) pair = r;
  });
  rep.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId && byId[r.selectedCandidatePairId]) pair = byId[r.selectedCandidatePairId]; });
  const pv = call.prevStats; call.prevStats = cur;
  let rxK = null, txK = null, lossP = null;
  if (pv && cur.t > pv.t) {
    const dt = (cur.t - pv.t) / 1000;
    rxK = Math.max(0, (cur.rx - pv.rx) * 8 / dt / 1000); txK = Math.max(0, (cur.tx - pv.tx) * 8 / dt / 1000);
    const dl = Math.max(0, cur.lost - pv.lost), dr = Math.max(0, cur.rcv - pv.rcv);
    lossP = dl + dr > 0 ? dl * 100 / (dl + dr) : 0;
  }
  const rtt = pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
  let route = '';
  if (pair) {
    const lc = byId[pair.localCandidateId], rc = byId[pair.remoteCandidateId];
    route = (lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay') ? '中转' : '直连';
  }
  if (route && now0 - (call.relayChk || 0) >= 4000) {         // 每 4 秒复查一次是否走中转
    call.relayChk = now0;
    const relay = route === '中转';
    if (relay !== !!call.relay) {
      call.relay = relay; applyCallParams(call);
      if (relay && relaySave() && !call.relayTold) { call.relayTold = true; toast('正在走中转服务器：已自动降低码率，节省中转流量'); }
    }
  }
  call.stat = { rxK, txK, lossP, rtt, route, rxRes: inV && inV.frameWidth ? inV.frameWidth + '×' + inV.frameHeight : '', rxFps: inV && inV.framesPerSecond != null ? Math.round(inV.framesPerSecond) : null, txRes: outV && outV.frameWidth ? outV.frameWidth + '×' + outV.frameHeight : '', txFps: outV && outV.framesPerSecond != null ? Math.round(outV.framesPerSecond) : null, limit: outV && outV.qualityLimitationReason && outV.qualityLimitationReason !== 'none' ? outV.qualityLimitationReason : '' };
  const lv = pv ? sigLevel(lossP, rtt) : 4;
  const sg = $('call-sig'); sg.className = 'l' + lv;
  if ($('call-stats').classList.contains('show')) renderStats(call);
}
function renderStats(call) {
  const x = call.stat; if (!x) { $('call-stats').textContent = '统计中…'; return; }
  const k = v => v == null ? '-' : v >= 1000 ? (v / 1000).toFixed(1) + ' Mbps' : Math.round(v) + ' kbps';
  const lim = { bandwidth: '带宽不足', cpu: '设备性能不足', other: '受限' };
  let t = '';
  if (call.video) t += '收 ' + (x.rxRes || '-') + ' · ' + (x.rxFps == null ? '-' : x.rxFps) + 'fps · ' + k(x.rxK) + '\n发 ' + (x.txRes || '-') + ' · ' + (x.txFps == null ? '-' : x.txFps) + 'fps · ' + k(x.txK) + (x.limit ? '（' + (lim[x.limit] || x.limit) + '）' : '') + '\n';
  else t += '收 ' + k(x.rxK) + ' · 发 ' + k(x.txK) + '\n';
  t += '延迟 ' + (x.rtt == null ? '-' : x.rtt + 'ms') + ' · 丢包 ' + (x.lossP == null ? '-' : x.lossP.toFixed(1) + '%') + ' · ' + (x.route || '-');
  if (saving(call)) t += '\n中转省流量中：视频约 300kbps、分辨率减半，语音约 24kbps';
  else if (call.relay) t += '\n走中转：保持你选的画质（会用中转额度；想省流量可在“我 → 中转省流量”打开）';
  const el = $('call-stats'); el.textContent = t; el.style.whiteSpace = 'pre-line';
}
/* ---- 谁在讲话：Web Audio 分析音量，超过阈值就亮起来 ---- */
const SPK = { ctx: null };
function spkCtx() {
  try {
    if (!SPK.ctx) SPK.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (SPK.ctx.state === 'suspended') SPK.ctx.resume();
    return SPK.ctx;
  } catch (e) { return null; }
}
function spkMeter(stream) {
  try {
    if (!stream || !stream.getAudioTracks().length) return null;
    const a = spkCtx(); if (!a) return null;
    const src = a.createMediaStreamSource(stream);
    const an = a.createAnalyser(); an.fftSize = 512; an.smoothingTimeConstant = .65;
    src.connect(an);
    return { an: an, buf: new Uint8Array(an.frequencyBinCount), src: src };
  } catch (e) { return null; }
}
function spkLevel(m) {
  if (!m) return 0;
  m.an.getByteFrequencyData(m.buf);
  let s = 0; for (let i = 0; i < m.buf.length; i++) s += m.buf[i];
  return s / m.buf.length;
}
function spkStop(m) { try { if (m && m.src) m.src.disconnect(); } catch (e) {} }
function startCallSpeak(call) {
  if (!call || call.spkT) return;
  call.spkT = setInterval(function () {
    if (S.call !== call || call.ended) { clearInterval(call.spkT); call.spkT = 0; return; }
    // iPhone：通话中再开一个音频分析器去听麦克风，可能让系统的回声消除失效（外放时就是持续的啸叫/提示音），所以 iPhone 上不做“谁在讲话”检测
    if (!isIOS() && !call.spkR && call.remote && call.remote.getAudioTracks().length) call.spkR = spkMeter(call.remote);
    if (!isIOS() && !call.spkL && call.local) call.spkL = spkMeter(call.local);
    const el = $('call-speak'); if (!el) return;
    const r = spkLevel(call.spkR), l = spkLevel(call.spkL);
    const t = r > 14 ? '对方正在讲话' : (l > 16 ? '你在讲话' : '');
    if (el.textContent !== t) el.textContent = t;
    el.classList.toggle('on', !!t);
  }, 180);
}
function makePC(call) {
  const pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
  call.pc = pc;
  pc.onicecandidate = e => { if (e.candidate) queueCand(call, e.candidate.toJSON ? e.candidate.toJSON() : e.candidate); else flushCand(call); };
  pc.ontrack = e => {
    const s = e.streams && e.streams[0];
    if (s) call.remote = s;
    else { if (!call.remote) call.remote = new MediaStream(); if (e.track && !call.remote.getTracks().some(t => t.id === e.track.id)) call.remote.addTrack(e.track); }
    if (e.track) e.track.onunmute = () => { if (S.call === call && !call.ended) attachRemote(call); };   // 对方的声音真正开始到达时再播一次
    attachRemote(call);
  };
  pc.onconnectionstatechange = () => onPcState(call);
  pc.oniceconnectionstatechange = () => onPcState(call);
  call.local.getTracks().forEach(t => pc.addTrack(t, call.local));
  if (call.video) { const lv = $('local-video'); lv.muted = true; lv.srcObject = call.local; lv.classList.toggle('mirror', call.facing === 'user'); playEl(lv); applyVideoParams(call); $('btn-q').textContent = '画质：' + (QUAL[call.q] || QUAL.hd).name; }
  return pc;
}
function queueCand(call, c) { call.candBuf.push(c); if (!call.candT) call.candT = setTimeout(() => flushCand(call), 100); }
function flushCand(call) {
  clearTimeout(call.candT); call.candT = 0;
  if (!call.candBuf.length || call.ended) return;
  const c = call.candBuf; call.candBuf = []; sig(call.peer, 'ice', { id: call.id, c });
}
async function flushPendingIce(call) {
  const list = S.pendingIce[call.id]; delete S.pendingIce[call.id];
  if (!list || !call.pc) return;
  for (const c of list) { try { await call.pc.addIceCandidate(c); } catch (e) {} }
}
function onPcState(call) {
  if (call.ended || S.call !== call || !call.pc) return;
  let st = call.pc.connectionState; if (!st || st === 'new') st = call.pc.iceConnectionState; if (st === 'completed') st = 'connected';
  if (st === 'connected') {
    clearTimeout(call.dcT);
    if (!call.connected) {
      call.connected = true; call.startedAt = now(); clearTimers(call);
      SFX.backStop(); SFX.connect(); SFX.hold(true); $('call-ui').classList.add('connected'); attachRemote(call);
      startCallSpeak(call);   // “对方正在讲话”
      const tick = () => setCallStatus(fmtDur(Math.floor((now() - call.startedAt) / 1000)));
      tick(); call.clock = setInterval(tick, 500);
      applyCallParams(call); clearInterval(call.statsT); call.statsT = setInterval(() => pollStats(call), 2000); setTimeout(() => pollStats(call), 600);
    }
  } else if (st === 'disconnected') {
    if (call.connected) setCallStatus('网络不稳定，重连中…');
    clearTimeout(call.dcT);
    call.dcT = setTimeout(() => {
      if (S.call !== call || !call.pc) return;
      const s2 = call.pc.connectionState || call.pc.iceConnectionState;
      if (s2 === 'disconnected' || s2 === 'failed') endCall('网络中断', true);
    }, 8000);
  } else if (st === 'failed') {
    endCall(call.connected ? '网络中断' : '连接失败，请双方切换网络后重拨', true);
  }
}
async function startCall(video) {
  if (S.call || S.incoming || !S.peer) return;
  musicPause();
  if (GC.on) { toast('你在群语音里，先退出再打单聊电话'); return; }
  if (isGroupKey(S.conv)) { gcStart(); return; }
  if (isBlocked(S.peer)) { toast('你已拉黑对方，请先在「我 → 黑名单」中解除拉黑'); return; }
  const pr = envProblem(); if (pr) { toast(pr); return; }
  if (PERM.mic === 'denied' || (video && PERM.cam === 'denied')) { callPermGuide(video); return; }
  if (!S.rt.user && S.noSigDb) { toast('通话服务暂时连不上，请换个网络重试，也可以在「我」里查看环境诊断'); return; }
  const call = mkCall(S.peer, !!video, true); S.call = call;
  try { window.__chatterNativeApi && window.__chatterNativeApi.startCallAudio && window.__chatterNativeApi.startCallAudio(); } catch (e) {}
  showCallUI(call, '正在呼叫…'); SFX.backStart();
  try {
    const ice = turns().length ? Promise.resolve() : loadIceConfig();
    call.local = await getMedia(call); refreshPerm();
    if (S.call !== call || call.ended) { stopStream(call.local); call.local = null; return; }
    await ice;
    if (S.call !== call || call.ended) { stopStream(call.local); call.local = null; return; }
    const pc = makePC(call);
    const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    if (S.call !== call || call.ended) { stopStream(call.local); call.local = null; return; }
    call.inviteSent = true;
    const ok = await sig(call.peer, 'invite', { id: call.id, video: call.video, sdp: { type: offer.type, sdp: offer.sdp } });
    if (S.call !== call) return;
    if (!ok) throw new Error('信令发送失败，请检查网络');
    firePush('call', call.peer, call.id);   // 对方 App 关着：推送“xx 邀请你语音通话”
    ctimer(call, () => { if (S.call === call && !call.connected) endCall('对方未接听', true); }, 45000);
  } catch (e) { logErr('startCall', e); if (S.call === call) endCall('无法发起通话：' + micError(e), false); }
}
async function onInvite(p) {
  if (!p.sdp || typeof p.sdp.sdp !== 'string') return;
  if (!S.friends.includes(p.from) || isBlocked(p.from)) return;
  if (GC.on) { toast(peerName(p.from) + ' 来电，你正在群语音中'); sig(p.from, 'busy', { id: p.id }); return; }
  if (S.incoming && S.incoming.id === p.id) return;
  if (S.call && S.call.id === p.id) return;
  // Use the same winning call ID on both devices when they dial each other.
  if (S.call?.caller && !S.call.connected && S.call.peer === p.from && p.id < S.call.id) endCall('', false, true);
  if (S.call || S.incoming) { if (S.call && S.call.peer !== p.from) toast(peerName(p.from) + ' 来电，你正在通话中'); sig(p.from, 'busy', { id: p.id }); return; }
  // 不再查 signals 表：该表对登录用户不可读、且信令取完即删；只认好友 + 一次性 id
  S.incoming = { id: p.id, from: p.from, video: !!p.video, sdp: p.sdp };
  musicPause();   // 来电：音乐先停（铃声和通话不跟音乐叠在一起）
  $('incoming-name').textContent = peerName(p.from); $('incoming-avatar').innerHTML = avatarHTML(nickOf(p.from), avatarOf(p.from), false, p.from); $('incoming-type').textContent = p.video ? '邀请你视频通话…' : '邀请你语音通话…';
  navPanel?.frame.contentWindow?.pauseChatterNavigation?.();
  $('incoming-ui').classList.add('active');
  try { if (navigator.vibrate) navigator.vibrate([300, 200, 300, 200, 300]); } catch (e) {}
  closeNotes(t => t === 'c:' + p.from);
  if (document.hidden) localNote(peerName(p.from), p.video ? '邀请你视频通话' : '邀请你语音通话', 'c:' + p.from, './#call=' + p.from, true);
  SFX.ringStart();
  clearTimeout(S.incTimer); S.incTimer = setTimeout(() => { if (S.incoming && S.incoming.id === p.id) { clearIncoming(); delete S.pendingIce[p.id]; } }, 40000);
}
function clearIncoming() { SFX.ringStop(); clearTimeout(S.incTimer); S.incoming = null; $('incoming-ui').classList.remove('active'); }
/* 通话权限：先查状态，被拒绝时给可操作的指引，而不是一句“权限不足” */
async function mediaPerm() {
  const out = { mic: 'unknown', cam: 'unknown' };
  try {
    if (!navigator.permissions || !navigator.permissions.query) return out;
    const m = await navigator.permissions.query({ name: 'microphone' });
    out.mic = m.state;
    const q = await navigator.permissions.query({ name: 'camera' });
    out.cam = q.state;
  } catch (e) {}
  return out;
}
function callPermGuide(video) {
  const need = video ? '麦克风和摄像头' : '麦克风';
  openActs('浏览器禁止了' + need, [
    { label: '① 点地址栏左边的锁或图标', fn: function () {} },
    { label: '② 把' + need + '改成“允许”', fn: function () {} },
    { label: '③ 回来让对方再打一次', fn: function () {} },
    { label: '重新请求一次权限', fn: function () { requestCallPerm(video); } },
    { label: '关闭', danger: true, fn: function () {} }
  ]);
}
const PERM = { mic: 'unknown', cam: 'unknown' };
async function refreshPerm() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return;
    PERM.mic = (await navigator.permissions.query({ name: 'microphone' })).state;
    PERM.cam = (await navigator.permissions.query({ name: 'camera' })).state;
  } catch (e) {}
}
refreshPerm();
document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshPerm(); });async function requestCallPerm(video) {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true, video: !!video });
    stopStream(s); toast('权限已获取，可以正常通话了');
  } catch (e) { toast('还是不行：' + micError(e)); }
}
function declineCall() {
  const inc = S.incoming; if (!inc) return;
  clearIncoming(); delete S.pendingIce[inc.id]; sig(inc.from, 'reject', { id: inc.id });
}
async function acceptCall() {
  const inc = S.incoming; if (!inc) return;
  SFX.ringStop();
  const pr = envProblem();
  if (pr) { toast(pr); declineCall(); return; }
  if (PERM.mic === 'denied' || (inc.video && PERM.cam === 'denied')) { callPermGuide(inc.video); return; }
  clearIncoming();
  const call = mkCall(inc.from, inc.video, false, inc.id); S.call = call;
  try { window.__chatterNativeApi && window.__chatterNativeApi.startCallAudio && window.__chatterNativeApi.startCallAudio(); } catch (e) {}
  showCallUI(call, '连接中…');
  try {
    const ice = turns().length ? Promise.resolve() : loadIceConfig();
    call.local = await getMedia(call); refreshPerm();
    if (S.call !== call || call.ended) { stopStream(call.local); call.local = null; return; }
    await ice;
    if (S.call !== call || call.ended) { stopStream(call.local); call.local = null; return; }
    const pc = makePC(call);
    await pc.setRemoteDescription(inc.sdp);
    await flushPendingIce(call);
    const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
    if (S.call !== call || call.ended) return;
    const ok = await sig(call.peer, 'accept', { id: call.id, sdp: { type: ans.type, sdp: ans.sdp } });
    if (S.call !== call) return;
    if (!ok) throw new Error('信令发送失败，请检查网络');
    ctimer(call, () => { if (S.call === call && !call.connected) endCall('连接超时，请双方切换网络后重拨', true); }, 25000);
  } catch (e) {
    logErr('acceptCall', e);
    if (S.call === call) {
      endCall('接听失败：' + micError(e), true);
      if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) setTimeout(function () { callPermGuide(call.video); }, 400);
    }
  }
}
async function onAccept(p) {
  const call = S.call;
  if (!call || call.id !== p.id || !call.caller || call.accepted || !call.pc || !p.sdp || call.pc.signalingState !== 'have-local-offer') return;
  call.accepted = true;
  try {
    clearTimers(call); setCallStatus('连接中…');
    await call.pc.setRemoteDescription(p.sdp);
    if (S.call !== call) return;
    sig(call.peer, 'answered', { id: call.id });  // 已接听的设备继续，仍在响铃的设备收起界面
    await flushPendingIce(call);
    ctimer(call, () => { if (S.call === call && !call.connected) endCall('连接超时，请双方切换网络后重拨', true); }, 25000);
  } catch (e) { logErr('onAccept', e); if (S.call === call) endCall('连接失败', true); }
}
async function onIce(p) {
  const list = Array.isArray(p.c) ? p.c : [];
  const call = S.call;
  if (call && call.id === p.id && call.pc && call.pc.remoteDescription) {
    for (const c of list) { try { await call.pc.addIceCandidate(c); } catch (e) {} }
  } else { (S.pendingIce[p.id] = S.pendingIce[p.id] || []).push.apply(S.pendingIce[p.id], list); }
}
function onSig(p) {
  if (!p || typeof p !== 'object' || typeof p.from !== 'string' || typeof p.id !== 'string') return;
  if (GC.on && p.cid && p.cid === GC.cid && typeof p.t === 'string' && p.t.indexOf('g') === 0) { if (!sigDup(p)) return gcOnSig(p); return; }   // 群语音：成员不一定互为好友，不能按好友过滤
  if (!S.friends.includes(p.from) || isBlocked(p.from)) return;
  if (S.call?.id === p.id && S.call.peer !== p.from) return;
  if (S.incoming?.id === p.id && S.incoming.from !== p.from) return;
  // 不再查 signals 表：该表对登录用户不可读、且信令取完即删；只认好友 + 一次性 id
  if (sigDup(p)) return;
  switch (p.t) {
    case 'invite': return onInvite(p);
    case 'accept': return onAccept(p);
    case 'ice': return onIce(p);
    case 'answered':
      if (S.incoming && S.incoming.id === p.id) { clearIncoming(); delete S.pendingIce[p.id]; }
      return;
    case 'reject': case 'busy': {
      const c = S.call;
      if (c && c.caller && !c.accepted && !c.connected && c.id === p.id) endCall(p.t === 'busy' ? '对方忙线中' : '对方已拒绝', true);
      return;
    }
    case 'end': {
      const c = S.call;
      if (c && c.id === p.id) endCall(c.connected ? '通话已结束' : '对方已取消', false);
      else if (S.incoming && S.incoming.id === p.id) { clearIncoming(); toast('对方已取消通话'); }
      delete S.pendingIce[p.id]; return;
    }
  }
}
function sendCallLog(call, dur) {
  const conv = convKeyOf(ME(), call.peer);
  const m = { id: uuid(), conv, from_acc: ME(), to_acc: call.peer, type: 'call', body: call.video ? 'video' : 'audio', dur, created_at: new Date().toISOString(), _st: 'sending' };
  S.out.set(m.id, m);
  if (S.conv === conv) { S.msgs.push(m); chatAppend(m, true); }
  touchConv(conv, '[通话]', m.created_at, false);
  deliver(m);
}
function endCall(reason, notify, discard) {
  const call = S.call;
  if (!call) { hideCallUI(); return; }
  S.call = null; call.ended = true; wakeOff(); SFX.backStop(); SFX.ringStop(); SFX.hold(false); SFX.hangup();
  try { window.__chatterNativeApi && window.__chatterNativeApi.stopCallAudio && window.__chatterNativeApi.stopCallAudio(); window.__chatterNativeApi && window.__chatterNativeApi.endNativeCall && window.__chatterNativeApi.endNativeCall(); } catch (e) {}
  clearTimers(call); clearTimeout(call.dcT); clearTimeout(call.candT); clearInterval(call.clock); clearInterval(call.statsT); clearInterval(call.spkT); spkStop(call.spkR); spkStop(call.spkL); if (SPK.ctx && SPK.ctx.state === 'running') { try { SPK.ctx.suspend(); } catch (e) {} }
  const dur = call.connected && call.startedAt ? Math.floor((now() - call.startedAt) / 1000) : 0;
  const sentOrIn = !call.caller || !!call.inviteSent;
  if (notify && sentOrIn) sig(call.peer, 'end', { id: call.id });
  try { if (call.pc) { call.pc.onicecandidate = null; call.pc.ontrack = null; call.pc.onconnectionstatechange = null; call.pc.oniceconnectionstatechange = null; call.pc.close(); } } catch (e) {}
  stopStream(call.local); stopStream(call.remote);
  delete S.pendingIce[call.id];
  if (call.caller && call.inviteSent && !discard) sendCallLog(call, dur);
  if (call.caller && call.inviteSent && !call.connected && !discard) firePush('miss', call.peer, call.id);   // 推送过来电的：把通知改成“未接来电”（没推送过的数据库会跳过）
  if (reason) { setCallStatus(reason); clearTimeout(S.callHideT); S.callHideT = setTimeout(() => { if (!S.call) hideCallUI(); }, 2200); }
  else hideCallUI();
}

/* ================= 群语音（4 人以内，前台） ================= */
// 声音走 WebRTC mesh：每个人和其余人各连一条，服务器只记“谁在房间里”，不碰声音。
// 限制：手机锁屏/切后台会断；一个房间最多 4 人。
const GC = { on: false, gid: '', cid: '', local: null, peers: {}, roster: [], muted: false, t: 0, tipT: 0, meters: {}, speaking: {}, speakT: 0 };
const GC_MAX = 4;
function gcErr(e) {
  const m = String((e && (e.message || e)) || '');
  if (/最多 4 人/.test(m)) return '群语音最多 4 人，现在满了';
  if (/不在这个群/.test(m)) return '你已经不在这个群里了';
  if (/未登录/.test(m)) return '登录状态掉了，重新登录再试';
  if (/does not exist|PGRST202|schema cache|Could not find/i.test(m)) return '群语音服务尚未准备好，请联系管理员';
  if (/row-level security|42501/i.test(m)) return '没有权限（数据库策略拦截）';
  return m || '请重试';
}
function gcSupported() {
  if (typeof RTCPeerConnection === 'undefined') { toast('这个浏览器不支持群语音'); return false; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('这个浏览器拿不到麦克风'); return false; }
  return true;
}
function gcSig(peer, t, data) {
  return sig(peer, t, Object.assign({ id: GC.cid, cid: GC.cid, gid: GC.gid }, data || {}));
}
function gcAudio(acc) {
  let a = document.getElementById('gc-a-' + acc);
  if (!a) {
    a = document.createElement('audio'); a.id = 'gc-a-' + acc; a.autoplay = true; a.setAttribute('playsinline', ''); a.style.display = 'none';
    document.body.appendChild(a);
  }
  return a;
}
function gcClosePeer(acc) {
  const st = GC.peers[acc]; if (!st) return;
  st.closed = true; clearTimeout(st.retry); delete GC.peers[acc];
  if (GC.meters[acc]) { spkStop(GC.meters[acc]); delete GC.meters[acc]; }
  delete GC.speaking[acc];
  try { st.pc.onicecandidate = null; st.pc.ontrack = null; st.pc.onconnectionstatechange = null; st.pc.close(); } catch (e) {}
  const a = document.getElementById('gc-a-' + acc); if (a) { try { a.srcObject = null; a.parentNode.removeChild(a); } catch (e) {} }
  if (GC.on) gcRender();
}
function gcNewPeer(acc) {
  const pc = new RTCPeerConnection({ iceServers: iceServers(), bundlePolicy: 'max-bundle' });
  const st = { acc: acc, pc: pc, closed: false, retry: 0 };
  GC.peers[acc] = st;
  GC.local.getTracks().forEach(function (t) { pc.addTrack(t, GC.local); });
  pc.onicecandidate = function (e) {
    if (!e.candidate || st.closed) return;
    gcSig(acc, 'gice', { c: [e.candidate.toJSON ? e.candidate.toJSON() : e.candidate] });
  };
  pc.ontrack = function (e) {
    if (st.closed) return;
    const a = gcAudio(acc);
    const s = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    if (a.srcObject !== s) a.srcObject = s;
    try { a.play(); } catch (err) {}
    if (e.track) e.track.onunmute = function () { try { a.play(); } catch (err) {} };
    if (!isIOS() && !GC.meters[acc]) GC.meters[acc] = spkMeter(s);   // 分析对方的音量：谁在讲话（iOS 避开回声消除冲突）
  };
  pc.onconnectionstatechange = function () {
    if (st.closed) return;
    const s2 = pc.connectionState;
    if (s2 === 'failed' || s2 === 'closed') {
      clearTimeout(st.retry);
      st.retry = setTimeout(function () { if (GC.on && GC.peers[acc] === st) gcClosePeer(acc); }, 3000);   // 下一轮 tick 会重连
    }
    if (GC.on) gcRender();
  };
  return st;
}
async function gcOffer(acc) {
  if (!GC.on || !GC.local || GC.peers[acc]) return;
  try {
    const st = gcNewPeer(acc);
    const off = await st.pc.createOffer();
    await st.pc.setLocalDescription(off);
    await gcSig(acc, 'goffer', { sdp: { type: off.type, sdp: off.sdp } });
    clearTimeout(st.retry);
    st.retry = setTimeout(function () {   // 10 秒还没连上：丢掉，下一轮重来
      if (GC.on && GC.peers[acc] === st && st.pc.connectionState !== 'connected') gcClosePeer(acc);
    }, 10000);
  } catch (e) { logErr('gcOffer', e); gcClosePeer(acc); }
}
async function gcOnSig(p) {
  if (!GC.on || !p) return;
  const acc = p.from;
  if (!acc || acc === ME()) return;
  if (!GC.roster.some(m => m.acc === acc)) {
    if (p.t !== 'goffer' || !p.sdp || typeof p.sdp.sdp !== 'string') return;
    const room = GC.cid;
    const pending = GC.checkRoster;
    if (!pending || pending.room !== room) GC.checkRoster = { room, check: gcTick() };
    const check = GC.checkRoster;
    try { await check.check; } finally { if (GC.checkRoster === check) GC.checkRoster = null; }
    if (!GC.on || GC.cid !== room || !GC.roster.some(m => m.acc === acc)) return;
  }
  try {
    if (p.t === 'goffer') {
      if (!p.sdp || typeof p.sdp.sdp !== 'string') return;
      const old = GC.peers[acc];
      if (old && (old.offerSdp === p.sdp.sdp || old.pc.connectionState === 'connected' || old.pc.signalingState !== 'stable')) return;
      if (old) gcClosePeer(acc);
      const st = gcNewPeer(acc);
      st.offerSdp = p.sdp.sdp;
      await st.pc.setRemoteDescription(p.sdp);
      const ans = await st.pc.createAnswer();
      await st.pc.setLocalDescription(ans);
      await gcSig(acc, 'gans', { sdp: { type: ans.type, sdp: ans.sdp } });
    } else if (p.t === 'gans') {
      const st = GC.peers[acc];
      if (st && p.sdp && st.pc.signalingState === 'have-local-offer') await st.pc.setRemoteDescription(p.sdp);
    } else if (p.t === 'gice') {
      const st = GC.peers[acc];
      const list = Array.isArray(p.c) ? p.c : [];
      if (st) for (let i = 0; i < list.length; i++) { try { await st.pc.addIceCandidate(list[i]); } catch (e) {} }
    } else if (p.t === 'gbye') {
      gcClosePeer(acc);
    }
  } catch (e) { logErr('gcSig', e); }
}
function gcSpeakTick() {
  if (!GC.on) return;
  const mine = ME();
  Object.keys(GC.meters).forEach(function (k) {
    const on = spkLevel(GC.meters[k]) > 14;
    const acc = k === '__me' ? mine : k;
    if (!!GC.speaking[acc] !== on) gcMarkSpeaking(acc, on);
  });
}
function gcMarkSpeaking(acc, on) {
  if (!acc) return;
  if (on) GC.speaking[acc] = true; else delete GC.speaking[acc];
  const tile = document.querySelector('#gc-grid .gcp[data-acc="' + acc + '"]');
  if (!tile) return;
  tile.classList.toggle('speaking', on);
  let lab = tile.querySelector('.gcv');
  if (on) { if (!lab) { lab = document.createElement('div'); lab.className = 'gcv'; lab.textContent = '正在讲话'; tile.appendChild(lab); } }
  else if (lab) lab.remove();
}
function gcSyncPeers() {
  if (!GC.on) return;
  const mine = ME() || '';
  const live = {};
  GC.roster.forEach(function (m) { if (m && m.acc && m.acc !== mine) live[m.acc] = 1; });
  Object.keys(GC.peers).forEach(function (acc) { if (!live[acc]) gcClosePeer(acc); });
  Object.keys(live).forEach(function (acc) { if (!GC.peers[acc] && mine && mine < acc) gcOffer(acc); });   // 账号小的发起，避免两边同时发 offer
}
async function gcTick() {
  if (!GC.on || !sb) return;
  const cid = GC.cid, gid = GC.gid;
  try {
    const r = await Promise.all([
      sb.rpc('group_call_touch', { p_cid: cid }),
      sb.rpc('group_call_state', { p_gid: gid })
    ]);
    if (!GC.on || GC.cid !== cid) return;
    const rs = r[1] || {};
    if (rs.error) { const msg = String(rs.error.message || rs.error.code || ''); if (/42501|not.*member|permission|denied|forbidden|不在.{0,4}群|无权/i.test(msg)) { gcEnd('你已不在该群聊中'); return; } throw rs.error; }
    const st = rs.data && typeof rs.data === 'object' ? rs.data : null;
    if (!st || !Array.isArray(st.members) || !st.members.length) { gcEnd('群语音已结束'); return; }
    if (!st.members.some(function (m) { return m.acc === ME(); })) { gcEnd('你已不在这个语音里'); return; }
    if (st.id !== cid) { gcEnd('群语音已经换了房间'); return; }
    const before = (GC.roster || []).map(function (m) { return m.acc; });
    GC.roster = st.members;
    if (before.length) {
      st.members.forEach(function (m) { if (m.acc !== ME() && before.indexOf(m.acc) < 0) SFX.join(); });
      before.forEach(function (a) { if (a !== ME() && !st.members.some(function (m) { return m.acc === a; })) SFX.leave(); });
    }
    gcRender();
    gcSyncPeers();
  } catch (e) { logErr('gcTick', e); }
}
let gcJoinGen = 0;
async function gcStart() {
  musicPause();
  if (!isGroupKey(S.conv)) return;
  if (GC.on) { gcShow(); return; }
  if (GC.joining) return;
  if (S.call || S.incoming) { toast('先结束当前通话，再进群语音'); return; }
  if (!gcSupported()) return;
  if (PERM.mic === 'denied') { callPermGuide(false); return; }
  GC.joining = true;
  const myJoinGen = ++gcJoinGen;
  try {
    const gid = gidOf(S.conv), generation = chatGeneration;
    const ice = turns().length ? Promise.resolve() : loadIceConfig();
    let stream = null, cid = '';
    try { stream = await gum({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }, 30000); }
    catch (e) { if (myJoinGen === gcJoinGen) toast('拿不到麦克风：' + micError(e)); return; }
    if (myJoinGen !== gcJoinGen || generation !== chatGeneration || GC.on || S.call || S.incoming) { stopStream(stream); return; }
    await ice;
    if (myJoinGen !== gcJoinGen || generation !== chatGeneration || GC.on || S.call || S.incoming) { stopStream(stream); return; }
    try {
      const r = await sb.rpc('group_call_join', { p_gid: gid });
      if (r.error) throw r.error;
      cid = r.data;
    } catch (e) { stopStream(stream); if (myJoinGen === gcJoinGen) toast('进不去群语音：' + gcErr(e)); return; }
    if (myJoinGen !== gcJoinGen || generation !== chatGeneration || GC.on || S.call || S.incoming) {
      stopStream(stream);
      if (cid) sb.rpc('group_call_leave', { p_cid: cid }).then(() => {}, () => {});
      return;
    }
    refreshPerm();
    GC.on = true; GC.gid = gid; GC.cid = cid; GC.local = stream; GC.peers = {}; GC.roster = []; GC.muted = false;
    if (window.__chatterNativeApi && typeof window.__chatterNativeApi.startCallAudio === 'function') window.__chatterNativeApi.startCallAudio();
    GC.meters = {}; GC.speaking = {}; if (!isIOS()) GC.meters['__me'] = spkMeter(stream);
  clearInterval(GC.speakT); GC.speakT = setInterval(gcSpeakTick, 180);
  gcShow(); gcRender();
  SFX.join();
  clearInterval(GC.t); GC.t = setInterval(gcTick, 2500);
    gcTick(); setTimeout(gcTick, 600);
  } finally { GC.joining = false; }
}
function gcEnd(reason) {
  gcJoinGen++;
  if (!GC.on) { gcHide(); return; }
  const cid = GC.cid;
  clearInterval(GC.speakT); GC.speakT = 0;
  Object.keys(GC.meters).forEach(function (k) { spkStop(GC.meters[k]); }); if (SPK.ctx && SPK.ctx.state === 'running') { try { SPK.ctx.suspend(); } catch (e) {} }
  GC.meters = {}; GC.speaking = {};
  Object.keys(GC.peers).forEach(function (acc) { try { gcSig(acc, 'gbye', {}); } catch (e) {} gcClosePeer(acc); });
  stopStream(GC.local);
  clearInterval(GC.t); GC.t = 0;
  GC.on = false; GC.gid = ''; GC.cid = ''; GC.local = null; GC.peers = {}; GC.roster = []; GC.muted = false;
  if (window.__chatterNativeApi && typeof window.__chatterNativeApi.stopCallAudio === 'function') window.__chatterNativeApi.stopCallAudio();
  gcHide();
  if (cid && sb) { try { sb.rpc('group_call_leave', { p_cid: cid }).then(function () {}, function () {}); } catch (e) {} }
  if (reason) toast(reason);
}
function gcToggleMute() {
  if (!GC.on) return;
  GC.muted = !GC.muted;
  try { (GC.local.getAudioTracks() || []).forEach(function (t) { t.enabled = !GC.muted; }); } catch (e) {}
  if (sb && GC.cid) { try { sb.rpc('group_call_mute', { p_cid: GC.cid, p_muted: GC.muted }).then(function () {}, function () {}); } catch (e) {} }
  gcRender();
}
function gcShow() { const el = $('gc-ui'); if (el) el.classList.add('active'); gcRender(); }
function gcHide() { const el = $('gc-ui'); if (el) el.classList.remove('active'); }
function gcRender() {
  if (!GC.on) return;
  const el = $('gc-grid'); if (!el) return;
  const mine = ME();
  const others = GC.roster.filter(function (m) { return m.acc !== mine; });
  const meRow = GC.roster.filter(function (m) { return m.acc === mine; });
  const ms = meRow.concat(others);
  el.classList.toggle('n2', ms.length <= 2);
  el.innerHTML = ms.map(function (m) {
    const isMe = m.acc === mine, name = isMe ? '我' : peerName(m.acc);
    const st = GC.peers[m.acc];
    const conn = isMe ? '' : (st && st.pc.connectionState === 'connected' ? '' : '<div class="gcs">连接中…</div>');
    return '<div class="gcp' + (isMe ? ' me' : '') + (GC.speaking[m.acc] ? ' speaking' : '') + '" data-acc="' + esc(m.acc) + '">' + avatarHTML(isMe ? '我' : nickOf(m.acc), avatarOf(m.acc), false, m.acc) +
      '<div class="gcn">' + esc(name) + '</div>' + (GC.speaking[m.acc] ? '<div class="gcv">正在讲话</div>' : '') + (m.muted ? '<div class="gcm">已静音</div>' : '') + conn + '</div>';
  }).join('');
  const sub = $('gc-sub'); if (sub) { const nm = grpName('g:' + GC.gid); sub.textContent = (nm && nm !== '群聊' ? nm + ' · ' : '') + GC.roster.length + ' 人 · ' + (GC.muted ? '你已静音' : '麦克风开着') + (GC.roster.length >= GC_MAX ? ' · 已满' : ''); }
  const mb = $('gc-mute'); if (mb) { mb.textContent = GC.muted ? '取消静音' : '静音'; mb.classList.toggle('off', GC.muted); }
}
async function gcTipPoll() {
  if (!sb || GC.on || !isGroupKey(S.conv)) { gcTipHide(); return; }
  const gid = gidOf(S.conv);
  try {
    const { data, error } = await sb.rpc('group_call_state', { p_gid: gid });
    if (error) return;   // 网络抖一下就先保持原样，别把“语音中”条一会儿收起一会儿弹出（看起来一闪一闪）
    if (!isGroupKey(S.conv) || gidOf(S.conv) !== gid) return;
    const st = data && typeof data === 'object' ? data : null;
    if (!st || !Array.isArray(st.members) || !st.members.length) { gcTipHide(); return; }
    const n = st.members.length;
    const inIt = st.members.some(function (m) { return m.acc === ME(); });
    const el = $('gc-tip');
    setHTML(el, '<span class="gc-dot"></span><b>语音中 · ' + n + ' 人</b><span>' + (inIt ? '回到语音' : '加入') + '</span>');
    el.classList.add('show');
  } catch (e) {}
}
function gcTipHide() { const el = $('gc-tip'); if (el) { el.classList.remove('show'); setHTML(el, ''); } }

/* ================= 实时 / 在线 / 定时同步 ================= */
function startRealtime() {
  if (!sb || !S.me) return;
  const gen = ++S.rtGen, acc = ME();
  [S.chDb, S.chUser].forEach(c => { if (c) { try { sb.removeChannel(c); } catch (e) {} } });
  S.rt.db = false; S.rt.user = false;
  const filt = (table, col) => ({ schema: 'public', table, filter: col + '=eq.' + acc });
  let first = true;
  S.chDb = sb.channel('db-' + acc + '-' + gen)
    .on('postgres_changes', Object.assign({ event: 'INSERT' }, filt('messages', 'to_acc')), p => { if (gen !== S.rtGen) return; try { onDbMsg(p.new, 'ins'); } catch (e) { logErr('db-ins', e); } })
    .on('postgres_changes', Object.assign({ event: 'UPDATE' }, filt('messages', 'to_acc')), p => { if (gen !== S.rtGen) return; try { onDbMsg(p.new, 'upd'); } catch (e) { logErr('db-upd', e); } })
    .on('postgres_changes', Object.assign({ event: '*'}, filt('messages', 'from_acc')), p => {
      if (gen !== S.rtGen || !p.new || p.new.from_acc !== acc || p.new.to_acc === acc || isGroupKey(p.new.conv_key)) return;
      if (p.eventType === 'INSERT') onDbMsg(p.new, 'ins');
      else if (p.eventType === 'UPDATE') onDbMsg(p.new, 'upd');
    })
    .on('postgres_changes', Object.assign({ event: '*' }, filt('conversations', 'owner_acc')), p => { try { if (gen !== S.rtGen || p.eventType === 'DELETE') return; upsertConvRow(p.new); } catch (e) { logErr('db-conv', e); } })
    .on('postgres_changes', Object.assign({ event: '*' }, filt('friend_requests', 'to_acc')), p => {
      try {
        const r = p.new; if (gen !== S.rtGen || !r || !r.id) return;
        const known = S.reqKnown && S.reqKnown.has(String(r.id)) && S.requests.some(x => String(x.id) === String(r.id));
        S.requests = S.requests.filter(x => String(x.id) !== String(r.id));
        if (r.status === 'pending') { S.requests.unshift(r); SFX.notify(); if (!known) noteRequest(r); (S.reqKnown = S.reqKnown || new Set()).add(String(r.id)); }
        sched('reqs'); saveCache();
      } catch (e) { logErr('db-req', e); }
    })
    .on('postgres_changes', Object.assign({ event: '*' }, filt('friendships', 'owner_acc')), () => { if (gen !== S.rtGen) return; resyncSoon(); })
    .on('postgres_changes', Object.assign({ event: '*' }, filt('profiles', 'account_id')), p => { if (gen !== S.rtGen) return; try { onProfileChange(p.new); } catch (e) { logErr('db-prof', e); } })
    .on('postgres_changes', Object.assign({ event: '*' }, filt('user_mutes', 'owner_acc')), () => { if (gen !== S.rtGen) return; try { syncMutes(); } catch (e) { logErr('db-mute', e); } })
    .subscribe((st, err) => {
      if (gen !== S.rtGen) return;
      S.rt.db = st === 'SUBSCRIBED';
      if (st === 'SUBSCRIBED') { if (!first) resyncSoon(); first = false; }
      else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') rtFailLog('rt-db', err || st);
    });
  S.chUser = sb.channel('u:' + acc, { config: { private: true } })
    .on('broadcast', { event: 'm' }, ({ payload }) => { if (gen !== S.rtGen) return; onFastMsg(payload); })
    .on('broadcast', { event: 'r' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onFastRecall(payload); } catch (e) { logErr('fast-r', e); } })
    .on('broadcast', { event: 'ty' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onTyping(payload); } catch (e) { logErr('ty', e); } })
    .on('broadcast', { event: 'rd' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onReadAck(payload); } catch (e) { logErr('rd', e); } })
    .on('broadcast', { event: 'rq' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onReadReq(payload); } catch (e) { logErr('rq', e); } })
    .on('broadcast', { event: 'pr' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onPresence(payload); } catch (e) { logErr('pr', e); } })
    .on('broadcast', { event: 'fr' }, () => { if (gen !== S.rtGen) return; resyncSoon(); })
    .on('broadcast', { event: 'sig' }, ({ payload }) => { if (gen !== S.rtGen) return; try { onSig(payload); } catch (e) { logErr('sig', e); } })
    .subscribe((st, err) => {
      if (gen !== S.rtGen) return;
      S.rt.user = st === 'SUBSCRIBED';
      if (st === 'SUBSCRIBED') showBanner('');
      else if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') {
        rtFailLog('rt-user', err || st);
        const why = String((err && (err.message || err)) || '');
        if (st === 'CHANNEL_ERROR' && /unauthori|permission|denied|policy|not allowed/i.test(why)) showBanner('实时通道没有权限：请重新执行最新的 setup.sql（含 realtime.messages 策略）');
      }
    });
  S.chGrpSig = ''; try { startGrpRealtime(); } catch (e) {}
}
const rtFailSeen = {};
function rtFailLog(tag, e) { if (rtFailSeen[tag]) return; rtFailSeen[tag] = 1; logErr(tag, (e && (e.message || e)) || e); }   // 国内网络会反复失败：只记一次，避免刷屏

/* ================= 国内模式：实时通道连不上时，用普通请求顶替 ================= */
let fbT = 0, fbRun = 0, fbAbortCtl = null, msgCursor = 0, lastMsgPoll = 0, lastSigPoll = 0, lastSeenPoll = 0, lastReadPoll = 0;
const pollTypes = new Map();
function fbAbort() { if (fbAbortCtl) { try { fbAbortCtl.abort(); } catch (e) {} fbAbortCtl = null; } }
function fbSchedule(ms) { clearTimeout(fbT); fbT = setTimeout(fbLoop, ms); }
function fbStart() { fbRun++; fbAbort(); msgCursor = 0; lastSeenPoll = 0; pollTypes.clear(); fbSchedule(800); }
function fbStop() { fbRun++; fbAbort(); clearTimeout(fbT); }
function fbKick() { fbRun++; fbAbort(); clearTimeout(fbT); fbT = setTimeout(fbLoop, 50); }   // 立刻重启循环并取消上一轮在途请求
async function fbLoop() {
  const run = fbRun;
  if (!S.started || !sb || !S.me) return;
  if (document.hidden) { fbSchedule(3000); return; }
  let next = 1000;
  try {
    const need = !S.rt.db || !S.rt.user;
    if (need && !S.noInbox) { await pollInbox(run); next = 30; }    // 长轮询：实时通道断了才跑（常开会每 0.4 秒打一次服务器，流量扛不住，已回退）
    else if (need) {                                            // 没运行 setup-v4.sql：退回普通轮询
      const t = now();
      if (!S.rt.user && !S.noSigDb && t - lastSigPoll >= 2000) { lastSigPoll = t; await pollSignals(); }
      if (!S.rt.db && t - lastMsgPoll >= 2000) { lastMsgPoll = t; await pollMsgs(); }
    }
    if (run !== fbRun) return;
    const t = now();
    if (!S.rt.user && S.conv && t - lastReadPoll >= 4000) { lastReadPoll = t; fetchPeerRead(S.conv); }
    if (t - lastSeenPoll >= 40000) { lastSeenPoll = t; heartbeat(true); pollSeen(); if (S.rt.user && !S.noSigDb) { lastSigPoll = t; await pollSignals(); } }
  } catch (e) { if (e && e.abort) next = 30; else { logErr('fb', (e && e.message) || e); next = 2000; } }   // 卡住被放弃：马上重发；其他错误：等 2 秒
  if (run !== fbRun) return;
  fbSchedule(next);
}
async function pollInbox(run) {
  const generation = accountGeneration;
  let base = 0;
  if (!msgCursor) { S.convs.forEach(c => { base = Math.max(base, Date.parse(c.last_ts || 0) || 0); }); msgCursor = base || (now() - 60000); }
  const ctl = window.AbortController ? new AbortController() : null, tm = ctl ? setTimeout(() => ctl.abort(), 10000) : 0;   // 国内网络偶尔会让请求卡住：10 秒没回就放弃重发
  if (ctl) fbAbortCtl = ctl;
  const sinceMs = base ? msgCursor : Math.max(0, msgCursor - 5000);
  let q = sb.rpc('poll_inbox', { p_since: new Date(sinceMs).toISOString(), p_wait_ms: base ? 0 : 6000 });
  if (ctl && q && typeof q.abortSignal === 'function') q = q.abortSignal(ctl.signal);
  let res; try { res = await q; } finally { clearTimeout(tm); if (fbAbortCtl === ctl) fbAbortCtl = null; }
  if (generation !== accountGeneration || (run !== undefined && run !== fbRun)) return;
  const { data, error } = res || {};
  if (error) { if (isMissingFn(error)) S.noInbox = true; const er = new Error('poll_inbox ' + (error.message || error.code)); er.abort = /abort/i.test(String(error.message || '')); throw er; }
  const d = data || {};
  handleMsgRows(d.msgs || [], base);
  handleSigRows(d.sigs || []);
}
function handleSigRows(rows) {
  rows.slice().sort((a, b) => a.id - b.id).forEach(r => {
    const p = Object.assign({}, r.payload || {}, { from: r.from_acc });   // 发信人以服务器记录为准
    try { if (p.t === 'ty') onTyping(p); else if (p.t === 'pr') onPresence(p); else onSig(p); } catch (e) { logErr('sig-db', e); }
  });
}
function handleMsgRows(rows, base) {
  rows.forEach(r => {
    const m = confirmedMessage(r); const t = Date.parse(m.created_at) || 0; if (t > msgCursor) msgCursor = t;
    if (pollTypes.get(m.id) === m.type) return;
    pollTypes.set(m.id, m.type); if (pollTypes.size > 500) pollTypes.delete(pollTypes.keys().next().value);
    if (base && t <= base) { S.seen.add(m.id); return; }   // 第一次：会话列表里已有的消息，只登记、不当新消息提醒
    if (m.from_acc === ME()) {   // 自己发的（本机或另一台设备）不算新消息：不弹横幅、不响铃、不加未读；但要显示出来
      if (S.conv === m.conv) { const ex = S.msgs.find(function (x) { return x.id === m.id; }); if (!ex || (m.type === 'recalled' && ex.type !== 'recalled')) upsertMsg(m); }
      const c0 = convOf(m.conv);
      if (!isCtrlMsg(m) && (!c0 || t > (Date.parse(c0.last_ts || 0) || 0))) touchConv(m.conv, previewOf(m), m.created_at, false);   // 只有比列表里那条新才改预览
      return;
    }
    if (m.type === 'recalled' && S.seen.has(m.id)) { if (S.conv === m.conv) upsertMsg(m); return; }
    onIncoming(m);
  });
}
async function pollSignals() {
  const generation = accountGeneration;
  const { data, error } = await sb.rpc('take_signals');
  if (generation !== accountGeneration) return;
  if (error) { if (isMissingFn(error)) S.noSigDb = true; logErr('take_signals', error); return; }
  handleSigRows(data || []);
}
async function pollMsgs() {
  const generation = accountGeneration;
  let base = 0;
  if (!msgCursor) { S.convs.forEach(c => { base = Math.max(base, Date.parse(c.last_ts || 0) || 0); }); msgCursor = base || (now() - 60000); }
  const since = new Date(msgCursor - 15000).toISOString();   // 往回多看 15 秒，防止漏掉同一时刻提交的消息
  const { data, error } = await sb.from('messages').select('*').eq('to_acc', ME()).gt('created_at', since).order('created_at', { ascending: true }).limit(100);
  if (generation !== accountGeneration) return;
  if (error) { logErr('pollMsgs', error); return; }
  handleMsgRows(data || [], base);
}
async function heartbeat(on) {
  if (S.noPres || !sb || !S.me) return;
  const gen = accountGeneration;
  try { const r = await sb.rpc('heartbeat', { p_online: on !== false }); if (gen !== accountGeneration) return; if (r && r.error && isMissingFn(r.error)) S.noPres = true; } catch (e) {}
}
async function pollSeen() {
  if (S.noPres || !sb || !S.me) return;
  const gen = accountGeneration;
  try {
    const { data, error } = await sb.rpc('friends_seen');
    if (gen !== accountGeneration) return;
    if (error) { if (isMissingFn(error)) S.noPres = true; return; }
    const n = new Set(); (data || []).forEach(r => { if (r && r.online) n.add(r.account_id); });
    Object.keys(prAt).forEach(a => { const x = prAt[a]; if (now() - x.t < 10000) { if (x.on) n.add(a); else n.delete(a); } });   // 10 秒内刚收到的上下线推送比数据库更新，以推送为准
    const same = n.size === S.fbOnline.size && Array.from(n).every(x => S.fbOnline.has(x));
    if (!same) { S.fbOnline = n; sched('list'); sched('contacts'); sched('title'); }
  } catch (e) {}
}

let resyncT = 0;
function resyncSoon() { clearTimeout(resyncT); resyncT = setTimeout(resync, 300); }
function setupPresence() {
  // 不再用全局 presence:online 频道：它是公开频道，任何人都能冒充任何账号“在线”，也能看到所有用户在不在线。
  // 好友在线状态改由“上线/下线”广播（只有好友能发）+ 服务器心跳 friends_seen 提供。
  if (S.presCh && sb) { try { sb.removeChannel(S.presCh); } catch (e) {} S.presCh = null; }
  if (S.online && S.online.size) { S.online = new Set(); sched('list'); sched('contacts'); sched('title'); }
}
function startTimers() {
  clearInterval(S.tm); let n = 0;
  S.tm = setInterval(() => {
    if (document.hidden || !sb || !S.me) return;
    n++;
    const lp = !S.noInbox;                                         // 国内模式的长轮询在工作：新消息已经即时到达，补漏校对放慢到 18 秒
    if (S.rt.db && S.rt.user ? n % 5 === 0 : (!lp || n % 3 === 0)) resync();   // 实时正常：每 15 秒校对一次；异常：3 秒（长轮询时 9 秒）
    if (S.conv && !S.rt.db && (!lp || n % 3 === 0)) syncChat();   // 实时断开时才兜底；正常时群聊由 pollConv（8 秒增量）负责
    if (S.rt.db ? (n % (S.rt.grp ? 5 : 2) === 0) : S.noInbox) grpPoll();   // 群消息实时通道正常：15 秒兜底一次；只有主通道：6 秒；国内模式长轮询已经带群消息就不重复轮
    if (n % 40 === 0) momentNotifyCheck();                         // 朋友圈的赞、评论、@：App 开着时 2 分钟查一次（以前只有打开 App / 切到朋友圈才查）
    if (S.rt.db ? (n % 10 === 0) : (n % 4 === 0)) grpInvitesLoad();   // 群邀请：实时正常 30 秒一次，断线 12 秒一次
    if (n % 5 === 0 && S.conv && isGroupKey(S.conv)) grpOpenMeta(S.conv);   // 群人数/成员变化：15 秒一次
    if (S.rt.db ? (n % 20 === 0) : (n % 10 === 0)) grpLoad();      // 群名/成员：实时正常 60 秒一次，断线 30 秒一次
    retryFailed();
    if (S.conv && (S.rt.db ? (n % 8 === 0) : (n % 3 === 0))) syncEdited();
    if (S.rt.db ? (n % 8 === 0) : (n % 2 === 0)) editWatch();      // 别人改了消息：实时正常 24 秒一次，实时断了 6 秒一次
    if (S.conv && !isGroupKey(S.conv) && n % 5 === 0) fetchPeerRead(S.conv);
  }, 3000);
}
function teardown(opts) {
  try { const pv = $('priv-veil'); if (pv) pv.classList.remove('on'); } catch (e) {}
  closeNavigation(false);
  navTrips.clear(); navEnds.clear();
  const outgoingUid = S.uid, imageCleanup = endImageSession();
  ++accountGeneration; ++chatGeneration; ++friendSearchSequence; exporting = false;
  iceConfigRequest = null;
  clearTimeout(searchT); clearTimeout(saveMT); clearTimeout(csT);
  clearTimeout(draftT); draftT = 0; clearTimeout(draftST); draftST = 0;
  Object.values(draftSTMap).forEach(t => clearTimeout(t)); draftSTMap = {};
  drafts = {}; draftUid = null;
  if (window.__muteSyncT) { clearInterval(window.__muteSyncT); window.__muteSyncT = 0; }
  if (window.__bubSyncT) { clearInterval(window.__bubSyncT); window.__bubSyncT = 0; }
  if (window.__kickT) { clearInterval(window.__kickT); window.__kickT = 0; }
  pendingFriendRequests.clear(); pendingMomentLikes.clear(); msgTransCache.clear(); NSTATE.resetMemory(); if (GRP.bootTs) GRP.bootTs = {}; if (GRP.scanTs) GRP.scanTs = {}; grpPollBusy = false; lastChatClosedAt = 0; P2Media.clearCache(); p2FlagsLoaded = false; closeSharedSpace(true); try { P3Listen.teardown(); P3Activity.hide(); } catch (e) {} cancelMediaPreviews(); olderCursor = null;
  Object.values(readT).forEach(entry => clearTimeout(entry.timer)); readT = {};
  closeForm(); closeActs(); closeMenu(); closeMomentCompose(); closeVis(); resetStore(); closeMediaGallery();
  MO.list = []; MO.likes = {}; MO.comments = {}; MO.notices = []; MO.ats = [];
  MO.cursor = null; MO.loading = false; MO.sig = ''; MO.loadAt = 0; MO.err = ''; MO.partialErr = '';
  $('moment-list').textContent = ''; renderMomentNotices(); paintMomentBadge();
  if (window.ChatterSearch?.resetAccount) window.ChatterSearch.resetAccount();
  if (window.ChatterMusic?.resetAccount) window.ChatterMusic.resetAccount();   // 换账号：停掉音乐、收起迷你条
  try { const ab = $('apps-body'); if (ab) ab.textContent = ''; } catch (e) {}   // 应用页里“接着看”“常去的网站”是上一个账号的：清掉
  lastChat = null; S.loadingOlder = false; S.syncing = false; S.hist = false;
  S.atMe = null; bubbleColorCache = {}; profileMetaCache = {}; _preloadedBg.clear(); editSeen.clear(); kickedOut = false;
  Object.values(PUSH.q).forEach(q => clearTimeout(q.t));
  PUSH.q = {};
  $('search-input').value = ''; $('search-results').textContent = '';
  S.started = false;
  clearInterval(S.tm); clearTimeout(resyncT); clearTimeout(S.incTimer); fbStop(); if (S.me) { restRpc('heartbeat', { p_online: false }); announcePresence(false, true); } lastPr = null;
  S.rtGen++; S.presGen++;
  [S.chDb, S.chUser, S.presCh, S.chGrp].forEach(c => { if (c && sb) { try { sb.removeChannel(c); } catch (e) {} } });
  S.chDb = S.chUser = S.presCh = S.chGrp = null; S.chGrpSig = ''; S.rt.db = S.rt.user = S.rt.grp = false;
  wakeOff(); SFX.stopAll(); SFX.hold(false);
  if (S.call) endCall('', false, true);
  if (GC.on) gcEnd();   // 退出登录：人先离开语音，别把房间卡住
  S.incoming = null; hideCallUI(); $('incoming-ui').classList.remove('active');
  recAbort(); stopAudio();
  S.out.forEach(function (m) {
    const url = m._fm ? (parseFile(m.body) || {}).u : m.body;
    try { if (String(url).startsWith('blob:')) URL.revokeObjectURL(url); if (m._pu) URL.revokeObjectURL(m._pu); } catch (e) {}
  });
  document.body.classList.remove('chat-open');
  try { if (SPK.ctx) { SPK.ctx.close().catch(() => {}); SPK.ctx = null; } } catch (e) {}
  try { Object.keys(IMGBAD).forEach(k => delete IMGBAD[k]); } catch (e) {}
  try { if (S._grpStarterDismissed) S._grpStarterDismissed.clear(); } catch (e) {}
  try { if (typeof cancelledOutIds !== 'undefined') cancelledOutIds.clear(); } catch (e) {}
  try { if (typeof storagePathOwners !== 'undefined') { storagePathOwners.forEach((v, k) => { if (v !== 'pending') storagePathOwners.delete(k); }); } } catch (e) {}
  IDB.bad = false;
  try { draftDirtyConvs.clear(); exitMulti(); closeGrpInfo(); closeSearch(); closePick(); const cm = $('chat-messages'), cl = $('conv-list'), ctl = $('friend-list'), rl = $('request-list'), ci = $('chat-input'), g1 = $('gi-members'), g2 = $('gi-files'), g3 = $('gi-requests'), cs = $('cs-list'); if (cm) cm.innerHTML = ''; if (cl) cl.innerHTML = ''; if (ctl) ctl.innerHTML = ''; if (rl) rl.innerHTML = ''; if (ci) { ci.value = ''; ci.style.height = 'auto'; } if (g1) g1.innerHTML = ''; if (g2) g2.innerHTML = ''; if (g3) g3.innerHTML = ''; if (cs) cs.innerHTML = ''; } catch (e) {}
  S.bootInited = false; convsReady = false; convsHydrated = false; try { paintMeBgPreview(''); } catch (e) {} selfConvMade = false; ensureSelfConv._busy = null; S._authExpired = false; S._listErr = false; S._chatLoading = false; S._outSaveErr = false; bgFetched = false; _whereLiveQ = []; _whereBag = []; _whereTdt = null; linkWait = ''; clr = {}; clrUid = null; pvh = null; pvhUid = null; stAt = 0; rmkAt = 0; rmkLoading = null; kickAt = 0; myCoverAt = 0; editWatchAt = 0; clearTimeout(saveT); saveT = 0; clearTimeout(S.callHideT); S.callHideT = 0; pvAsked.clear(); pendingMentions = []; S.pendingIce = {}; Object.keys(prLast).forEach(k => delete prLast[k]); Object.keys(prAt).forEach(k => delete prAt[k]); window.__chatterManualVeil = false; try { const _pv = $('priv-veil'); if (_pv) { _pv.classList.remove('on'); _pv.setAttribute('aria-hidden', 'true'); } window.__chatterPaintPriv && window.__chatterPaintPriv(); } catch (e) {}
  S.me = null; S.uid = null; S.token = null;
  if (typeof resetNativeNotifState === 'function') resetNativeNotifState();
  if (window.__chatterClearNavHistory) window.__chatterClearNavHistory(); S.convs = []; S.msgs = []; S.out = new Map(); S.conv = null; S.peer = null; S.friends = []; S.blocks = new Set(); paintBlocksBtn(); S.requests = []; S.profiles = {}; S.online = new Set(); S.fbOnline = new Set(); S.noSigDb = false; S.noPres = false; S.noInbox = false; S.seen = new Set(); S.peerRead = {}; S.reply = null; S.typingUntil = 0; hidden = new Set(); stopFlash();
  S.v6 = undefined; S.v7 = undefined; S.v8 = undefined; S.v9 = undefined; S.mperm = {}; Object.keys(MV).forEach(k => delete MV[k]); MO.aud = {}; MO.mode = 'all'; MO.vis = null; S.reqKnown = null; PUSH.srv = undefined; PUSH.last = ''; PUSH.busy = false; hideNBar(); S.stk = null; stkOk = false; stkManage = false; stkSel.clear(); schemaAt = 0; pmUid = null; S.remarks = {}; S.stUsed = null; hideSuggest(); $('emoji-panel').classList.remove('active'); closeProfile();
  clearInterval(GRP.chatT); GRP.chatT = 0; clearInterval(GRP.muteT); GRP.muteT = 0; clearInterval(GC.tipT); GC.tipT = 0; gcTipHide(); clearTimeout(S._juT); closeTextZoom(); closeLightbox(); GRP.list = []; GRP.members = {}; GRP.membersAt = {}; GRP.count = {}; GRP.cursor = {}; GRP.done = new Set(); GRP.loadAt = 0; GRP.invAt = 0; GRP.invLoaded = false;
  GL.info = {}; GL.busy = {}; GL.fail = {}; GL.link = {};
  wsThen = null; muThen = null;
  applyChatBg(''); FBG = {}; fbgUid = null; moCoverApplied = ''; moCoverTried = '';
  try { const _mc = $('mo-cover'), _mci = $('mo-cover-img'); if (_mc) _mc.classList.remove('has-cover'); if (_mci) _mci.style.backgroundImage = ''; } catch (e) {}
  clearTimeout(msgBannerT); msgBannerT = 0;
  try { const _mb = $('msg-banner'); if (_mb) { _mb.classList.remove('on'); _mb.textContent = ''; _mb.onclick = null; } } catch (e) {}
  S.gInvites = []; S._polls = new Map(); S._reacts = new Map();
  msgCacheClear();
  const purgePending = !!(opts && opts.purgePending);
  return Promise.all([imageCleanup, outgoingUid && idbClear(outgoingUid, purgePending)]);
}

/* ================= 登录 / 启动 ================= */
async function start(user) {
  const generation = accountGeneration;
  S.started = true; S.uid = user.id; S._lastUser = user; S._listErr = false; beginImageSession(user.id);
  if (!S.me) { const c = LS.get(ck(user.id)); if (c && c.me) hydrate(c); }
  S.stk = LS.get(stkKey(), null); stkOk = false; S.remarks = LS.get(rmkKey(), {}) || {}; S.mperm = LS.get(mpKey(), {}) || {};
  showApp(); renderAll();                       // 有缓存就先显示（秒开）
  try {
    let b;
    try {
      b = await bootstrap();
    } catch (firstErr) {
      if (generation !== accountGeneration) return;
      const m0 = String((firstErr && firstErr.message) || firstErr || '');
      if (/JWT|401|403|未登录|setup\.sql|同步中/i.test(m0)) throw firstErr;
      await new Promise(r => setTimeout(r, 900));
      if (generation !== accountGeneration) return;
      b = await bootstrap();
    }
    if (generation !== accountGeneration) return;
    if (!b || !b.me) {
      await ensureProfile(user);
      if (generation !== accountGeneration) return;
      b = await bootstrap();
    }
    if (generation !== accountGeneration) return;
    if (!b || !b.me) throw new Error('无法读取账号档案');
    S._listErr = false;
    applyBoot(b); showBanner('');
  } catch (e) {
    if (generation !== accountGeneration) return;
    logErr('boot', e);
    const em = String((e && e.message) || e || '');
    if (!S.me) {
      if (/JWT|401|403|无法读取账号档案|invalid|expired/i.test(em)) {
        teardown(); showAuth('加载失败：' + (em || '请重试')); return;
      }
      S._listErr = true;
      try { renderList(); renderContacts(); } catch (x) {}
      showBanner('网络较慢，数据加载超时，请点下方重试');
      return;
    }
    applySyncError(e);
    try { renderList(); renderContacts(); } catch (x) {}
    showBanner(e.message && /setup\.sql/.test(e.message) ? e.message : '网络较慢，先显示缓存数据…');
  }
  S.started = true;
  if (linkWait) setTimeout(() => goLink(linkWait), 0);   // 点通知打开的 App：直接进那个聊天
  const later = (fn, ms) => setTimeout(() => { if (generation === accountGeneration) fn(); }, ms);
  later(pushSync, 2500);
  later(msgMigrate, 1200);
  startRealtime(); startTimers(); fbStart();
  // 启动时先让列表/消息跑起来，次要请求往后放，别跟 bootstrap 抢连接（国内一条 RTT 就几百毫秒）
  later(function () { heartbeat(true).then(() => { if (generation === accountGeneration) announcePresence(true); }); }, 500);
  later(loadIceConfig, 1200);
  later(() => checkSchema(true), 1800);
  later(setupPresence, 1200);
  later(momentNotifyCheck, 3000);
  later(loadFriendBgs, 1200);
  later(loadBlocks, 900);
  later(maybeShowOnboarding, 1800);
}
async function onAuth(ev, session) {
  if (!session) { if (ev === 'INITIAL_SESSION' || ev === 'SIGNED_OUT') { const prevUid = S.uid; forgetBrowserData(prevUid); teardown(); clearAccountStorage(prevUid); if (ev === 'SIGNED_OUT' && prevUid) LS.del('ch2dr:' + prevUid); showAuth(); $('login-pass').value = ''; } return; }
  if (S.uid && S.uid !== session.user.id) { const prevUid = S.uid; forgetBrowserData(prevUid); teardown(); clearAccountStorage(prevUid); }
  S.token = session.access_token;
  if (ev === 'TOKEN_REFRESHED' && S.started) { try { sb.realtime.setAuth(session.access_token); } catch (e) {} return; }
  if (S.started && S.uid === session.user.id) return;
  await start(session.user);
}
const msgAuth = t => { $('auth-msg').textContent = t; };
let ready = null;
function initClient() {
  // 登录/注册/续期这几个请求加 12 秒超时：国内网络偶尔会让请求一直卡着不回，界面就停在“登录中…”
  const authFetch = function (input, init) {
    const u = String((input && input.url) || input || '');
    const isAuth = u.indexOf('/auth/v1/') >= 0, isBoot = u.indexOf('/rest/v1/rpc/bootstrap') >= 0;
    if ((!isAuth && !isBoot) || !window.AbortController) return fetch(input, init);
    const ctl = new AbortController(), t = setTimeout(function () { ctl.abort(); }, u.indexOf('/auth/v1/signup') >= 0 ? 20000 : (isBoot ? 15000 : 12000)), o = Object.assign({}, init || {});   // 注册与启动拉取分别设超时，防止连接假死卡住界面
    if (o.signal) { try { if (o.signal.aborted) ctl.abort(); else o.signal.addEventListener('abort', function () { ctl.abort(); }); } catch (e) {} }
    o.signal = ctl.signal;
    return fetch(input, o).then(function (r) { clearTimeout(t); return r; }, function (e) { clearTimeout(t); throw e; });
  };
  sb = window.supabase.createClient(API_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }, realtime: { params: { eventsPerSecond: 20 } }, global: { fetch: authFetch } });
  sb.auth.onAuthStateChange((ev, session) => { setTimeout(() => { onAuth(ev, session).catch(e => logErr('auth', e)); }, 0); });
  return sb;
}

/* ================= 草稿 ================= */
let drafts = {}, draftUid = null, draftT = 0, draftST = 0, draftSTMap = {};
const draftDirtyConvs = new Set();
function draftsLoad() { if (draftUid !== S.uid) { drafts = LS.get('ch2dr:' + (S.uid || ''), {}) || {}; draftUid = S.uid; } }
function draftOf(conv) { draftsLoad(); return drafts[conv] || ''; }
function draftMergeWrite(uid, convList, silent) {
  if (!uid || !convList || !convList.length) return true;
  const fresh = LS.get('ch2dr:' + uid, {}) || {};
  convList.forEach(function (c) {
    const v = drafts[c];
    if (v && String(v).trim()) fresh[c] = String(v).slice(0, 5000);
    else delete fresh[c];
  });
  drafts = fresh; draftUid = uid;
  const wrote = LS.set('ch2dr:' + uid, fresh, !!silent);
  if (wrote) convList.forEach(function (c) { draftDirtyConvs.delete(c); });
  return wrote;
}
function draftUploadNow(conv, val, generation, owner) {
  try {
    if (generation !== accountGeneration || !sb || !S.uid || !owner) return;
    sb.from('conversations').update({ draft: val }).eq('owner_acc', owner).eq('conv_key', conv).then(function () {}, function () {});
  } catch (e) {}
}
function flushDrafts() {
  const uid = S.uid, generation = accountGeneration, owner = ME();
  let ok = true;
  try {
    const inp = $('chat-input');
    const dirty = [];
    if (S.conv && uid && draftDirtyConvs.has(S.conv) && inp && typeof inp.value === 'string') {
      const curV = inp.value.replace(/\u2063/g, '');
      draftsLoad();
      if (curV.trim()) drafts[S.conv] = curV.slice(0, 5000);
      else delete drafts[S.conv];
      dirty.push(S.conv);
    }
    if (draftT) {
      clearTimeout(draftT); draftT = 0;
      draftDirtyConvs.forEach(function (c) { if (!dirty.includes(c)) dirty.push(c); });
    }
    if (uid && dirty.length) {
      if (!draftMergeWrite(uid, dirty, true)) ok = false;
    }
  } catch (e) { ok = false; }
  Object.keys(draftSTMap).forEach(function (conv) {
    clearTimeout(draftSTMap[conv]);
    delete draftSTMap[conv];
    const v = drafts[conv] || '';
    draftUploadNow(conv, v.trim() ? v.slice(0, 5000) : null, generation, owner);
  });
  return ok;
}
function draftSave(conv, text, explicit) {
  if (!conv || !S.uid) return;
  if (explicit) draftDirtyConvs.add(conv);
  else if (!draftDirtyConvs.has(conv)) return;
  draftsLoad();
  const uid = S.uid, generation = accountGeneration, owner = ME();
  const v = (text || '').replace(/\u2063/g, '');
  if (v.trim()) drafts[conv] = v.slice(0, 5000); else delete drafts[conv];
  clearTimeout(draftT);
  draftT = setTimeout(() => { draftT = 0; if (generation === accountGeneration && S.uid === uid) draftMergeWrite(uid, Array.from(draftDirtyConvs), false); }, 250);
  // 按会话独立防抖上传：切会话不会取消上一条草稿的云端保存
  if (draftSTMap[conv]) clearTimeout(draftSTMap[conv]);
  draftSTMap[conv] = setTimeout(function () {
    delete draftSTMap[conv];
    draftUploadNow(conv, v.trim() ? v.slice(0, 5000) : null, generation, owner);
  }, 800);
}

/* ================= 通用弹窗 / 菜单 ================= */
let fsOk = null, actItems = [], sheetZ = 2700;
function settingsPayload() {
  const uid = S.uid || '';
  return {
    v: 1,
    settings: {
      theme: LS.get('ch2theme', 'auto'), font: LS.get('ch2font', 'system'),
      bubble: LS.get('ch2bubble', 'violet'), night: LS.get('ch2night', null), imgq: LS.get('ch2imgq', 'orig')
    },
    drafts: LS.get('ch2dr:' + uid, {}),
    hidden: LS.get('ch2del:' + uid, [])
  };
}
function exportSettingsCode() {
  let code = '';
  try { code = 'CH2:' + btoa(unescape(encodeURIComponent(JSON.stringify(settingsPayload())))); } catch (e) { toast('生成失败'); return; }
  copyText(code);
  openForm('本机设置代码（已复制）', [{ ph: '这串代码', val: code, max: 500000 }], function () { return ''; }, '关闭');
}
function applySettingsCode(code) {
  let s = String(code || '').trim().replace(/\s+/g, '');
  // 手机键盘/复制粘贴常把开头弄成小写 ch2:，大小写都认
  if (/^ch2:/i.test(s)) s = 'CH2:' + s.slice(4);
  if (!/^CH2:/.test(s)) return false;
  let b64 = s.slice(4).replace(/-/g, '+').replace(/_/g, '/'); while (b64.length % 4) b64 += '='; let d; try { d = JSON.parse(decodeURIComponent(escape(atob(b64)))); } catch (e) { return false; }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const uid = S.uid || '', x = (d.settings && typeof d.settings === 'object') ? d.settings : {};
  if (typeof x.theme === 'string' && x.theme.length <= 24) LS.set('ch2theme', x.theme);
  if (typeof x.font === 'string' && x.font.length <= 24) LS.set('ch2font', x.font);
  if (typeof x.bubble === 'string' && x.bubble.length <= 24) LS.set('ch2bubble', x.bubble);
  if (x.night && typeof x.night === 'object' && !Array.isArray(x.night)) { const nf = typeof x.night.from === 'string' && /^\d{1,2}:\d{2}$/.test(x.night.from) ? x.night.from : '23:00', nt = typeof x.night.to === 'string' && /^\d{1,2}:\d{2}$/.test(x.night.to) ? x.night.to : '07:00'; LS.set('ch2night', { on: !!x.night.on, from: nf, to: nt }); }
  if (typeof x.imgq === 'string' && x.imgq.length <= 24) LS.set('ch2imgq', x.imgq);
  if (d.drafts && typeof d.drafts === 'object' && !Array.isArray(d.drafts)) LS.set('ch2dr:' + uid, d.drafts);
  if (Array.isArray(d.hidden) && d.hidden.every(v => typeof v === 'string')) LS.set('ch2del:' + uid, d.hidden);
  return true;
}
function importSettingsCode() {
  openForm('粘贴设置代码', [{ ph: '把导出的代码整段粘贴进来', max: 500000 }], function (vals) {
    if (!applySettingsCode(vals[0])) return '代码不对，检查有没有复制完整';
    toast('已导入，正在刷新…');
    setTimeout(function () { location.reload(); }, 700);
    return '';
  }, '导入');
}
function raiseSheet(sheetId, backdropId) {
  sheetZ += 4;
  if (sheetZ > 2960 || sheetZ < 2700) sheetZ = 2700;   // 始终位于菜单之上、预览与 Toast(9999) 之下
  const overMedia = ($('lightbox')?.classList.contains('active') || $('lightbox')?.classList.contains('open') || $('cm-video-modal')?.classList.contains('active'));
  const z = overMedia ? 3160 : sheetZ;
  const b = document.getElementById(backdropId), s = document.getElementById(sheetId);
  if (b) b.style.zIndex = z;
  if (s) s.style.zIndex = z + 1;
}
let formSeq = 0, formPending = 0;
function openForm(title, fields, onOk, okText, opts) {
  const mySeq = ++formSeq;
  raiseSheet('form-sheet', 'form-backdrop');
  $('fs-title').textContent = title; $('fs-msg').textContent = '';
  $('fs-fields').innerHTML = fields.map((f, i) => (f.label ? '<label class="fs-hint" for="fsf' + i + '" style="margin-top:0;margin-bottom:4px;display:block">' + esc(f.label) + '</label>' : '') + (f.multiline ? '<textarea id="fsf' + i + '" rows="4" style="width:100%;resize:vertical" maxlength="' + (f.max || 60) + '" placeholder="' + esc(f.ph || '') + '"' + (f.readonly ? ' readonly' : '') + '></textarea>' : '<input id="fsf' + i + '" class="' + (f.mono ? 'fs-mono' : '') + '" type="' + (f.type || 'text') + '" placeholder="' + esc(f.ph || '') + '" value="' + esc(f.val || '') + '" maxlength="' + (f.max || 60) + '" autocomplete="' + esc(f.ac || 'off') + '" autocapitalize="none"' + (f.readonly ? ' readonly' : '') + '>' + (f.hint ? '<div class="fs-hint">' + esc(f.hint) + '</div>' : ''))).join('') + ((opts && opts.after) || '');
  fields.forEach((f, i) => { if (f.multiline) $('fsf' + i).value = f.val || ''; });
  $('fs-ok').textContent = okText || '确定'; $('fs-ok').disabled = false;
  $('form-sheet').dataset.locked = (opts && opts.lockBackdrop) ? '1' : '';
  if ($('fs-cancel')) $('fs-cancel').style.display = (opts && opts.hideCancel) ? 'none' : '';
  if (opts && opts.mount) { try { opts.mount(); } catch (e) { logErr('formMount', e); } }
  fsOk = async () => {
    if (mySeq !== formSeq || $('fs-ok').disabled) return;
    const vals = fields.map((f, i) => $('fsf' + i).value);
    $('fs-ok').disabled = true;
    formPending++;
    try {
      const err = await onOk(vals);
      if (mySeq !== formSeq) return;
      if (err) { $('fs-msg').textContent = err; $('fs-ok').disabled = false; return; }
      closeForm();
    } catch (e) {
      logErr('form', e);
      if (mySeq !== formSeq) return;
      $('fs-msg').textContent = '失败：' + ((e && e.message) || e);
      $('fs-ok').disabled = false;
    } finally {
      formPending = Math.max(0, formPending - 1);
    }
  };
  $('form-backdrop').classList.add('active'); $('form-sheet').classList.add('active');
  if (!(opts && opts.noFocus)) setTimeout(() => { if (mySeq !== formSeq) return; const f = $('fsf0'); if (f && !f.readOnly) f.focus(); }, 60);
}
function closeForm() { formSeq++; $('form-backdrop').classList.remove('active'); $('form-sheet').classList.remove('active'); $('form-sheet').dataset.locked = ''; if ($('fs-cancel')) $('fs-cancel').style.display = ''; if ($('fs-ok')) $('fs-ok').disabled = false; fsOk = null; }
function openActs(title, items) {
  raiseSheet('act-sheet', 'act-backdrop');
  actItems = items; $('as-title').textContent = title;
  $('as-items').innerHTML = items.map((it, i) => '<button type="button" class="menu-item' + (it.danger ? '' : ' plain') + '" data-i="' + i + '">' + esc(it.label) + '</button>').join('');
  $('act-backdrop').classList.add('active'); $('act-sheet').classList.add('active'); actOpenAt = now();
}
let actOpenAt = 0;
function closeActs() { $('act-backdrop').classList.remove('active'); $('act-sheet').classList.remove('active'); }

/* ================= 账号：头像 / 昵称 / 密码 ================= */
function notifyFriends() { if (!S.token) return; S.friends.forEach(a => bcast('u:' + a, 'fr', { from: ME() })); }
function editNick() {
  openForm('修改昵称', [{ ph: '新昵称（1-20 个字）', val: S.me.nickname, max: 20 }], async ([v]) => {
    v = (v || '').trim(); if (!v) return '昵称不能为空'; if (v.length > 20) return '最多 20 个字';
    if (v === S.me.nickname) return null;
    const { data, error } = await sb.from('profiles').update({ nickname: v }).eq('id', S.uid).select('id');
    if (error || !data || !data.length) return '保存失败：' + ((error && error.message) || '没有权限');
    S.me = Object.assign({}, S.me, { nickname: v }); S.profiles[ME()] = S.me;
    renderMe(); saveCache(); notifyFriends(); toast('昵称已修改'); return null;
  }, '保存');
}
function editSign() {
  openForm('修改个性签名', [{ ph: '最多 40 字，可留空', val: (S.me && S.me.signature) || '', max: 40 }], async ([v]) => {
    v = String(v || '').replace(/\s+/g, ' ').trim();
    if (v.length > 40) return '最多 40 个字';
    if (v === ((S.me && S.me.signature) || '')) return null;
    const { data, error } = await sb.from('profiles').update({ signature: v }).eq('id', S.uid).select('id');
    if (error || !data || !data.length) return '保存失败：' + ((error && error.message) || '没有权限');
    S.me = Object.assign({}, S.me, { signature: v }); S.profiles[ME()] = S.me;
    renderMe(); saveCache(); notifyFriends(); toast(v ? '个性签名已修改' : '个性签名已清空'); return null;
  }, '保存');
}
function editPass() {
  openForm('修改密码', [
    { type: 'password', ph: '当前密码', max: 72, ac: 'current-password' },
    { type: 'password', ph: '新密码（至少 6 位）', max: 72, ac: 'new-password' },
    { type: 'password', ph: '再输入一次新密码', max: 72, ac: 'new-password' }
  ], async ([o, n, n2]) => {
    if (!o) return '请输入当前密码'; if ((n || '').length < 6) return '新密码至少 6 位'; if (n !== n2) return '两次输入的新密码不一致'; if (n === o) return '新密码不能和当前密码相同';
    const u = await sb.auth.getUser(); const email = u && u.data && u.data.user && u.data.user.email;
    if (!email) return '读取账号信息失败，请退出重新登录后再试';
    const v = await sb.auth.signInWithPassword({ email, password: o });
    if (v.error) return /rate|too many/i.test(v.error.message || '') ? '尝试次数太多，请稍后再试' : '当前密码不对';
    const r = await sb.auth.updateUser({ password: n });
    if (r.error) return authErrText(r.error, '修改密码');
    toast('密码已修改'); return null;
  }, '修改');
}
async function squareJpeg(file, size) {
  let bmp; try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { bmp = await createImageBitmap(file); }
  const side = Math.min(bmp.width, bmp.height), out = Math.min(size, side);
  const cv = document.createElement('canvas'); cv.width = out; cv.height = out;
  cv.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out); if (bmp.close) bmp.close();
  return await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.9));
}
async function setAvatar(file) {
  if (!isImageFile(file)) { toast('请选择图片'); return; }
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  if (!uid || !meAcc) return;
  toast('正在上传头像…');
  let blob = null; try { blob = await squareJpeg(file, 400); } catch (e) { logErr('avatar', e); }
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (!blob) { if (file.size > 5 * 1048576) { toast('这张图片无法处理，请换一张'); return; } blob = file; }
  const { contentType: act, ext: aext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  const path = meAcc + '/avatar_' + now() + '.' + aext;
  const up = await storageUploadWithTimeout(path, blob, { contentType: act, cacheControl: '31536000' }, 45000, { isActive: () => gen === accountGeneration && S.uid === uid });
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (up.error) throw up.error;
  const url = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
  const { data, error } = await sb.from('profiles').update({ avatar_url: url }).eq('id', uid).select('id');
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (error || !data || !data.length) throw error || new Error('保存失败');
  const old = S.me && S.me.avatar_url;
  S.me = Object.assign({}, S.me, { avatar_url: url }); S.profiles[meAcc] = S.me; renderMe(); saveCache(); notifyFriends(); toast('头像已更新');
  try { const m = old && /\/chat-media\/([^?]+)/.exec(old); if (m) { const key = decodeURIComponent(m[1]); if (key.indexOf(meAcc + '/avatar_') === 0) sb.storage.from('chat-media').remove([key]); } } catch (e) {}
}

/* ================= 聊天背景 ================= */
async function fitJpeg(file, maxW, q) {
  let bmp; try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) { bmp = await createImageBitmap(file); }
  const scale = Math.min(1, maxW / bmp.width);
  const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(bmp, 0, 0, w, h); if (bmp.close) bmp.close();
  return await new Promise(r => cv.toBlob(r, 'image/jpeg', q));
}
function safeCssBgUrl(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^blob:/i.test(s)) return s.replace(/["'\\()\r\n]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  try {
    const p = new URL(s, location.href);
    if (p.protocol !== 'https:' && p.protocol !== 'http:') return '';
    return p.href.replace(/["'\\()\r\n]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  } catch (e) { return ''; }
}
function applyChatBg(url) {
  const safe = safeCssBgUrl(url);
  const v = safe ? 'url("' + safe + '")' : 'none';
  document.documentElement.style.setProperty('--chat-bg', v);
  const cv = document.getElementById('chat-view');
  if (cv) cv.style.backgroundImage = v;   // 同时写到元素上，避免变量在某些时机丢失导致背景“消失”
  document.body.classList.toggle('has-chat-bg', !!safe);
}
let FBG = {}, fbgUid = null;
function fbgLoad() { if (fbgUid !== S.uid) { FBG = LS.get('ch2fbg:' + (S.uid || ''), {}) || {}; fbgUid = S.uid; } }
function friendBgOf(acc) { fbgLoad(); return FBG[acc] || ''; }
function paintMeBgPreview(url) {
  const pv = document.getElementById('me-ap-preview'); if (!pv) return;
  const safe = safeCssBgUrl(url);
  pv.style.backgroundImage = safe ? ('url("' + safe + '")') : '';
  pv.style.backgroundSize = safe ? 'cover' : '';
  pv.style.backgroundPosition = safe ? 'center' : '';
  pv.classList.toggle('has-bg', !!safe);
}
function applyChatFor(conv, peer) {
  paintMeBgPreview((S.me && S.me.bg_url) || '');
  if (conv && !isGroupKey(conv) && peer) { const u = friendBgOf(peer); if (u) { applyChatBg(u); return; } }
  applyChatBg((S.me && S.me.bg_url) || '');
}
let moCoverApplied = '', moCoverTried = '';
const moCoverKey = () => 'ch2cov:' + (S.uid || 'anon');
function moCoverURL() {
  const u = (S.me && S.me.cover_url) || '';
  if (u) return u;
  try { return LS.get(moCoverKey(), '') || ''; } catch (e) { return ''; }
}
// 朋友圈封面：只用 cover_url，不再拿聊天背景顶（聊天背景是聊天背景，两回事）。
// 先预加载图片，加载完再淡入，避免“先空一下再闪出来”；同一张不重复设。
function applyMomentCover() {
  const el = $('mo-cover'), img = $('mo-cover-img'); if (!el || !img) return;
  const u = moCoverURL();
  if (!u) { el.classList.remove('has-cover'); img.style.backgroundImage = ''; moCoverApplied = ''; moCoverTried = ''; return; }
  if (u === moCoverApplied) { el.classList.add('has-cover'); return; }
  if (u === moCoverTried) return;
  moCoverTried = u;
  const done = function () {
    if (moCoverTried !== u || !img) return;
    const _su = safeCssBgUrl(u); if (!_su) { el.classList.remove('has-cover'); return; }
    img.style.backgroundImage = 'url("' + _su + '")';
    el.classList.add('has-cover'); moCoverApplied = u;
    try { LS.set(moCoverKey(), u); } catch (e) {}
  };
  const pre = new Image();
  pre.onload = done;
  pre.onerror = function () { if (moCoverTried === u) el.classList.remove('has-cover'); };
  pre.src = u;
  if (pre.complete && pre.naturalWidth) done();
}
// bootstrap 不带 cover_url：单独拉一次自己的封面，不然刚打开时只能拿聊天背景顶（那正是之前“封面不对/有时不出现”的根因）
let myCoverAt = 0;
function loadMyCover() {
  if (!sb || !S.uid || now() - myCoverAt < 30000) return;
  const gen = accountGeneration, uid = S.uid;
  myCoverAt = now();
  sb.from('profiles').select('cover_url').eq('id', uid).maybeSingle().then(function (r) {
    if (gen !== accountGeneration || S.uid !== uid || !r || r.error) return;
    const u = (r.data && r.data.cover_url) || '';
    if (S.me) { S.me.cover_url = u; S.profiles[ME()] = S.me; }
    try { if (u) LS.set(moCoverKey(), u); else LS.del(moCoverKey()); } catch (e) {}
    applyMomentCover();
  }, function () {});
}
async function loadFriendBgs() {
  if (!sb || !S.me) return;
  const gen = accountGeneration, uid = S.uid;
  try {
    const { data, error } = await sb.from('chat_backgrounds').select('peer_acc,url').eq('owner_acc', ME());
    if (error || gen !== accountGeneration || S.uid !== uid) return;
    const nextFbg = {};
    (data || []).forEach(function (x) { if (x && x.peer_acc && x.url) nextFbg[x.peer_acc] = x.url; });
    FBG = nextFbg; fbgUid = S.uid;
    LS.set('ch2fbg:' + S.uid, FBG);
    Object.keys(FBG).slice(0, 12).forEach(function (k) { warmBgImage(FBG[k]); });
    if (S.conv && !isGroupKey(S.conv)) applyChatFor(S.conv, S.peer);
  } catch (e) { logErr('loadFbg', e); }
}
function hideBgUI() {
  try { ['btn-bg', 'btn-bg-clear', 'bg-input'].forEach(function (id) { const el = $(id); if (el) el.style.display = 'none'; }); } catch (e) {}
}
let bgFetched = false;
function ensureChatBg() {
  if (!S.uid) { bgFetched = false; return; }
  if (bgFetched) return; bgFetched = true;
  if (S.me && typeof S.me.bg_url === 'string') applyChatFor(S.conv, S.peer);
  const gen = accountGeneration, uid = S.uid;
  sb.from('profiles').select('bg_url').eq('id', uid).maybeSingle().then(function (r) {
    if (gen !== accountGeneration || S.uid !== uid) return;
    if (r && r.error) { hideBgUI(); return; }
    const v = (r && r.data && r.data.bg_url) || '';
    if (S.me) S.me.bg_url = v;
    try { if (v) LS.set('ch2mybg:' + uid, v); else LS.del('ch2mybg:' + uid); } catch (e) {}
    if (v) warmBgImage(v);
    applyChatFor(S.conv, S.peer); applyMomentCover();
  }).catch(function () { if (gen === accountGeneration) hideBgUI(); });
}
async function setChatBg(file) {
  if (!isImageFile(file)) { toast('请选择图片'); return; }
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  if (!uid || !meAcc) return;
  toast('正在上传背景…');
  let blob = null; try { blob = await fitJpeg(file, 1280, 0.82); } catch (e) { logErr('bg', e); }
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (!blob) { if (file.size > 8 * 1048576) { toast('图片太大，换一张'); return; } blob = file; }
  const { contentType: bct, ext: bext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  const path = meAcc + '/bg_' + now() + '.' + bext;
  const up = await storageUploadWithTimeout(path, blob, { contentType: bct, cacheControl: '31536000' }, 45000, { isActive: () => gen === accountGeneration && S.uid === uid });
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (up.error) throw up.error;
  const url = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
  const { data, error } = await sb.from('profiles').update({ bg_url: url }).eq('id', uid).select('id');
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (error || !data || !data.length) throw error || new Error('保存失败');
  const old = S.me && S.me.bg_url;
  S.me = Object.assign({}, S.me, { bg_url: url }); S.profiles[meAcc] = S.me;
  try { LS.set('ch2mybg:' + uid, url); } catch (e) {} warmBgImage(url);
  applyChatFor(S.conv, S.peer); applyMomentCover(); saveCache(); toast('聊天背景已更新');
  try { const m = old && /\/chat-media\/([^?]+)/.exec(old); if (m) { const k = decodeURIComponent(m[1]); if (k.indexOf(meAcc + '/bg_') === 0) sb.storage.from('chat-media').remove([k]); } } catch (e) {}
}
async function setPersonalCover(file) {
  if (!isImageFile(file)) { toast('请选择图片'); return; }
  const gen = accountGeneration, meAcc = ME(), uid = S.uid;
  toast('正在上传封面…');
  let blob = null; try { blob = await fitJpeg(file, 1600, 0.85); } catch (e) { logErr('cover', e); }
  if (gen !== accountGeneration) return;
  if (!blob) blob = file;
  const { contentType: cct, ext: cext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  const path = meAcc + '/cover_' + now() + '.' + cext;
  const up = await storageUploadWithTimeout(path, blob, { contentType: cct, cacheControl: '31536000' }, 45000, { isActive: () => gen === accountGeneration });
  if (gen !== accountGeneration) return;
  if (up.error) throw up.error;
  const url = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
  const { data, error } = await sb.from('profiles').update({ cover_url: url }).eq('id', uid).select('id');
  if (gen !== accountGeneration) return;
  if (error || !data || !data.length) throw error || new Error('保存失败');
  const old = S.me.cover_url;
  S.me = Object.assign({}, S.me, { cover_url: url }); S.profiles[ME()] = S.me;
  try { LS.set(moCoverKey(), url); } catch (e) {}
  applyMomentCover(); saveCache(); toast('封面已更新');
  try { const m = old && /\/chat-media\/([^?]+)/.exec(old); if (m) { const k = decodeURIComponent(m[1]); if (k.indexOf(ME() + '/cover_') === 0) sb.storage.from('chat-media').remove([k]); } } catch (e) {}
}
async function setFriendBg(file) {
  if (!isImageFile(file) || !S.peer || isGroupKey(S.conv)) { toast('请选择图片'); return; }
  const peer = S.peer, conv = S.conv, gen = accountGeneration, meAcc = ME();
  toast('正在上传专属背景…');
  let blob = null; try { blob = await fitJpeg(file, 1280, 0.82); } catch (e) { logErr('fbg', e); }
  if (gen !== accountGeneration) return;
  if (!blob) blob = file;
  const { contentType: fbct, ext: fbext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  const path = meAcc + '/fbg_' + peer + '_' + now() + '.' + fbext;
  const up = await storageUploadWithTimeout(path, blob, { contentType: fbct, cacheControl: '31536000' }, 45000, { isActive: () => gen === accountGeneration });
  if (gen !== accountGeneration) return;
  if (up.error) throw up.error;
  const url = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
  const old = friendBgOf(peer);
  const syn = await sb.from('chat_backgrounds').upsert({ owner_acc: meAcc, peer_acc: peer, url: url, updated_at: new Date().toISOString() }, { onConflict: 'owner_acc,peer_acc' });
  if (gen !== accountGeneration) return;
  if (syn && syn.error) logErr('fbgSync', syn.error);
  fbgLoad(); FBG[peer] = url; LS.set('ch2fbg:' + S.uid, FBG);
  if (S.conv === conv && S.peer === peer) applyChatFor(S.conv, S.peer);
  toast('已设置专属聊天背景');
  if (!syn || !syn.error) {
    try {
      const m = old && /\/chat-media\/([^?]+)/.exec(old);
      if (m) { const k = decodeURIComponent(m[1]); if (k.indexOf(meAcc + '/fbg_') === 0) sb.storage.from('chat-media').remove([k]); }
    } catch (e) {}
  }
}
function clearFriendBg() {
  if (!S.peer || isGroupKey(S.conv)) return;
  const old = friendBgOf(S.peer), peer = S.peer;
  delete FBG[peer]; LS.set('ch2fbg:' + S.uid, FBG);
  applyChatFor(S.conv, peer); toast('已恢复默认聊天背景');
  sb.from('chat_backgrounds').delete().eq('owner_acc', ME()).eq('peer_acc', peer).then(function (r) { if (r && r.error) logErr('fbgSync', r.error); }, function (e) { logErr('fbgSync', e); });
  try { const m = old && /\/chat-media\/([^?]+)/.exec(old); if (m) { const k = decodeURIComponent(m[1]); if (k.indexOf(ME() + '/fbg_') === 0) sb.storage.from('chat-media').remove([k]); } } catch (e) {}
}
function openFriendBgMenu() {
  if (!S.peer || isGroupKey(S.conv)) return;
  const has = !!friendBgOf(S.peer);
  const items = [{ label: '设置专属背景', fn: function () { const i = $('friend-bg-input'); i.value = ''; i.click(); } }];
  if (has) items.push({ label: '恢复默认背景', danger: true, fn: clearFriendBg });
  items.push({ label: '取消', fn: null });
  openActs('和“' + peerName(S.peer) + '”的聊天背景', items);
}
async function clearChatBg() {
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  if (!uid || !meAcc) return;
  const { error } = await sb.from('profiles').update({ bg_url: null }).eq('id', uid);
  if (gen !== accountGeneration || S.uid !== uid) return;
  if (error) throw error;
  S.me = Object.assign({}, S.me, { bg_url: '' }); S.profiles[meAcc] = S.me;
  try { LS.del('ch2mybg:' + uid); } catch (e) {}
  applyChatFor(S.conv, S.peer); applyMomentCover(); saveCache(); toast('已恢复默认背景');
}
(function wireChatBg() {
  const b = $('btn-bg'), cl = $('btn-bg-clear'), inp = $('bg-input');
  if (b && inp) b.onclick = function () { inp.value = ''; inp.click(); };
  if (inp) inp.onchange = function () { const f = inp.files && inp.files[0]; if (f) setChatBg(f).catch(function (e) { logErr('bg', e); toast('背景上传失败：' + (e && e.message ? e.message : e)); }); };
  if (cl) cl.onclick = function () { openActs('恢复默认背景？', [{ label: '确认恢复', fn: function () { clearChatBg().catch(function (e) { logErr('bg', e); toast('操作失败'); }); } }, { label: '取消', danger: true, fn: function () {} }]); };
})();

/* ================= 全局健壮性：脚本错误上报 / 粘贴发图 / 离开提醒 ================= */
window.onerror = function (msg, src, line, col, err) {
  try { logErr('window', String(msg) + ' @' + (src || '') + ':' + line + ':' + col); } catch (e) {}
  return false;
};
document.addEventListener('paste', function (e) {
  try {
    if (!S || !S.conv) return;
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === 'file' && /^image\//.test(items[i].type)) {
        const f = items[i].getAsFile();
        if (f) { e.preventDefault(); sendImage(f, true); return; }
      }
    }
  } catch (err) {}
});
window.addEventListener('beforeunload', function (e) {
  try {
    let pending = 0;
    if (S && S.out && S.out.forEach) S.out.forEach(function (m) { if (m && (m._st === 'sending' || m._st === 'failed')) pending++; });
    if (pending > 0) { e.preventDefault(); e.returnValue = ''; return ''; }
  } catch (err) {}
});

/* ================= 界面缩放 / Esc 关闭 / 搜索聊天记录 ================= */
document.addEventListener('keydown', function (e) {
  if (e.key !== 'Escape') return;
  try {
    if ($('priv-veil')?.classList.contains('on')) { e.preventDefault(); return; }
    if ($('lightbox')?.classList.contains('open') || $('lightbox')?.classList.contains('active')) { closeLightbox(); return; }
    if ($('text-zoom')?.classList.contains('active')) { closeTextZoom(); return; }
    if ($('act-sheet')?.classList.contains('active')) { closeActs(); return; }
    if ($('cm-video-modal')?.classList.contains('active')) { closeCmVideo(); return; }
    if ($('chat-media')?.classList.contains('active')) { closeMediaGallery(); return; }
    if ($('chat-search')?.classList.contains('active')) { closeSearch(); return; }
    if (document.body.classList.contains('ws-open') && window.ChatterSearch?.closeNow) { window.ChatterSearch.closeNow(); return; }
    if (document.body.classList.contains('mu-open') && window.ChatterMusic?.closeNow) { window.ChatterMusic.closeNow(); return; }
    if (navPanel) { closeNavigation(true); return; }
    if ($('form-sheet')?.classList.contains('active')) { if ($('form-sheet').dataset.locked !== '1') closeForm(); return; }
    if ($('msg-menu')?.classList.contains('active')) { closeMenu(); return; }
    if ($('vis-sheet')?.classList.contains('active')) { closeVis(); return; }
    if ($('moment-sheet')?.classList.contains('active')) { closeMomentCompose(); return; }
    if ($('profile-card')?.classList.contains('active')) { closeProfile(); return; }
    if ($('gi-sheet')?.classList.contains('active')) { closeGrpInfo(); return; }
    if ($('bub-sheet')?.classList.contains('active')) { $('bub-sheet').classList.remove('active'); $('bub-backdrop').classList.remove('active'); return; }
    if ($('pick-sheet')?.classList.contains('active')) { closePick(); return; }
    if ($('imgedit-sheet')?.classList.contains('active')) { ieClose(); return; }
    if ($('ipv-sheet')?.classList.contains('active')) { closeImgPreview(false); return; }
    if ($('vpv-sheet')?.classList.contains('active')) { if (!VPV.busy) closeVideoPreview(null); return; }
    if (document.body.classList.contains('chat-open')) { closeChat(); return; }
  } catch (x) {}
});
function searchMsgs() {
  openForm('搜索聊天记录', [{ ph: '输入关键词，比如“发票”', max: 40 }], async function (vals) {
    const q = String((vals && vals[0]) || '').trim().replace(/[%_\\]/g, '');
    if (!q) return;
    const gen = accountGeneration;
    toast('搜索中…');
    try {
      const { data, error } = await sb.from('messages')
        .select('id,conv_key,from_acc,to_acc,body,type,created_at')
        .eq('type', 'text')
        .ilike('body', '%' + q + '%')
        .order('created_at', { ascending: false })
        .limit(40);
      if (gen !== accountGeneration) return;
      if (error) throw error;
      const ql = q.toLowerCase();
      const rows = (data || []).map(rowToMsg).filter(function (m) { return m && m.type === 'text' && !isHidden(m) && !isCtrlMsg(m) && !parseMusicMsg(m.body) && !parsePollMsg(m.body) && !parseLocMsg(m.body) && !parseWebMsg(m.body) && !parsePlanMsg(m.body) && parseQ(m.body).text.toLowerCase().indexOf(ql) >= 0; });
      if (!rows.length) { toast('没有找到相关消息'); return; }
      const items = rows.slice(0, 12).map(function (m) {
        const gp = isGroupKey(m.conv);
        const other = m.from_acc === ME() ? m.to_acc : m.from_acc;
        const conv = gp ? m.conv : convKeyOf(ME(), other);
        const txt = (parseQ(m.body).text || ('[' + m.type + ']')).replace(/\s+/g, ' ').slice(0, 24);
        const dt = m.created_at ? new Date(m.created_at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) + ' ' : '';
        const label = dt + (gp ? grpName(m.conv) + ' · ' + peerName(m.from_acc) : peerName(other)) + '：' + txt;
        return { label: label, fn: function () { openConv(conv, gp ? conv : other).then(function () { if (S.conv === conv) gotoMsg(m.id); }); } };
      });
      items.push({ label: '关闭', danger: true, fn: function () {} });
      openActs('找到 ' + rows.length + ' 条' + (rows.length > 12 ? '（显示最近 12 条）' : ''), items);
    } catch (e) { logErr('search', e); toast('搜索失败：' + (e && e.message ? e.message : e)); }
  });
}
/* ================= 群聊 ================= */
// 群会话键统一是 g:<群id>：会话列表里就是普通一条会话，点开就是正常聊天窗口
const GRP = { list: [], members: {}, membersAt: {}, count: {}, cursor: {}, done: new Set(), loadAt: 0, chatT: 0, muteT: 0, invAt: 0, invLoaded: false };
const MO = { list: [], likes: {}, comments: {}, cursor: null, has: true, loading: false, imgs: [], urls: [], notices: [], ats: [], loadAt: 0, mode: 'all', vis: null, aud: {} };
let moAtSel = [];   // 评论时选中的 @ 好友 [{acc,name}]
function grpOf(k) { const id = gidOf(k); if (!id) return null; return GRP.list.find(function (x) { return x.id === id; }) || null; }
function grpName(k) { const g = grpOf(k); return g ? g.name : '群聊'; }
function grpErr(e) {
  const m = String((e && (e.message || e)) || '');
  if (/row-level security|42501/i.test(m)) return '没有权限（数据库策略拦截）';
  if (/duplicate|23505/i.test(m)) return '已经有这个群了';
  if (/invalid input syntax/i.test(m)) return '群 id 格式不对';
  return m || '请重试';
}
function grpCacheSave() { try { LS.set('ch2grp:' + (S.uid || ''), GRP.list.map(function (x) { return { id: x.id, name: x.name, owner_acc: x.owner_acc, avatar_url: x.avatar_url || '', mute_all: !!x.mute_all, join_approval: !!x.join_approval }; })); } catch (e) {} }
async function grpLoad(force) {
  if (!sb || !S.me) return;
  if (!force && now() - GRP.loadAt < 5000) return;
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  GRP.loadAt = now();
  try {
    const r = await sb.from('chat_group_members').select('group_id').eq('account_id', meAcc);
    if (gen !== accountGeneration || S.uid !== uid) return;
    if (r.error) throw r.error;
    const ids = [];
    (r.data || []).forEach(function (x) { if (x && x.group_id && ids.indexOf(x.group_id) < 0) ids.push(x.group_id); });
    let list = [];
    if (ids.length) {
      const g = await sb.from('chat_groups').select('id,name,owner_acc,avatar_url,mute_all,join_approval,notice,notice_at').in('id', ids);
      if (gen !== accountGeneration || S.uid !== uid) return;
      if (g.error) throw g.error;
      list = g.data || [];
      try {   // 成员数一次查出来，通讯录里的群聊也显示人数
        const cm = await sb.from('chat_group_members').select('group_id').in('group_id', ids);
        if (gen !== accountGeneration || S.uid !== uid) return;
        if (!cm.error) { const cnt = {}; (cm.data || []).forEach(function (r) { cnt[r.group_id] = (cnt[r.group_id] || 0) + 1; }); list.forEach(function (x) { GRP.count[x.id] = cnt[x.id] || 0; }); }
      } catch (e) {}
    }
    GRP.list = list; grpCacheSave();
    try { startGrpRealtime(); } catch (e) {}   // 群变了（新进群/退群）：重新订阅
    const set = new Set(ids);
    const keep = S.convs.filter(function (c) { return !isGroupKey(c.convKey) || set.has(gidOf(c.convKey)); });
    if (keep.length !== S.convs.length) S.convs = keep;
    list.forEach(function (x) {
      const c = convOf('g:' + x.id);
      if (c && !parseQ(c.last_body).text) fixPreview(c.convKey);
      if (!GRP.cursor['g:' + x.id]) GRP.cursor['g:' + x.id] = Date.parse(c && c.last_ts || 0) || (now() - 60000);
    });
    sched('list');
    sched('contacts');
    if (S.conv && isGroupKey(S.conv)) { renderChatTitle(); renderGrpNotice(); grpOpenMeta(S.conv); }
  } catch (e) { logErr('grpLoad', e); }
}
async function grpMembers(gid, force) {
  if (!gid) return [];
  if (!force && GRP.members[gid] && now() - (GRP.membersAt[gid] || 0) < 10000) return GRP.members[gid];
  const gen = accountGeneration, uid = S.uid;
  const r = await sb.from('chat_group_members').select('account_id,role,title,title_on,muted_until').eq('group_id', gid);
  if (gen !== accountGeneration || S.uid !== uid) return [];
  if (r.error) throw r.error;
  const ms = r.data || [];
  GRP.members[gid] = ms; GRP.membersAt[gid] = now(); GRP.count[gid] = ms.length;
  if (S.conv === 'g:' + gid) { applyMuteState(); if (S.msgs.length) chatRender(S.stick); }
  sched('contacts');
  const need = ms.map(function (m) { return m.account_id; }).filter(function (a) { return a && !S.profiles[a]; });
  if (need.length) {
    const p = await sb.from('profiles').select('account_id,nickname,avatar_url,bubble_color').in('account_id', need);
    if (gen !== accountGeneration || S.uid !== uid) return [];
    if (p && p.data) p.data.forEach(function (x) { S.profiles[x.account_id] = x; });
    const needC = ms.map(function (m) { return m.account_id; }).filter(function (a) { return a && !(S.profiles[a] && S.profiles[a].bubble_color); });
    if (needC.length) {
      const pc = await sb.from('profiles').select('account_id,bubble_color').in('account_id', needC);
      if (gen !== accountGeneration || S.uid !== uid) return [];
      if (pc && pc.data) pc.data.forEach(function (x) { S.profiles[x.account_id] = Object.assign(S.profiles[x.account_id] || {}, x); rememberColor(x.account_id, x.bubble_color); });
      if (S.conv === 'g:' + gid && S.msgs.length) chatRender(S.stick);
    }
    sched('list');
  }
  return ms;
}
function grpOpenMeta(key) {
  const gid = gidOf(key); if (!gid) return;
  grpMembers(gid).then(function () { if (S.conv === key) renderChatTitle(); }, function (e) { logErr('grpMeta', e); });
}
function noticeAckKey() { return 'ch2na:' + (S.uid || ''); }
function noticeAcked(gid, at) { try { const m = LS.get(noticeAckKey(), {}) || {}; return m[gid] && m[gid] === at; } catch (e) { return false; } }
function ackNotice(gid, at) { try { const m = LS.get(noticeAckKey(), {}) || {}; m[gid] = at; LS.set(noticeAckKey(), m); } catch (e) {} }
function renderGrpNotice() {
  const el = $('grp-notice'); if (!el) return;
  const g = (S.conv && isGroupKey(S.conv)) ? grpOf(S.conv) : null;
  const t = g && g.notice ? String(g.notice).trim() : '';
  const at = (g && g.notice_at) || '';
  if (!t || noticeAcked(g.id, at)) { el.classList.remove('show'); el.innerHTML = ''; el.onclick = null; return; }
  el.innerHTML = '<span class="gn-text"><b>群公告</b>' + esc(t.replace(/\s+/g, ' ').slice(0, 40)) + '</span><button id="gn-ok" type="button">知道了</button>';
  el.classList.add('show');
  el.onclick = function (e) {
    const ok = e.target.closest('#gn-ok');
    if (ok) { e.stopPropagation(); ackNotice(g.id, at); el.classList.remove('show'); el.innerHTML = ''; return; }
    openActs('群公告', [{ label: t, fn: null }, { label: '关闭', fn: null }]);
  };
}
function editGroupNotice(gid) {
  const g = GRP.list.find(function (x) { return x.id === gid; }) || {};
  openForm('群公告', [{ ph: '群公告（最多 300 字）', hint: '留空就是删除公告', max: 300, val: g.notice || '' }], async function (vals) {
    const v = String((vals && vals[0]) || '').trim();
    const r = await sb.rpc('set_group_notice', { p_gid: gid, p_text: v });
    if (r.error) return '保存失败：' + grpErr(r.error);
    g.notice = v || null; g.notice_at = v ? new Date().toISOString() : null;
    grpCacheSave(); renderGrpNotice();
    try { await grpInfo('g:' + gid); } catch (e) {}
    toast(v ? '群公告已更新' : '群公告已删除');
    return null;
  }, '保存');
}
async function noticeHistory(gid) {
  if (!sb) return;
  try {
    const r = await sb.from('group_notices').select('body,author_acc,created_at').eq('group_id', gid).order('created_at', { ascending: false }).limit(20);
    if (r.error) { toast('读取公告历史失败'); return; }
    const rows = r.data || [];
    if (!rows.length) { toast('还没有历史公告'); return; }
    const items = rows.map(function (x) {
      const who = x.author_acc ? peerName(x.author_acc) : '系统';
      return { label: fmtTime(x.created_at) + ' · ' + who + ' · ' + String(x.body || '').replace(/\s+/g, ' ').slice(0, 40), fn: null };
    });
    items.push({ label: '取消', fn: null });
    openActs('公告历史', items);
  } catch (e) { toast('读取失败'); }
}
function grpChatMode() {
  const gp = isGroupKey(S.conv);
  $('btn-voice-call').style.display = '';                    // 群聊里这个按钮就是“群语音”
  $('btn-voice-call').title = gp ? '群语音（最多 4 人）' : '语音通话';
  $('btn-video-call').style.display = gp ? 'none' : '';
  clearInterval(GRP.chatT); GRP.chatT = 0;
  clearInterval(GRP.muteT); GRP.muteT = 0;
  clearInterval(GC.tipT); GC.tipT = 0; gcTipHide();
  if (gp) {
    GRP.chatT = setInterval(function () {
    if (document.hidden || !isGroupKey(S.conv)) return;
    const idle = now() - (S.lastIncAt || 0) > 120000;   // 2 分钟没新消息就降到 9 秒一次
    if (idle && ((GRP.pollSkip = ((GRP.pollSkip || 0) + 1) % 3) !== 0)) return;
    pollConv(S.conv);
  }, 3000);
    refreshMyMuteState(gidOf(S.conv));
    GRP.muteT = setInterval(function () { if (!document.hidden && S.conv && isGroupKey(S.conv)) refreshMyMuteState(gidOf(S.conv)); }, 20000);
    GC.tipT = setInterval(function () { if (!document.hidden && isGroupKey(S.conv)) gcTipPoll(); }, 6000);
    setTimeout(function () { if (isGroupKey(S.conv)) gcTipPoll(); }, 500);
  }
  applyMuteState();
}
/* ---- 群邀请（要对方同意才进群） ---- */
async function grpInvitesLoad(force) {
  if (!sb || !S.me) return;
  if (!force && now() - GRP.invAt < 10000) return;
  const gen = accountGeneration, uid = S.uid;
  GRP.invAt = now();
  try {
    const { data, error } = await sb.rpc('my_group_invites');
    if (gen !== accountGeneration || S.uid !== uid) return;
    if (error) { if (isMissingFn(error)) return; throw error; }
    const arr = Array.isArray(data) ? data : [];
    const prev = new Set((S.gInvites || []).map(function (x) { return String(x.id); }));
    const first = !GRP.invLoaded;
    GRP.invLoaded = true;
    S.gInvites = arr;
    sched('reqs');
    if (!first) arr.forEach(function (x) { if (!prev.has(String(x.id))) noteGroupInvite(x); });
  } catch (e) { logErr('grpInvites', e); }
}
function noteGroupInvite(i) {
  const name = i.name || '群聊', from = i.from_name || i.from_acc || '好友';
  const body = from + ' 邀请你加入「' + name + '」';
  if (document.hidden) { localNote('群邀请', body, 'i:' + i.id, './#inv'); return; }
  showNBar({ key: 'i:' + i.id, acc: i.group_id, title: '群邀请', body, go: function () { goRequests(); } });
}
async function grpInviteAccept(id) {
  if (!id) return;
  const gen = accountGeneration;
  try {
    const { data, error } = await sb.rpc('group_invite_accept', { p_id: id });
    if (gen !== accountGeneration) return;
    if (error) { if (isMissingFn(error)) { logErr('schema', 'missing group-join-approval-v1.sql'); throw new Error('当前服务暂未开通入群审批功能，请联系管理员升级'); } throw error; }
    const r = (data && typeof data === 'object') ? data : { status: 'joined', group_id: data };
    await grpInvitesLoad(true);
    if (gen !== accountGeneration) return;
    if (r.status === 'waiting') { toast('已申请，等群主或管理员同意'); return; }
    const gid = String(r.group_id || '');
    await grpLoad(true);
    if (gen !== accountGeneration) return;
    if (gid) openConv('g:' + gid, 'g:' + gid);
    toast('已加入群聊');
  } catch (e) { if (gen !== accountGeneration) return; logErr('grpAccept', e); toast('加入失败：' + grpErr(e)); }
}
async function grpInviteDecline(id) {
  if (!id) return;
  try {
    const { error } = await sb.rpc('decline_group_invite', { p_id: id });
    if (error) throw error;
    S.gInvites = (S.gInvites || []).filter(function (x) { return String(x.id) !== String(id); });
    sched('reqs'); toast('已拒绝');
  } catch (e) { logErr('grpDecline', e); toast('操作失败：' + grpErr(e)); }
}
let _grpCreating = false;
async function grpCreate(name, members) {
  if (_grpCreating) { toast('正在创建群聊，请稍候…'); return; }
  _grpCreating = true;
  toast('正在创建群聊…');
  const gid = uuid(), me = ME(), gen = accountGeneration;
  try {
    let r = await sb.from('chat_groups').insert({ id: gid, name: String(name).slice(0, 20), owner_acc: me });
    if (r.error) throw r.error;
    r = await sb.from('chat_group_members').insert({ group_id: gid, account_id: me, role: 'owner' });
    if (r.error) { try { await sb.from('chat_groups').delete().eq('id', gid); } catch (x) {} throw r.error; }
    if (gen !== accountGeneration) return;
    GRP.members[gid] = [{ account_id: me, role: 'owner' }];
    GRP.count[gid] = 1;
    let ok = 0, fail = 0;
    const targets = Array.from(new Set((members || []).filter(a => a && a !== me && !isBlocked(a))));
    const invRes = await Promise.allSettled(targets.map(a => sb.rpc('invite_to_group', { p_gid: gid, p_acc: a }).then(rr => ({ a, rr }))));
    if (gen !== accountGeneration) return;
    invRes.forEach(item => {
      if (item.status === 'fulfilled' && item.value && item.value.rr && !item.value.rr.error) {
        ok++; if (item.value.rr.data) firePush('ginv', item.value.a, item.value.rr.data);
      } else {
        fail++; logErr('grpCreate-invite', item.status === 'rejected' ? item.reason : (item.value && item.value.rr && item.value.rr.error));
      }
    });
    toast(ok ? '群已创建，已邀请 ' + ok + ' 人' + (fail ? '（' + fail + ' 人失败）' : '') : (fail ? '群已创建，但 ' + fail + ' 人邀请失败' : '群已创建'));
    await grpLoad(true);
    if (gen !== accountGeneration) return;
    openConv('g:' + gid, 'g:' + gid);
  } catch (e) { logErr('grpCreate', e); toast('建群失败：' + grpErr(e)); }
  finally { _grpCreating = false; }
}
function grpNew() {
  if (!sb || !S.me) return;
  if (!S.friends.length) { toast('先在通讯录加好友，再建群'); return; }
  openForm('新建群聊', [{ ph: '群名称（1-20 字）', max: 20 }], function (v) {
    const name = String((v && v[0]) || '').trim();
    if (!name) return '群名称不能为空';
    setTimeout(function () {
      openPick('选择要邀请的好友（可多选）', S.friends.filter(a => !isBlocked(a)).slice(0, 100).map(function (a) { return { acc: a, name: peerName(a) }; }), function (picked) { grpCreate(name, picked); });
    }, 40);
    return null;
  }, '下一步');
}
async function grpInvite(key) {
  const k = key || S.conv;
  if (!isGroupKey(k)) return;
  const gid = gidOf(k), gen = accountGeneration;
  let ms = [];
  try { ms = await grpMembers(gid, true); } catch (e) { if (gen === accountGeneration) toast('读取群成员失败：' + grpErr(e)); return; }
  if (gen !== accountGeneration) return;
  const has = new Set(ms.map(function (m) { return m.account_id; }));
  const cand = S.friends.filter(function (a) { return !has.has(a); }).slice(0, 100).map(function (a) { return { acc: a, name: peerName(a) }; });
  if (!cand.length) { toast('好友都已经在群里了'); return; }
  openPick('邀请好友进群（可多选）', cand, async function (picked) {
    if (!picked.length || gen !== accountGeneration) return;
    let ok = 0, last = null;
    for (const a of picked) {
      if (gen !== accountGeneration) return;
      const r = await sb.rpc('invite_to_group', { p_gid: gid, p_acc: a });
      if (gen !== accountGeneration) return;
      if (r.error) { last = r.error; logErr('grpInvite', r.error); }
      else { ok++; if (r.data) firePush('ginv', a, r.data); }
    }
    delete GRP.members[gid];
    try { await grpMembers(gid, true); } catch (e) {}
    if (gen !== accountGeneration) return;
    toast(ok ? '已邀请 ' + ok + ' 人，等对方同意' : '邀请失败：' + grpErr(last));
    if (S.conv === k) renderChatTitle();
    sched('list');
  });
}
let giKey = null, giGen = 0;
function closeGrpInfo() { giGen++; $('gi-backdrop').classList.remove('active'); $('gi-sheet').classList.remove('active'); giKey = null; }
/* ---- 群文件 ---- */
const gfSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round((n || 0) / 1024)) + ' KB';
function gfURL(path) { try { return canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl); } catch (e) { return ''; } }
async function loadGroupFiles(gid) {
  const box = $('gi-files'); if (!box || !gid) return;
  const gen = accountGeneration, myGi = giGen;
  box.innerHTML = '<div class="gi-file-empty">读取中…</div>';
  try {
    const r = await sb.from('group_files').select('id,group_id,uploader,name,size,mime,path,created_at').eq('group_id', gid).order('created_at', { ascending: false }).limit(100);
    if (gen !== accountGeneration || myGi !== giGen || giKey !== 'g:' + gid) return;
    if (r.error) { box.innerHTML = '<div class="gi-file-empty">读取失败</div>'; return; }
    renderGroupFiles(gid, r.data || []);
  } catch (e) { if (gen === accountGeneration && myGi === giGen && giKey === 'g:' + gid) box.innerHTML = '<div class="gi-file-empty">读取失败</div>'; }
}
function renderGroupFiles(gid, list) {
  const box = $('gi-files'); if (!box) return;
  if (!list.length) { box.innerHTML = '<div class="gi-file-empty">还没有群文件</div>'; return; }
  const mine = (GRP.members[gid] || []).find(function (m) { return m.account_id === ME(); });
  const g = GRP.list.find(function (x) { return x.id === gid; });
  const canAll = (mine && (mine.role === 'owner' || mine.role === 'admin')) || (g && g.owner_acc === ME());
  box.innerHTML = list.map(function (f) {
    const ext = (String(f.name || '').split('.').pop() || 'FILE').toUpperCase().slice(0, 4);
    const canDel = f.uploader === ME() || canAll;
    return '<div class="gi-file" data-id="' + esc(f.id) + '">' +
      '<div class="gf-ic">' + esc(ext) + '</div>' +
      '<div class="gf-main"><div class="gf-name">' + esc(f.name) + '</div><div class="gf-sub">' + gfSize(f.size) + ' · ' + esc(peerName(f.uploader)) + '</div></div>' +
      '<button class="ie-mini gf-save" type="button">下载</button>' +
      (canDel ? '<button class="gf-del" type="button">删</button>' : '') + '</div>';
  }).join('');
  box.onclick = function (e) {
    const save = e.target.closest('.gf-save');
    if (save) {
      const item = list.find(f => String(f.id) === save.closest('.gi-file').dataset.id);
      if (item) saveToPhone(gfURL(item.path), item.name || '文件');
      return;
    }
    const del = e.target.closest('.gf-del'); if (!del) return;
    e.preventDefault();
    deleteGroupFile(gid, del.closest('.gi-file').dataset.id);
  };
}
async function uploadGroupFile(gid, file) {
  if (!file || !gid) return;
  const gen = accountGeneration, meAcc = ME(); if (!meAcc) return;
  if (file.size > 50 * 1048576) { toast('文件最大 50MB'); return; }
  toast('正在上传 ' + file.name + '…');
  const { contentType: gct, ext } = prepareMediaUpload(file, { fallbackMime: 'application/octet-stream', fallbackExt: 'bin', safeDoc: true });
  const path = meAcc + '/gf_' + now() + '_' + Math.random().toString(36).slice(2, 7) + '.' + ext;
  const up = await storageUploadWithTimeout(path, file, { contentType: gct, cacheControl: '31536000' }, 60000, { isActive: () => gen === accountGeneration });
  if (gen !== accountGeneration) return;
  if (up.error) { logErr('gf-up', up.error); toast('上传失败：' + (up.error.message || '请重试')); return; }
  const r = await sb.from('group_files').insert({ group_id: gid, uploader: meAcc, name: file.name || ('文件.' + ext), size: file.size, mime: file.type || '', path: path });
  if (gen !== accountGeneration) return;
  if (r.error) { sb.storage.from('chat-media').remove([path]).catch(function () {}); logErr('gf-ins', r.error); toast('保存失败：' + (r.error.message || '请重试')); return; }
  toast('已上传到群文件');
  if (giKey === 'g:' + gid) loadGroupFiles(gid);
}
function deleteGroupFile(gid, id) {
  const box = $('gi-files'); const row = box && box.querySelector('.gi-file[data-id="' + id + '"]');
  const nm = row && row.querySelector('.gf-name') ? row.querySelector('.gf-name').textContent : '这个文件';
  openActs('删除“' + nm + '”？\n会从群文件里移除。', [
    { label: '删除', danger: true, fn: async function () {
      try {
        const q = await sb.from('group_files').select('path').eq('id', id).maybeSingle();
        const path = q && q.data && q.data.path;
        const d = await sb.from('group_files').delete().eq('id', id).select('id');
        if (d.error) throw d.error;
        if (!d.data || !d.data.length) { toast('没有权限删除或文件已被移除'); return; }
        if (path) sb.storage.from('chat-media').remove([path]).catch(function () {});
        toast('已删除'); if (giKey === 'g:' + gid) loadGroupFiles(gid);
      } catch (e) { toast('删除失败：' + ((e && e.message) || '请重试')); }
    } },
    { label: '取消', fn: null }
  ]);
}
async function grpInfo(key) {
  const k = key || S.conv;
  if (!isGroupKey(k)) return;
  const gid = gidOf(k), gen = accountGeneration, myGi = ++giGen;
  const cached = GRP.members[gid] || [];
  openGrpInfo(k, cached, [], !cached.length);   // 先用缓存/占位打开，网络回来再补，不要等
  let ms = [];
  try { ms = await grpMembers(gid, true); } catch (e) { if (gen === accountGeneration && myGi === giGen && giKey === k) { $('gi-sub').textContent = '读取成员失败，点群名重试'; toast('读取群成员失败：' + grpErr(e)); } return; }
  if (gen !== accountGeneration || myGi !== giGen || giKey !== k) return;
  let pend = [];
  try {
    const p = await sb.from('group_invites').select('to_acc').eq('group_id', gid).eq('status', 'pending');
    if (gen !== accountGeneration || myGi !== giGen || giKey !== k) return;
    pend = (p && p.data ? p.data : []).map(function (x) { return peerName(x.to_acc); });
  } catch (e) {}
  let reqs = [];
  try {
    const r = await sb.rpc('group_join_requests', { p_gid: gid });
    if (gen !== accountGeneration || myGi !== giGen || giKey !== k) return;
    if (!r.error) reqs = Array.isArray(r.data) ? r.data : [];
  } catch (e) {}
  let ja = null;
  try {
    const r = await sb.from('chat_groups').select('join_approval').eq('id', gid).maybeSingle();
    if (gen !== accountGeneration || myGi !== giGen || giKey !== k) return;
    if (r && !r.error && r.data) ja = !!r.data.join_approval;
    const g = grpOf(k); if (g && ja != null) g.join_approval = ja;
  } catch (e) {}
  if (gen !== accountGeneration || myGi !== giGen || giKey !== k) return;
  if (reqs.length) {
    GRP.reqSeen = GRP.reqSeen || {};
    if (reqs.length > (GRP.reqSeen[gid] || 0)) SFX.notify();
    GRP.reqSeen[gid] = reqs.length;
  }
  openGrpInfo(k, ms, pend, false, reqs, ja);
}
function openGrpInfo(k, ms, pend, loading, reqs, joinApproval) {
  raiseSheet('gi-sheet', 'gi-backdrop');
  giKey = k;
  const gid = gidOf(k), g = grpOf(k) || {}, owner = g.owner_acc === ME(), name = grpName(k);
  const mine = (ms || []).find(function (m) { return m.account_id === ME(); });
  const myRole = mine ? mine.role : (owner ? 'owner' : 'member');
  const canManage = owner || myRole === 'admin';
  $('gi-av').innerHTML = avatarHTML(name, g.avatar_url || '', false, k);
  $('gi-name').textContent = name;
  const bits = [(ms.length || 0) + ' 人'];
  if (g.mute_all) bits.push('全员禁言');
  if (owner) bits.push('我是群主'); else if (myRole === 'admin') bits.push('我是管理员');
  $('gi-sub').textContent = loading ? '正在读取成员…' : bits.join(' · ');
  const rank = m => m.role === 'owner' ? 0 : m.role === 'admin' ? 1 : 2;
  const list = (ms || []).slice().sort(function (a, b) {
    const d = rank(a) - rank(b); if (d) return d;
    return String(peerName(a.account_id)).localeCompare(String(peerName(b.account_id)), 'zh');
  });
  giMembers = list;
  const gs = $('gi-search'); if (gs) gs.value = '';
  renderGiMembers('');
  $('gi-pending').textContent = pend.length ? '邀请中：' + pend.slice(0, 30).join('、') + (pend.length > 30 ? ' 等 ' + pend.length + ' 人' : '') : '';
  $('gi-leave').textContent = owner ? '解散群聊' : '退出群聊';
  $('gi-approve-row').style.display = canManage ? '' : 'none';
  $('gi-approve-toggle').classList.toggle('on', joinApproval == null ? !!g.join_approval : !!joinApproval);
  const nt = (g.notice || '').trim();
  $('gi-notice').innerHTML = '<div class="gi-note-t"><span>群公告</span>' + (nt ? '<button type="button" id="gi-note-hist">历史</button>' : '') + (canManage ? '<button type="button" id="gi-note-edit">' + (nt ? '修改' : '发布') + '</button>' : '') + '</div>' +
    '<div class="gi-note-x"' + (nt ? '' : ' style="color:var(--muted)"') + '>' + (nt ? esc(nt) : '还没有群公告') + '</div>';
  const rq = canManage ? (reqs || []) : [];
  $('gi-requests').innerHTML = rq.length ? '<div class="section-title">待审批（' + rq.length + '）</div>' + rq.map(function (r) {
    return '<div class="gi-req" data-id="' + esc(r.id) + '">' + avatarHTML(r.name || r.acc, '', false, r.acc) +
      '<div class="gi-rn">' + esc(r.name || r.acc) + '</div>' +
      '<button class="btn-ok" type="button" data-ok="1">同意</button><button class="btn-danger" type="button" data-no="1">拒绝</button></div>';
  }).join('') : '';
  $('gi-settings').style.display = '';
  $('gi-backdrop').classList.add('active'); $('gi-sheet').classList.add('active');
  try { loadGroupFiles(gid); } catch (e) {}
}
let giMembers = [];
function showSelfCard(gid) {
  const items = [
    { label: '昵称：' + nickOf(ME()), fn: null },
    { label: '账号：@' + ME(), fn: null }
  ];
  if (S.me && S.me.signature) items.push({ label: '签名：' + S.me.signature, fn: null });
  if (gid) {
    const m = (GRP.members && GRP.members[gid] || []).find(function (x) { return x.account_id === ME(); });
    const role = m ? (m.role === 'owner' ? '群主' : m.role === 'admin' ? '管理员' : '成员') : '成员';
    const t = (m && m.title && m.title_on) ? m.title : '';
    items.push({ label: '本群身份：' + role + (t ? ' · ' + t : ''), fn: null });
  }
  items.push({ label: '修改昵称', fn: function () { setTimeout(editNick, 30); } });
  items.push({ label: '修改个性签名', fn: function () { setTimeout(editSign, 30); } });
  items.push({ label: '关闭', fn: null });
  openActs('我的资料', items);
}
function giMemberHTML(m) {
  const acc = m.account_id, isMe = acc === ME();
  const role = m.role === 'owner' ? '群主' : m.role === 'admin' ? '管理员' : '';
  const badge = isMe ? (role ? role + ' · 我' : '我') : role;
  const title = (m.title && m.title_on) ? '<div class="gi-title">' + esc(m.title) + '</div>' : '';
  const muted = (m.muted_until && Date.parse(m.muted_until) > now()) ? '<div class="gi-muted">禁言中</div>' : '';
  return '<div class="gi-m" data-acc="' + esc(acc) + '" title="@' + esc(acc) + '">' + avatarHTML(nickOf(acc), avatarOf(acc), false, acc) +
    '<div class="gi-mn">' + esc(peerName(acc)) + '</div>' + title + muted +
    (badge ? '<div class="gi-owner">' + badge + '</div>' : '') + '</div>';
}
function renderGiMembers(q) {
  const el = $('gi-members'); if (!el) return;
  const s = String(q || '').trim().toLowerCase();
  const list = !s ? giMembers : giMembers.filter(function (m) {
    return String(peerName(m.account_id)).toLowerCase().indexOf(s) >= 0 || String(m.account_id).toLowerCase().indexOf(s) >= 0;
  });
  el.innerHTML = list.length ? list.map(giMemberHTML).join('') : '<div class="gi-empty">没有匹配的成员</div>';
}
async function grpKick(gid, acc) {
  const gen = accountGeneration;
  try {
    const { data: krr, error } = await sb.rpc('kick_member_v2', { p_gid: gid, p_acc: acc });
    if (gen !== accountGeneration) return;
      if (!error && krr && krr !== 'ok') { toast(krr === 'denied' ? '没有权限踢人' : krr === 'self' ? '不能踢自己' : '操作失败'); return; }
    if (error) throw error;
    delete GRP.members[gid];
    try { await grpMembers(gid, true); } catch (e) {}
    if (gen !== accountGeneration) return;
    grpLoad(true);
    if (S.conv === 'g:' + gid) renderChatTitle();
    sched('list'); sched('contacts');
    if (giKey === 'g:' + gid) await grpInfo('g:' + gid);
    if (gen === accountGeneration) toast('已移出群聊');
  } catch (e) { if (gen !== accountGeneration) return; logErr('grpKick', e); toast('移出失败：' + grpErr(e)); }
}
function confirmGrpKick(gid, acc) {
  openActs('把“' + peerName(acc) + '”移出群聊？\n移出后对方要重新被邀请才能进来。', [
    { label: '移出群聊', danger: true, fn: function () { grpKick(gid, acc); } },
    { label: '取消', fn: null }
  ]);
}
function confirmGrpLeave(key) {
  const k = key || S.conv;
  if (!isGroupKey(k)) return;
  const owner = (grpOf(k) || {}).owner_acc === ME();
  openActs((owner ? '解散群聊？' : '退出群聊？') + '\n' +
    (owner ? '群里的消息、成员和会话都会被删除，不能恢复。' : '退出后不再接收这个群的消息，要重新被邀请才能进来。'), [
    { label: owner ? '解散群聊' : '退出群聊', danger: true, fn: function () { grpLeave(k); } },
    { label: '取消', fn: null }
  ]);
}
function groupMemberOf(gid, acc) {
  return (GRP.members[gid] || []).find(function (m) { return m.account_id === acc; }) || null;
}
function grpRoleOf(gid, acc) {
  const mine = groupMemberOf(gid, acc);
  return mine ? mine.role : '';
}
function grpCanManage(gid) { return (grpOf('g:' + gid) || {}).owner_acc === ME() || grpRoleOf(gid, ME()) === 'admin'; }
async function afterGroupChange(gid, msg) {
  const gen = accountGeneration;
  delete GRP.members[gid];
  try { await grpMembers(gid, true); } catch (e) {}
  if (gen !== accountGeneration) return;
  try { await grpLoad(true); } catch (e) {}
  if (gen !== accountGeneration) return;
  if (S.conv === 'g:' + gid) { renderChatTitle(); applyMuteState(); }
  sched('list'); sched('contacts');
  if (giKey === 'g:' + gid) { try { await grpInfo('g:' + gid); } catch (e) {} }
  if (gen === accountGeneration && msg) toast(msg);
}
async function setGroupAdmin(gid, acc, on) {
  try { const { error } = await sb.rpc('set_group_admin', { p_gid: gid, p_acc: acc, p_on: !!on }); if (error) throw error; await afterGroupChange(gid, on ? '已设为管理员' : '已取消管理员'); }
  catch (e) { logErr('setGroupAdmin', e); toast('操作失败：' + grpErr(e)); }
}
function editGroupName(gid) {
  const g = grpOf('g:' + gid) || {};
  openForm('修改群名称', [{ ph: '群名称（1-20 字）', val: g.name || '', max: 20 }], async ([v]) => {
    v = String(v || '').trim(); if (!v) return '群名称不能为空'; if (v.length > 20) return '最多 20 个字';
    const { error } = await sb.rpc('set_group_name', { p_gid: gid, p_name: v });
    if (error) return '保存失败：' + grpErr(error);
    await afterGroupChange(gid, '群名称已修改'); return null;
  }, '保存');
}
async function toggleGroupMuteAll(gid) {
  const g = grpOf('g:' + gid) || {};
  try { const { error } = await sb.rpc('set_group_mute_all', { p_gid: gid, p_on: !g.mute_all }); if (error) throw error; await afterGroupChange(gid, g.mute_all ? '已关闭全员禁言' : '已开启全员禁言'); }
  catch (e) { logErr('muteAll', e); toast('操作失败：' + grpErr(e)); }
}
function editMemberTitle(gid, acc) {
  const m = (GRP.members[gid] || []).find(function (x) { return x.account_id === acc; });
  openForm('设置头衔（对方可选择不戴）', [{ ph: '例如：摸鱼王', hint: '最多 12 个字；留空就是删除', val: (m && m.title) || '', max: 12 }], async ([v]) => {
    v = String(v || '').trim(); if (v.length > 12) return '最多 12 个字';
    const { error } = await sb.rpc('set_member_title', { p_gid: gid, p_acc: acc, p_title: v });
    if (error) return '保存失败：' + grpErr(error);
    await afterGroupChange(gid, v ? '头衔已设置' : '头衔已删除'); return null;
  }, '保存');
}
function muteMember(gid, acc) {
  const m = (GRP.members[gid] || []).find(function (x) { return x.account_id === acc; });
  const until = m && m.muted_until ? Date.parse(m.muted_until) : 0;
  const items = [
    { label: '禁言 10 分钟', fn: () => doMute(gid, acc, 10) },
    { label: '禁言 1 小时', fn: () => doMute(gid, acc, 60) },
    { label: '禁言 1 天', fn: () => doMute(gid, acc, 1440) }
  ];
  if (until > now()) items.push({ label: '解除禁言', fn: () => doMute(gid, acc, 0) });
  items.push({ label: '取消', fn: null });
  openActs('禁言“' + peerName(acc) + '”', items);
}
async function doMute(gid, acc, mins) {
  try { const { error } = await sb.rpc('set_group_member_mute', { p_gid: gid, p_acc: acc, p_minutes: mins }); if (error) throw error; await afterGroupChange(gid, mins ? '已禁言 ' + (mins >= 1440 ? '1 天' : mins + ' 分钟') : '已解除禁言'); }
  catch (e) { logErr('muteMember', e); toast('操作失败：' + grpErr(e)); }
}
async function setMyTitleVisible(gid, on) {
  try { const { error } = await sb.rpc('set_title_visible', { p_gid: gid, p_visible: !!on }); if (error) throw error; await afterGroupChange(gid, on ? '已戴上头衔' : '已收起头衔'); }
  catch (e) { logErr('titleVisible', e); toast('操作失败：' + grpErr(e)); }
}
function transferOwner(gid) {
  const ms = (GRP.members[gid] || []).filter(function (m) { return m.account_id !== ME(); });
  if (!ms.length) { toast('群里还没有别的成员'); return; }
  const items = ms.map(function (m) {
    return { label: peerName(m.account_id), fn: function () { confirmTransfer(gid, m.account_id); } };
  });
  items.push({ label: '取消', fn: null });
  openActs('转让群主给谁？', items);
}
function confirmTransfer(gid, acc) {
  openActs('把群主转让给“' + peerName(acc) + '”？\n转让后你会变成管理员，不能再收回；确认要转让吗？', [
    { label: '确认转让', danger: true, fn: async function () {
      try { const { error } = await sb.rpc('transfer_group_owner', { p_gid: gid, p_acc: acc }); if (error) throw error; await afterGroupChange(gid, '群主已转让'); }
      catch (e) { logErr('transfer', e); toast('转让失败：' + grpErr(e)); }
    } },
    { label: '取消', fn: null }
  ]);
}
let groupIconGid = null;
function openGroupSettings(gid) {
  const g = grpOf('g:' + gid) || {}, owner = g.owner_acc === ME(), can = grpCanManage(gid);
  const mine = (GRP.members[gid] || []).find(function (m) { return m.account_id === ME(); });
  const items = [];
  if (can) {
    items.push({ label: '更换群图标', fn: function () { groupIconGid = gid; $('group-icon-input').click(); } });
    items.push({ label: '修改群名称', fn: function () { editGroupName(gid); } });
    items.push({ label: g.mute_all ? '关闭全员禁言' : '开启全员禁言', fn: function () { toggleGroupMuteAll(gid); } });
  }
  if (mine && mine.title) items.push({ label: mine.title_on ? '我的头衔：戴上（点一下收起）' : '我的头衔：已收起（点一下戴上）', fn: function () { setMyTitleVisible(gid, !mine.title_on); } });
  if (owner) items.push({ label: '转让群主', fn: function () { transferOwner(gid); } });
  if (!GL.link[gid]) { try { sb.rpc('ensure_group_link', { p_gid: gid }).then(function (r) { GL.link[gid] = r && r.data; }, function () {}); } catch (e) {} }
  items.unshift({ label: '复制邀请链接（发给好友）', fn: function () { copyGroupInviteLink(gid); } });
  if (!items.length) { toast('这里还没有可设置的'); return; }
  items.push({ label: '取消', fn: null });
  openActs('群设置', items);
}
function copyGroupInviteLink(gid) {
  if (!gid) return;
  const t = GL.link[gid];
  if (t) { copyText(location.origin + location.pathname + '#g=' + gid + '&k=' + t); return; }   // 有缓存就同步复制：Safari 要求点击当下就写剪贴板
  sb.rpc('ensure_group_link', { p_gid: gid }).then(function (r) {
    const tt = r && r.data; GL.link[gid] = tt;
    const lk = location.origin + location.pathname + '#g=' + gid + (tt ? ('&k=' + tt) : '');
    copyText(lk);
    openForm('邀请链接', [{ ph: '邀请链接', val: lk, max: 400, hint: '如果提示复制失败，长按上面的链接手动复制' }], function () { return ''; }, '关闭');
  }, function () { toast('生成链接失败，检查网络'); });
}
async function uploadGroupIcon(gid, file) {
  if (!isImageFile(file)) { toast('请选择图片'); return; }
  const gen = accountGeneration, meAcc = ME(); if (!meAcc) return;
  toast('正在上传群图标…');
  const old = (grpOf('g:' + gid) || {}).avatar_url || '';
  let blob = null;
  try { blob = await squareJpeg(file, 400); } catch (e) { logErr('groupIcon', e); }
  if (gen !== accountGeneration) return;
  if (!blob) blob = file;
  const { contentType: gict, ext: giext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
  const path = meAcc + '/g_' + gid + '_' + now() + '.' + giext;
  const up = await storageUploadWithTimeout(path, blob, { contentType: gict, cacheControl: '31536000' }, 45000, { isActive: () => gen === accountGeneration });
  if (gen !== accountGeneration) return;
  if (up.error) throw up.error;
  const url = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
  const { error } = await sb.rpc('set_group_avatar', { p_gid: gid, p_url: url });
  if (gen !== accountGeneration) return;
  if (error) throw error;
  if (old) {
    const m = /\/chat-media\/([^?]+)/.exec(old);
    const key = m ? decodeURIComponent(m[1]) : '';
    if (key && key.indexOf(meAcc + '/g_') === 0) sb.storage.from('chat-media').remove([key]).catch(function () {});
  }
  await afterGroupChange(gid, '群图标已更新');
}
function groupMuteState(gid) {
  const g = grpOf('g:' + gid) || {}, mine = (GRP.members[gid] || []).find(function (m) { return m.account_id === ME(); });
  const until = mine && mine.muted_until ? Date.parse(mine.muted_until) : 0;
  const role = mine ? mine.role : '';
  const muted = mine ? (until > now() || (!!g.mute_all && role !== 'owner' && role !== 'admin')) : (!!g.mute_all && g.owner_acc !== ME());
  return { muted: muted, all: !!g.mute_all, until: until, role: role };
}
async function refreshMyMuteState(gid) {
  if (!sb || !S.me || !gid) return;
  const gen = accountGeneration, acc = ME();
  try {
    const [m, g] = await Promise.all([
      sb.from('chat_group_members').select('role,title,title_on,muted_until').eq('group_id', gid).eq('account_id', acc).maybeSingle(),
      sb.from('chat_groups').select('mute_all').eq('id', gid).maybeSingle()
    ]);
    if (gen !== accountGeneration || ME() !== acc) return;
    if (m.data) {
      const arr = GRP.members[gid] || [];
      const i = arr.findIndex(function (x) { return x.account_id === acc; });
      const row = Object.assign({ account_id: acc }, arr[i] || {}, m.data);
      if (i >= 0) arr[i] = row; else arr.push(row);
      GRP.members[gid] = arr;
    }
    if (g.data) { const gr = grpOf('g:' + gid); if (gr) gr.mute_all = !!g.data.mute_all; }
    if (S.conv === 'g:' + gid) applyMuteState();
  } catch (e) { logErr('muteState', e); }
}
function applyMuteState() {
  const tip = $('chat-mute-tip'), bar = $('chat-input-bar'), inp = $('chat-input'), send = $('btn-send');
  if (!S.conv || !isGroupKey(S.conv)) {
    if (tip) tip.classList.remove('show');
    if (bar) bar.classList.remove('muted');
    if (inp) { inp.disabled = false; inp.placeholder = '说点什么…'; }
    if (send) send.disabled = false;
    return;
  }
  const st = groupMuteState(gidOf(S.conv));
  if (!st.muted) {
    if (bar) bar.classList.remove('muted');
    if (inp) { inp.disabled = false; inp.placeholder = '说点什么…'; }
    if (send) send.disabled = false;
    if (tip) {
      if (st.all) { tip.textContent = '全员禁言中（群主/管理员仍可发言）'; tip.classList.add('show'); }
      else tip.classList.remove('show');
    }
    return;
  }
  const d = new Date(st.until || now());
  const when = (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (tip) { tip.textContent = st.all ? '全员禁言中，只有群主和管理员可以发言' : '你被禁言到 ' + when + '，暂时不能发言'; tip.classList.add('show'); }
  if (bar) bar.classList.add('muted');
  try { $('emoji-panel')?.classList.remove('active'); hideSuggest(); } catch (e) {}
  if (inp) { inp.disabled = true; inp.placeholder = '你已被禁言'; }
  if (send) send.disabled = true;
}
function canSendHere() {
  if (!S.conv) return true;
  if (!isGroupKey(S.conv)) { if (isBlocked(S.peer)) { toast('你已拉黑对方，请先解除拉黑'); return false; } return true; }
  const st = groupMuteState(gidOf(S.conv));
  if (!st.muted) return true;
  toast(st.all ? '全员禁言中，只有群主/管理员可以发言' : '你已被禁言，暂时不能发言');
  return false;
}
async function grpLeave(key) {
  const k = key || S.conv;
  if (!isGroupKey(k)) return;
  const gid = gidOf(k), me = ME(), gen = accountGeneration;
  const g = grpOf(k) || {};
  const owner = g.owner_acc === me;
  try {
    if (owner) {
      const r2 = await sb.from('chat_groups').delete().eq('id', gid);
      if (r2.error) {
        const r1 = await sb.from('chat_group_members').delete().eq('group_id', gid);
        if (r1.error) throw r1.error;
        const r2b = await sb.from('chat_groups').delete().eq('id', gid);
        if (r2b.error) throw r2b.error;
      }
    } else {
      const r = await sb.from('chat_group_members').delete().eq('group_id', gid).eq('account_id', me);
      if (r.error) throw r.error;
    }
    try { await sb.from('conversations').delete().eq('owner_acc', me).eq('conv_key', k); } catch (e) {}
    if (gen !== accountGeneration) return;
    S.convs = S.convs.filter(function (c) { return c.convKey !== k; });
    GRP.list = GRP.list.filter(function (x) { return x.id !== gid; }); grpCacheSave();
    delete GRP.members[gid]; delete GRP.count[gid]; delete GRP.cursor[k]; if (GRP.bootTs) delete GRP.bootTs[k]; NSTATE.clearGrpCursor(k);
    if (GC.on && GC.gid === gid) gcEnd(owner ? '群聊已解散' : '已退出群聊');
    if (S.conv === k) closeChat();
    sched('list'); sched('contacts'); updateTitle();
    toast(owner ? '群聊已解散' : '已退出群聊');
  } catch (e) { logErr('grpLeave', e); toast('操作失败：' + grpErr(e)); }
}
let grpPollBusy = false;
const GRP_OVERLAP_MS = 10000;      // 统一数据库查询与本地校验的重叠窗口（10 秒），避免乱序消息漏拉
const GRP_PAGE_LIMIT = 200;        // 单页固定 200 条，依靠真实分页补拉而非调大 limit 掩盖问题
const GRP_MAX_BACKFILL_PAGES = 5;  // 单轮轮询总请求预算 5 页（1000 条），超出部分从连续扫描水位在下一轮继续
const GRP_ALERT_BURST_CAP = 3;     // 单群单轮补拉超过 3 条未提醒消息时仅提醒最新一条，防止历史通知刷屏
const GRP_LAG_SPLIT_MS = 300000;   // 群间扫描水位相差超过 5 分钟时拆分活跃/落后分桶，防止积压群饿死活跃群
async function grpPoll() {
  const generation = accountGeneration;
  if (!sb || !S.me || document.hidden || grpPollBusy) return;
  const keys = S.convs.filter(function (c) { return isGroupKey(c.convKey); }).map(function (c) { return c.convKey; }).slice(0, 50);
  if (!keys.length) return;
  if (!GRP.bootTs) GRP.bootTs = {};
  if (!GRP.scanTs) GRP.scanTs = {};
  const queryCursor = {};
  const effStart = {};
  keys.forEach(function (k) {
    const persisted = NSTATE.getGrpCursor(k);
    const persistedScan = typeof NSTATE.getGrpScan === 'function' ? NSTATE.getGrpScan(k) : 0;
    const c = convOf(k), convTs = Date.parse(c && c.last_ts || 0) || 0;
    if (GRP.cursor[k]) {
      queryCursor[k] = GRP.cursor[k];
    } else if (persisted && persisted.ts > 0) {
      queryCursor[k] = persisted.ts;
    } else {
      // 首次无账本冷启动：只记录待静默初始化水位，不提前写死 GRP.cursor，确保首次请求失败后重试仍保持静默初始化
      queryCursor[k] = convTs || (now() - 60000);
      if (convTs > 0 && !GRP.bootTs[k]) GRP.bootTs[k] = convTs;
    }
    // 区分“最后收到消息时间”与“已连续扫描水位”：扫描水位仅用于调度查询起点，不改写消息游标也不误吞乱序消息
    effStart[k] = Math.max(queryCursor[k] || 0, GRP.scanTs[k] || 0, persistedScan || 0);
  });

  // 按扫描水位差值判断是否需要分桶调度（总页数预算仍严格 <= GRP_MAX_BACKFILL_PAGES）
  let minStart = Infinity, maxStart = 0;
  keys.forEach(function (k) {
    const v = effStart[k];
    if (v > 0 && v < minStart) minStart = v;
    if (v > maxStart) maxStart = v;
  });
  const buckets = [];
  if (Number.isFinite(minStart) && maxStart - minStart > GRP_LAG_SPLIT_MS && keys.length > 1) {
    const liveKeys = keys.filter(function (k) { return maxStart - effStart[k] <= GRP_LAG_SPLIT_MS; });
    const lagKeys = keys.filter(function (k) { return maxStart - effStart[k] > GRP_LAG_SPLIT_MS; });
    if (liveKeys.length && lagKeys.length) {
      buckets.push({ keys: liveKeys, budget: 1 });
      buckets.push({ keys: lagKeys, budget: Math.max(1, GRP_MAX_BACKFILL_PAGES - 1) });
    } else {
      buckets.push({ keys: keys, budget: GRP_MAX_BACKFILL_PAGES });
    }
  } else {
    buckets.push({ keys: keys, budget: GRP_MAX_BACKFILL_PAGES });
  }

  grpPollBusy = true;
  try {
    let fresh = 0;
    const seenInPoll = new Set();
    const alertedByConv = {};

    for (let bi = 0; bi < buckets.length; bi++) {
      if (generation !== accountGeneration) return;
      const bKeys = buckets[bi].keys;
      const budget = buckets[bi].budget;
      let since = Infinity;
      bKeys.forEach(function (k) { const v = effStart[k]; if (v && v < since) since = v; });
      if (!Number.isFinite(since)) since = now() - 60000;

      let page = 0;
      let pageAfterIso = new Date(since - GRP_OVERLAP_MS).toISOString();
      let pageInclusive = false;
      let pageKeyset = null;
      let finishedBucket = false;

      while (page < budget) {
        if (generation !== accountGeneration) return;
        let q = sb.from('messages').select('*').in('conv_key', bKeys);
        if (pageKeyset && typeof q.or === 'function') {
          q = q.or('created_at.gt.' + pageKeyset.iso + ',and(created_at.eq.' + pageKeyset.iso + ',id.gt.' + pageKeyset.id + ')');
        } else if (pageInclusive && typeof q.gte === 'function') {
          q = q.gte('created_at', pageAfterIso);
        } else {
          q = q.gt('created_at', pageAfterIso);
        }
        q = q.order('created_at', { ascending: true });
        if (typeof q.order === 'function') q = q.order('id', { ascending: true });
        const { data, error } = await q.limit(GRP_PAGE_LIMIT);
        if (error) throw error;
        if (generation !== accountGeneration) return;

        const rawRows = Array.isArray(data) ? data : [];
        const fullPage = rawRows.length >= GRP_PAGE_LIMIT;
        const sortedRows = rawRows.slice().sort(function (a, b) {
          const ta = Date.parse(a && a.created_at || 0) || 0, tb = Date.parse(b && b.created_at || 0) || 0;
          if (ta !== tb) return ta - tb;
          return String(a && a.id || '').localeCompare(String(b && b.id || ''));
        });
        const newRows = [];
        sortedRows.forEach(function (r) {
          if (!r || !r.id || seenInPoll.has(r.id)) return;
          seenInPoll.add(r.id);
          newRows.push(r);
        });

        const pendingByConv = {};
        const lastPendingId = {};
        newRows.forEach(function (r) {
          const k = r.conv_key || r.conv;
          if (!k || r.from_acc === ME()) return;
          if (GRP.done.has(r.id) || NSTATE.hasSeenId(r.id)) return;
          const t = Date.parse(r.created_at) || 0;
          const bt = GRP.bootTs[k] || 0;
          if (bt > 0 && t && t <= bt) return;
          pendingByConv[k] = (pendingByConv[k] || 0) + 1;
          lastPendingId[k] = r.id;
        });

        newRows.forEach(function (r) {
          const k = r && (r.conv_key || r.conv);
          const bt = k ? (GRP.bootTs[k] || 0) : 0;
          const alreadyAlerted = k ? (alertedByConv[k] || 0) : 0;
          const burstInPage = k ? ((pendingByConv[k] || 0) > GRP_ALERT_BURST_CAP || (fullPage && (pendingByConv[k] || 0) > 1)) : false;
          const suppressAlert = !!(k && (alreadyAlerted >= GRP_ALERT_BURST_CAP || (burstInPage && r.id !== lastPendingId[k])));
          const isFresh = grpRow(r, {
            fromPoll: true,
            holdCursor: true,
            isBootstrap: bt > 0,
            bootstrapTs: bt,
            silentBurst: suppressAlert
          });
          if (isFresh) {
            fresh++;
            if (!suppressAlert && k) alertedByConv[k] = alreadyAlerted + 1;
          }
        });

        // 1. 仅对本页实际有消息到达的群推进“最后收到消息游标”
        const pageMax = {};
        let pageEndTs = 0;
        sortedRows.forEach(function (r) {
          const k = r && (r.conv_key || r.conv), t = Date.parse(r && r.created_at || 0) || 0;
          if (!k || !t) return;
          if (t > pageEndTs) pageEndTs = t;
          const prev = pageMax[k];
          if (!prev || t > prev.ts) pageMax[k] = { ts: t, ids: r.id ? [r.id] : [] };
          else if (t === prev.ts && r.id && !prev.ids.includes(r.id)) prev.ids.push(r.id);
        });
        Object.keys(pageMax).forEach(function (k) {
          const pm = pageMax[k];
          if (!GRP.cursor[k] || pm.ts > GRP.cursor[k]) GRP.cursor[k] = pm.ts;
          pm.ids.forEach(function (id) { NSTATE.advanceGrpCursor(k, pm.ts, id); });
          if (!pm.ids.length) NSTATE.advanceGrpCursor(k, pm.ts, '');
        });
        // 2. 对本桶所有参与本次升序查询的群（含无新消息的不活跃群）统一推进“已连续扫描水位”至 pageEndTs
        if (pageEndTs > 0) {
          bKeys.forEach(function (k) {
            if (!GRP.scanTs[k] || pageEndTs > GRP.scanTs[k]) GRP.scanTs[k] = pageEndTs;
            if (typeof NSTATE.advanceGrpScan === 'function') NSTATE.advanceGrpScan(k, pageEndTs);
          });
        }

        if (!fullPage) {
          finishedBucket = true;
          break;
        }
        if (!newRows.length) break;

        page++;
        if (page >= budget) break;

        const firstRow = sortedRows[0], lastRow = sortedRows[sortedRows.length - 1];
        if (!lastRow || !lastRow.created_at) break;
        if (firstRow && firstRow.created_at === lastRow.created_at) {
          pageKeyset = { iso: lastRow.created_at, id: String(lastRow.id || '') };
          pageInclusive = false;
          pageAfterIso = lastRow.created_at;
        } else {
          pageKeyset = null;
          pageInclusive = true;
          pageAfterIso = lastRow.created_at;
        }
      }

      if (finishedBucket && generation === accountGeneration) {
        bKeys.forEach(function (k) {
          const bt = GRP.bootTs[k] || 0;
          if (!GRP.cursor[k]) GRP.cursor[k] = queryCursor[k];
          if (bt > 0) {
            NSTATE.advanceGrpCursor(k, Math.max(GRP.cursor[k] || 0, bt), '');
            delete GRP.bootTs[k];
          }
        });
      }
    }
    if (fresh) resyncSoon();
  } catch (e) { logErr('grpPoll', e); }
  finally { if (generation === accountGeneration) grpPollBusy = false; }
}
function grpRow(r, opts) {   // 一条群消息：轮询查到的、实时通道推来的都走这里（内存 GRP.done + 持久化 NSTATE 双层去重）；返回 true = 是别人发的新消息
  const m = confirmedMessage(r), t = Date.parse(m.created_at) || 0;
  if (m.type === 'recalled') { onDbMsg(r, 'upd'); return false; }
  if (GRP.done.has(m.id)) return false;
  GRP.done.add(m.id); if (GRP.done.size > 1600) GRP.done = new Set(Array.from(GRP.done).slice(-800));
  const persisted = NSTATE.getGrpCursor(m.conv);
  const curTs = Math.max(GRP.cursor[m.conv] || 0, (persisted && persisted.ts) || 0);
  // 1. 已经持久化处理过的消息 ID 绝不重复提醒
  if (NSTATE.hasSeenId(m.id) || (persisted && t && t === persisted.ts && persisted.ids.includes(m.id))) return false;
  // 2. 严格早于重叠安全窗口（curTs - GRP_OVERLAP_MS）的历史消息直接忽略；窗口内未见过 ID 的乱序消息放行
  if (t && curTs > 0 && t < curTs - GRP_OVERLAP_MS) return false;
  // 3. 推进高水位游标：轮询分页补拉期间由 grpPoll 统一提交连续水位；Realtime 并发到达或在离线缺口(>10s)/静默初始化期间不越过未拉取区间
  const holdCursor = !!(opts && opts.holdCursor);
  const fromPoll = !!(opts && opts.fromPoll);
  const hasPendingBoot = !!(GRP.bootTs && GRP.bootTs[m.conv] > 0);
  const rtWouldSkipGap = !fromPoll && (grpPollBusy || hasPendingBoot || (curTs > 0 && t > curTs + GRP_OVERLAP_MS));
  if (!holdCursor && !rtWouldSkipGap && t >= curTs) {
    if (t > curTs) GRP.cursor[m.conv] = t;
    NSTATE.advanceGrpCursor(m.conv, t, m.id);
  }
  if (m.from_acc === ME()) {
    NSTATE.markSeenId(m.id);
    if (S.conv === m.conv && !S.msgs.some(function (x) { return x.id === m.id; })) upsertMsg(m);
    return false;
  }
  if (S.conv === m.conv && S.msgs.some(function (x) { return x.id === m.id; })) {
    NSTATE.markSeenId(m.id);
    return false;
  }
  const activeBootTs = (opts && opts.bootstrapTs) || (GRP.bootTs && GRP.bootTs[m.conv]) || 0;
  const silentBoot = !!(activeBootTs > 0 && t && t <= activeBootTs);
  const silentBurst = !!(opts && opts.silentBurst);
  onIncoming(m, true, (silentBoot || silentBurst) ? { silent: true } : null);   // 未读数交给数据库的会话行，避免重复 +1
  return !silentBoot;
}
let grpRtN = 0;
function startGrpRealtime() {   // 订阅“我所在的群”的新消息；连不上也没关系，轮询照样兜底
  if (!sb || !S.me) return;
  const keys = (GRP.list || []).map(function (g) { return 'g:' + g.id; }).filter(function (k) { return /^g:[0-9a-f-]{36}$/i.test(k); }).sort().slice(0, 100);
  const sig = keys.join(',');
  if (S.chGrp && S.chGrpSig === sig) return;
  if (S.chGrp) { try { sb.removeChannel(S.chGrp); } catch (e) {} S.chGrp = null; }
  S.chGrpSig = sig; S.rt.grp = false;
  if (!keys.length) return;
  const gen = S.rtGen, filt = 'conv_key=in.(' + keys.join(',') + ')';
  S.chGrp = sb.channel('grp-' + ME() + '-' + (++grpRtN))
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: filt }, function (p) { try { if (gen === S.rtGen) grpRow(p.new); } catch (e) { logErr('grp-ins', e); } })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages', filter: filt }, function (p) {
      try { if (gen === S.rtGen && p.new) onDbMsg(p.new, 'upd'); } catch (e) { logErr('grp-upd', e); }
    })
    .subscribe(function (st, err) {
      if (gen !== S.rtGen) return;
      S.rt.grp = st === 'SUBSCRIBED';
      if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') rtFailLog('rt-grp', err || st);
    });
}
/* ================= 朋友圈 ================= */
const MV = {};
async function loadMomentViews(rows) {
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  if (!uid || !meAcc) return;
  try {
    const mine = [], others = [];
    const mvKey = 'ch2mv:' + uid;
    let mvDone = {}; try { mvDone = LS.get(mvKey, {}) || {}; } catch (e) {}
    rows.forEach(function (r) { if (r.author_acc === meAcc) mine.push(r.id); else if (!mvDone[r.id]) others.push(r.id); });
    if (others.length) {
      await Promise.all(others.map(function (id) {
        return sb.from('moment_views').insert({ moment_id: id, viewer_acc: meAcc }).then(function (r) {
          const e = r && r.error;
          if (!e || r.status === 409 || e.code === '23505') mvDone[id] = 1;
        }, function () {});
      }));
      if (gen !== accountGeneration || S.uid !== uid) return;
      try { const keys = Object.keys(mvDone); if (keys.length > 400) { const keep = keys.slice(-300), o = {}; keep.forEach(function (k) { o[k] = 1; }); mvDone = o; } LS.set(mvKey, mvDone); } catch (e) {}
    }
    if (mine.length) {
      const c = await sb.from('moment_views').select('moment_id').in('moment_id', mine);
      if (gen !== accountGeneration || S.uid !== uid) return;
      const cnt = {};
      (c.data || []).forEach(function (x) { cnt[x.moment_id] = (cnt[x.moment_id] || 0) + 1; });
      mine.forEach(function (id) { MV[id] = cnt[id] || 0; });
    }
  } catch (e) { logErr('mv', e); }
}
async function openMomentViews(mid) {
  const gen = accountGeneration;
  const r = await sb.from('moment_views').select('viewer_acc,created_at').eq('moment_id', mid).order('created_at', { ascending: false }).limit(100);
  if (gen !== accountGeneration) return;
  if (r.error) { toast('读取失败：' + (r.error.message || '请重试')); return; }
  const list = r.data || [];
  if (!list.length) { toast('还没有人看过'); return; }
  openActs('看过这条的 ' + list.length + ' 人', list.map(function (x) {
    return { label: peerName(x.viewer_acc) + ' · ' + fmtMomentTime(x.created_at), fn: null };
  }).concat([{ label: '关闭', fn: null }]));
}
async function momentsLoad(reset) {
  if (!sb || !S.me || MO.loading) { if (!S.me && !MO.list.length && $('moment-list')) $('moment-list').innerHTML = '<div class="list-loading-tip"><i class="ld-dot"></i>正在同步账号数据…</div>'; return; }
  const prevHadErr = !!(MO.err || MO.partialErr);
  MO.loading = true;
  MO.err = ''; MO.partialErr = '';
  const generation = accountGeneration, el = $('moment-list'), had = MO.list.length;
  if (reset && !had) { MO.list = []; MO.cursor = null; MO.has = true; }
  if (reset) { MO.cursor = null; MO.has = true; if (!had) renderMoments(); }   // 已有内容就先留着，不重画（重画会闪）
  try {
    let q = sb.from('moments').select('id,author_acc,body,images,visibility,created_at,visible_to,video,cover').order('created_at', { ascending: false }).limit(15);
    if (!reset && MO.cursor) q = q.lt('created_at', MO.cursor);
    const { data, error } = await q;
    if (generation !== accountGeneration) return;
    if (error) throw error;
    const raw = data || [];
    const rows = raw.filter(function (r) { return r.author_acc === ME() || !mpOf(r.author_acc).s; });   // “不看对方的朋友圈”的不显示
    if (reset) MO.list = rows; else MO.list = MO.list.concat(rows);
    MO.has = raw.length === 15;
    if (raw.length) MO.cursor = raw[raw.length - 1].created_at;
    const ids = rows.map(function (r) { return r.id; });
    const mine = rows.filter(function (r) { return r.author_acc === ME(); }).map(function (r) { return r.id; });
    if (ids.length) await loadMomentViews(rows);
    if (generation !== accountGeneration) return;
    const likes = reset ? {} : Object.assign({}, MO.likes), cmts = reset ? {} : Object.assign({}, MO.comments);
    if (ids.length) {
      const [lk, cm, au] = await Promise.all([        sb.from('moment_likes').select('moment_id,account_id').in('moment_id', ids),
        sb.from('moment_comments').select('id,moment_id,author_acc,body,created_at,reply_to_acc,parent_id').in('moment_id', ids).order('created_at', { ascending: true }),
        (mine.length && S.v9 !== false) ? sb.from('moment_audience').select('moment_id,only_accs,hide_accs').in('moment_id', mine) : Promise.resolve({ data: null, error: null })   // 自己动态的可见名单（只有自己读得到）
      ]);
      if (generation !== accountGeneration) return;
      if (au && !au.error && au.data) {
        mine.forEach(function (id) { delete MO.aud[id]; });
        au.data.forEach(function (x) { MO.aud[x.moment_id] = { only: x.only_accs || null, hide: x.hide_accs || null }; });
      }
      if (!lk.error) (lk.data || []).forEach(function (x) { (likes[x.moment_id] = likes[x.moment_id] || []).push(x.account_id); });
      if (!cm.error) (cm.data || []).forEach(function (x) { (cmts[x.moment_id] = cmts[x.moment_id] || []).push(x); });
      if (lk.error || cm.error) MO.partialErr = '部分点赞或评论更新失败，可稍后重试';
      MO.likes = likes; MO.comments = cmts;
      MO.loadAt = now();
      const accs = new Set(); rows.forEach(function (r) { accs.add(r.author_acc); }); (cm.data || []).forEach(function (c) { accs.add(c.author_acc); }); (lk.data || []).forEach(function (x) { accs.add(x.account_id); });
      const needProf = Array.from(accs).some(function (a) { return !S.profiles[a]; });
      const sig = ids.map(function (id) { return id + ':' + (likes[id] || []).length + ':' + (cmts[id] || []).length + (MO.aud[id] ? ':' + JSON.stringify(MO.aud[id]) : ''); }).join(',') + '|' + rows.length;
      if (sig !== MO.sig || prevHadErr || MO.partialErr) { MO.sig = sig; MO.loading = false; renderMoments(); }   // 内容或错误状态变化时增量更新，不变的卡片与图片不重载
      Promise.all(Array.from(accs).map(function (a) { return fetchProfile(a); })).then(function () { if (generation === accountGeneration && S.me && needProf) { MO.sig = sig; renderMoments(); } }, function () {});
    } else {
      MO.likes = likes; MO.comments = cmts; MO.loadAt = now(); MO.loading = false; renderMoments();
    }
  } catch (e) {
    if (generation !== accountGeneration) return;
    logErr('moments', e);
    MO.loading = false;
    MO.err = (e && e.message) || '请重试';
    renderMoments();
  } finally { if (generation === accountGeneration) MO.loading = false; }
}
function momentReactHTML(id, isMine) {
  const like = MO.likes[id] || [], liked = like.indexOf(ME()) >= 0, cms = MO.comments[id] || [];
  const likers = like.length ? '<div class="mo-likers">♥ ' + like.map(function (a) { return '<span class="mo-liker" data-acc="' + esc(a) + '">' + esc(peerName(a)) + '</span>'; }).join('、') + '</div>' : '';
  const list = cms.length ? '<div class="mo-comments">' + cms.map(function (c) {
    const to = c.reply_to_acc ? '<span class="mo-rep"> 回复 </span><b class="mo-cauthor" data-acc="' + esc(c.reply_to_acc) + '">' + esc(peerName(c.reply_to_acc)) + '</b>' : '';
    return '<div class="mo-comment" data-cid="' + esc(c.id) + '" data-acc="' + esc(c.author_acc) + '"><b class="mo-cauthor" data-acc="' + esc(c.author_acc) + '">' + esc(peerName(c.author_acc)) + '</b>' + to + '：' + esc(c.body) + '</div>';
  }).join('') + '</div>' : '';
  const vn = (isMine && MV[id]) || 0;
  const vBtn = vn ? '<button class="mo-act mo-views" data-views="1" type="button">' + vn + ' 人看过</button>' : '';
  return '<div class="mo-acts"><button class="mo-act' + (liked ? ' on' : '') + '" data-like="1" type="button">♥ ' + (like.length || '赞') + '</button><button class="mo-act" data-comment="1" type="button">评论</button>' + vBtn + '</div>' + likers + list;
}
function momentCardHTML(m, i) {
  const imgs = Array.isArray(m.images) ? m.images.filter(Boolean) : [];
  const cls = imgs.length === 1 ? ' one' : imgs.length === 2 ? ' two' : '';
  const grid = imgs.length ? '<div class="mo-imgs' + cls + '">' + imgs.map(function (u) { const _s = String(u || ''); const _d = /#w=(\d+)&h=(\d+)/.exec(_s); let _at = ''; if (_d) { const _W = +_d[1], _H = +_d[2]; const _k = Math.min(1, 420 / _W, 420 / _H); _at = ' width="' + Math.round(_W * _k) + '" height="' + Math.round(_H * _k) + '"'; } const _t = /[#&]t=1(&|$)/.test(_s); return '<img src="' + esc(_t ? disp(_s.split('#')[0]) + '.t' : disp(_s)) + '" data-url="' + esc(disp(_s)) + '" alt="" loading="lazy" decoding="async"' + _at + '>'; }).join('') + '</div>' : '';
  const _cov = (typeof m.cover === 'string' && m.cover.indexOf(SUPABASE_URL + '/storage/v1/object/public/chat-media/') === 0) ? m.cover : '';
  const vid = (typeof m.video === 'string' && m.video) ? (_cov
    ? '<div class="mo-video mo-video-lazy" data-vsrc="' + esc(disp(m.video)) + '" data-vposter="' + esc(disp(_cov)) + '"><img class="mo-vposter" src="' + esc(disp(_cov)) + '" alt="" loading="lazy" decoding="async"><span class="vplay" aria-label="播放视频"></span></div>'
    : '<div class="mo-video"><video src="' + esc(disp(m.video)) + '" controls preload="metadata" playsinline webkit-playsinline></video></div>') : '';
  return '<div class="moment" data-id="' + esc(m.id) + '" style="animation-delay:' + (Math.min(i, 6) * 28) + 'ms">' +
    '<div class="mo-head">' + avatarHTML(nickOf(m.author_acc), avatarOf(m.author_acc), false, m.author_acc) +
      '<div class="mo-meta"><div class="mo-name">' + esc(peerName(m.author_acc)) + '</div><div class="mo-time">' + fmtMomentTime(m.created_at) + '</div>' +
      (m.author_acc === ME() ? '<button class="mo-vis" data-visedit="1" type="button" aria-label="修改可见范围">' + esc(momentVisText(m)) + ' ›</button>' : '') + '</div>' +
      (m.author_acc === ME() ? '<button class="mo-del" type="button">删除</button>' : '') + '<button class="mo-fwd" type="button">转发</button>' + '</div>' +
    (m.body ? '<div class="mo-text">' + esc(m.body) + '</div>' : '') + grid + vid +
    '<div class="mo-react">' + momentReactHTML(m.id, m.author_acc === ME()) + '</div>' +
    '</div>';
}
function renderMoments() {
  const el = $('moment-list'); if (!el) return;
  if (!MO.list.length) {
    if (MO.loading) {
      el.innerHTML = '<div class="sk-row"><div class="sk-av"></div><div class="sk-lines"><div class="sk-line s"></div><div class="sk-line l"></div></div></div>'.repeat(3);
    } else if (MO.err) {
      el.innerHTML = '<div class="state-strip err"><b>动态加载失败</b><span>未能拉取最新动态，请检查网络后重试。</span><button type="button" class="btn-primary" id="mo-retry">重新加载</button></div>';
      const mr = $('mo-retry'); if (mr) mr.onclick = () => { momentsLoad(true); };
    } else {
      el.innerHTML = '<div class="quiet-empty"><div class="qe-t">暂无动态</div><div class="qe-s">动态按时间顺序展示，发布时可选择仅对指定好友或群组可见。</div><div class="qe-acts"><button type="button" class="btn-primary" id="mo-first-post">发布动态</button></div></div>';
      const mp = $('mo-first-post'); if (mp) mp.onclick = () => openMomentCompose();
    }
    $('moment-more').style.display = 'none';
    return;
  }
  const items = MO.list.map(function (m, i) { return { k: 'mo:' + m.id, h: momentCardHTML(m, i) }; });
  if (!MO.has) items.push({ k: 'mo-end', h: '<div class="mo-end">— 就这些了 —</div>' });
  if (MO.err || MO.partialErr) items.unshift({ k: 'mo-warn', h: '<div class="state-strip warn"><b>部分内容更新失败</b><span>' + esc(MO.partialErr || MO.err) + '</span><button type="button" class="btn-soft" id="mo-retry">重试刷新</button></div>' });
  patchKids(el, items);   // 只改变化的卡片：不再每次刷新都把所有卡片的入场动画重播一遍
  const mr2 = $('mo-retry'); if (mr2) mr2.onclick = () => { momentsLoad(true); };
  $('moment-more').style.display = MO.has ? '' : 'none';
}
function paintMomentsHead() {
  const av = $('mo-me-av'), nm = $('mo-me-name'); if (!av || !nm) return;
  const n = S.me ? (S.me.nickname || S.me.account_id || '') : '';
  setHTML(av, S.me ? avatarHTML(n, S.me.avatar_url, false, S.me.account_id) : '');
  nm.textContent = n;
  const sub = $('mo-sub');
  if (sub) {
    const h = new Date().getHours();
    const g = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : h < 23 ? '晚上好' : '夜深了';
    sub.textContent = n ? g + '，' + n : '朋友们的近况';
  }
}
function fmtListTime(t) {
  const d = new Date(t), n = new Date(); if (isNaN(d.getTime())) return '';
  const diff = (n - d) / 1000;
  if (diff < 0) return fmtTime(t);
  if (diff < 60) return '刚刚';
  if (d.toDateString() === n.toDateString()) return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (d.toDateString() === new Date(n.getTime() - 864e5).toDateString()) return '昨天';
  return fmtTime(t);
}
function fmtMomentTime(t) {
  const d = new Date(t), n = new Date(); if (isNaN(d.getTime())) return '';
  const diff = (n - d) / 1000;
  if (diff < 0) return fmtTime(t);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
  const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (d.toDateString() === n.toDateString()) return '今天 ' + hm;
  if (d.toDateString() === new Date(n.getTime() - 864e5).toDateString()) return '昨天 ' + hm;
  if (d.getFullYear() === n.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
// 点赞/评论只重画这一块，不整页重建：图片不会重新加载，也就不会闪
function refreshMomentReact(id) {
  const card = document.querySelector('#moment-list .moment[data-id="' + String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '"]');
  const zone = card && card.querySelector('.mo-react');
  if (zone) { const mm = MO.list.find(function (x) { return x.id === id; }); zone.innerHTML = momentReactHTML(id, !!(mm && mm.author_acc === ME())); }
}
function momentVis(m) {   // 一条动态现在的可见范围：all 全部好友 / priv 仅自己 / only 部分可见 / except 不给谁看
  if (m.visibility === 'private') return { mode: 'priv', list: [] };
  const a = MO.aud[m.id] || {};
  const only = (a.only && a.only.length) ? a.only : (Array.isArray(m.visible_to) && m.visible_to.length ? m.visible_to : null);
  if (only) return { mode: 'only', list: only.slice() };
  if (a.hide && a.hide.length) return { mode: 'except', list: a.hide.slice() };
  return { mode: 'all', list: [] };
}
function visText(mode, n) {
  return mode === 'priv' ? '仅自己可见' : mode === 'only' ? '仅 ' + n + ' 位好友可见' : mode === 'except' ? '不给 ' + n + ' 位好友看' : '全部好友可见';
}
function momentVisText(m) { const v = momentVis(m); return visText(v.mode, v.list.length); }
function paintVisLabel() {
  const b = $('moment-vis'); if (!b) return;
  const n = MO.vis ? MO.vis.length : 0;
  b.textContent = MO.mode === 'priv' ? '仅自己可见' : MO.mode === 'only' ? '谁可以看：' + n + ' 位好友' : MO.mode === 'except' ? '不给谁看：' + n + ' 位好友' : '谁可以看：全部好友';
}
let visSel = [], visMode = 'all', visTarget = null;
function clearMomentCover(removeRemote) {
  momentCoverGeneration++;
  const prev = MO.cover;
  MO.cover = '';
  if (removeRemote && prev) {
    const key = storageKeyFromUrl(prev);
    if (key && key.indexOf(ME() + '/mcover_') === 0) removeStoragePathSilent(key);
  }
}
function paintMomentVideo() {
  const box = $('moment-video-preview'); if (!box) return;
  if (!MO.vid) { box.style.display = 'none'; box.innerHTML = ''; return; }
  box.style.display = '';
  const posterAttr = MO.cover ? ' poster="' + esc(typeof disp === 'function' ? disp(MO.cover) : MO.cover) + '"' : '';
  box.innerHTML = '<video src="' + esc(MO.vurl) + '"' + posterAttr + ' muted playsinline></video><button type="button" id="moment-video-x">×</button>';
  box.querySelector('#moment-video-x').onclick = function () {
    try { URL.revokeObjectURL(MO.vurl); } catch (e) {}
    MO.vid = null; MO.vurl = ''; clearMomentCover(true); paintMomentVideo();
  };
}
function addMomentVideo(f) {
  if (!isVideoFile(f)) { toast('请选择视频文件'); return; }
  if (f.size > 20 * 1048576) { toast('视频最多 20MB（省空间，也更快）'); return; }
  try { if (MO.vurl) URL.revokeObjectURL(MO.vurl); } catch (e) {}
  clearMomentCover(true);
  MO.vid = f; MO.vurl = URL.createObjectURL(f); paintMomentVideo();
}
function openVisPicker(target) {   // 不带参数：发表时选；带一条自己的动态：发出去以后改
  visTarget = (target && target.id) ? target : null;
  const cur = visTarget ? momentVis(visTarget) : { mode: MO.mode || 'all', list: MO.vis ? MO.vis.slice() : [] };
  visMode = cur.mode; visSel = cur.list;
  raiseSheet('vis-sheet', 'vis-backdrop');
  $('vis-title').textContent = visTarget ? '修改可见范围' : '谁可以看';
  paintVisSheet();
  $('vis-modes').onclick = function (e) {
    const b = e.target.closest('[data-mode]'); if (!b) return;
    if (b.dataset.mode !== visMode && (b.dataset.mode === 'only' || b.dataset.mode === 'except')) visSel = [];   // 换了“部分可见 / 不给谁看”，名单重选
    visMode = b.dataset.mode; paintVisSheet();
  };
  $('vis-list').onchange = function (e) {
    const c = e.target.closest('input[data-acc]'); if (!c) return;
    const a = c.dataset.acc;
    if (c.checked) { if (visSel.indexOf(a) < 0) visSel.push(a); } else visSel = visSel.filter(function (x) { return x !== a; });
    paintVisHint();
  };
  $('vis-backdrop').classList.add('active'); $('vis-sheet').classList.add('active');
}
function paintVisHint() {
  const h = $('vis-hint'); if (!h) return;
  h.textContent = visMode === 'only' ? '勾选的好友能看（已选 ' + visSel.length + ' 位）' : visMode === 'except' ? '勾选的好友看不到，对方不会收到任何提示（已选 ' + visSel.length + ' 位）' : visMode === 'priv' ? '只有你自己看得到' : '你的全部好友都能看到';
}
function paintVisSheet() {
  document.querySelectorAll('#vis-modes [data-mode]').forEach(function (b) { b.classList.toggle('on', b.dataset.mode === visMode); b.setAttribute('aria-pressed', b.dataset.mode === visMode ? 'true' : 'false'); });
  const pick = visMode === 'only' || visMode === 'except';
  const friends = S.friends.slice().concat(visSel.filter(function (a) { return S.friends.indexOf(a) < 0; }));   // 已经不是好友的也列出来，方便取消
  $('vis-list').style.display = pick ? '' : 'none';
  $('vis-list').innerHTML = !pick ? '' : friends.length ? friends.map(function (a) {
    return '<label class="vis-item"><input type="checkbox" data-acc="' + esc(a) + '"' + (visSel.indexOf(a) >= 0 ? ' checked' : '') + '><span>' + esc(peerName(a)) + '</span></label>';
  }).join('') : '<div class="vis-empty">还没有好友</div>';
  paintVisHint();
}
async function applyVis() {
  const pick = visMode === 'only' || visMode === 'except', list = pick ? visSel.slice() : null;
  if (pick && !list.length) { toast(visMode === 'only' ? '勾选能看的好友' : '勾选不给看的好友'); return; }
  if (visMode === 'except' && S.v9 === false) { toast('“不给谁看”要先运行 11-19 的数据库更新（朋友圈权限）'); return; }
  if (!visTarget) { MO.mode = visMode; MO.vis = list; paintVisLabel(); closeVis(); return; }
  const m = visTarget, generation = accountGeneration, btn = $('vis-ok');
  const patch = { visibility: visMode === 'priv' ? 'private' : 'friends', visible_to: visMode === 'only' ? list : null };
  if (S.v9 !== false) patch.hidden_from = visMode === 'except' ? list : null;
  if (btn.disabled) return; btn.disabled = true;
  try {
    let r = await sb.from('moments').update(patch).eq('id', m.id).eq('author_acc', ME()).select('id');
    if (r.error && 'hidden_from' in patch && /hidden_from/.test(r.error.message || '')) {   // 数据库还没更新
      S.v9 = false;
      if (visMode === 'except') { toast('“不给谁看”要先运行 11-19 的数据库更新（朋友圈权限）'); return; }
      delete patch.hidden_from;
      r = await sb.from('moments').update(patch).eq('id', m.id).eq('author_acc', ME()).select('id');
    }
    if (generation !== accountGeneration) return;
    if (r.error) throw r.error;
    if (!r.data || !r.data.length) { toast('没改成：这条可能已经删除了'); return; }
    m.visibility = patch.visibility;
    m.visible_to = S.v9 === false ? patch.visible_to : null;   // 数据库更新后名单不存在动态本身里
    if (visMode === 'only' || visMode === 'except') MO.aud[m.id] = { only: visMode === 'only' ? list : null, hide: visMode === 'except' ? list : null };
    else delete MO.aud[m.id];
    closeVis(); MO.sig = ''; renderMoments();
    toast('可见范围已改为：' + momentVisText(m));
  } catch (e) { if (generation === accountGeneration) toast('修改失败：' + ((e && e.message) || '请重试')); }
  finally { btn.disabled = false; }
}
function closeVis() { visTarget = null; $('vis-backdrop').classList.remove('active'); $('vis-sheet').classList.remove('active'); }
function renderMomentsFiltered() { MO.sig = ''; if (sb && S.me) momentsLoad(true); }   // 改了“不看对方的朋友圈”：重新取一遍
let criticalAsyncCount = 0;
let momentComposeGeneration = 0;
let momentCoverGeneration = 0;
let momentPostInFlightGen = -1;
function openMomentCompose(presetText) {
  momentComposeGeneration++;
  clearMomentCover(true);
  MO.draft = null;
  $('moment-post').disabled = false; $('moment-post').textContent = '发表';
  MO.imgs = []; MO.urls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} }); MO.urls = []; MO.vis = null; MO.mode = 'all'; paintVisLabel();
  try { if (MO.vurl) URL.revokeObjectURL(MO.vurl); } catch (e) {}
  MO.vid = null; MO.vurl = ''; paintMomentVideo();
  $('moment-text').value = typeof presetText === 'string' ? presetText.slice(0, 1000) : ''; renderMomentEditor();
  raiseSheet('moment-sheet', 'moment-backdrop');
  $('moment-backdrop').classList.add('active'); $('moment-sheet').classList.add('active');
  setTimeout(function () { $('moment-text').focus(); }, 60);
}
function closeMomentCompose(keepRemoteCover) {
  momentComposeGeneration++;
  clearMomentCover(!keepRemoteCover);
  MO.draft = null;
  if ($('moment-post')) { $('moment-post').disabled = false; $('moment-post').textContent = '发表'; }
  $('moment-backdrop').classList.remove('active'); $('moment-sheet').classList.remove('active');
  MO.urls.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
  try { if (MO.vurl) URL.revokeObjectURL(MO.vurl); } catch (e) {}
  MO.imgs = []; MO.urls = []; MO.vid = null; MO.vurl = '';
  MO.mode = 'all'; MO.vis = null;
}
function renderMomentEditor() {
  $('moment-count').textContent = MO.imgs.length + '/9';
  $('moment-imgs').innerHTML = MO.imgs.map(function (f, i) {
    return '<div class="mo-thumb"><img src="' + esc(MO.urls[i]) + '" alt=""><button type="button" data-i="' + i + '">×</button></div>';
  }).join('');
  $('moment-add-img').style.display = MO.imgs.length >= 9 ? 'none' : '';
}
function addMomentFiles(files) {
  let skipped = 0, overflow = 0;
  Array.from(files || []).forEach(function (f) {
    if (!isImageFile(f)) { if (f) skipped++; return; }
    if (MO.imgs.length >= 9) { overflow++; return; }
    MO.imgs.push(f);
    try { MO.urls.push(URL.createObjectURL(f)); } catch (e) { MO.urls.push(''); }
  });
  renderMomentEditor();
  if (skipped && overflow) toast('已跳过 ' + skipped + ' 个非图片文件，且最多选 9 张图片');
  else if (skipped) toast('已跳过 ' + skipped + ' 个无法识别的图片文件');
  else if (overflow) toast('最多选择 9 张图片');
}
async function postMoment() {
  const body = $('moment-text').value.trim();
  if (!body && !MO.imgs.length && !MO.vid) { toast('写点什么，或者选一张图片/一段视频'); return; }
  if (body.length > 1000) { toast('最多 1000 个字'); return; }
  if (!sb || !ME()) { toast('尚未连接服务器，请稍候重试'); return; }
  const compose = momentComposeGeneration, actor = ME(), images = MO.imgs.slice();
  const mode = MO.mode || 'all', picked = MO.vis ? MO.vis.slice() : null;
  const video = MO.vid, cover = MO.cover, privatePost = mode === 'priv', visible = mode === 'only' ? picked : null, hidden = mode === 'except' ? picked : null;
  if (hidden && S.v9 === false) { toast('“不给谁看”要先运行 11-19 的数据库更新（朋友圈权限），这条还没发'); return; }
  const current = () => momentComposeGeneration === compose && ME() === actor;
  const btn = $('moment-post');
  if (momentPostInFlightGen === compose || (btn && btn.disabled)) return;
  momentPostInFlightGen = compose;
  if (btn) btn.disabled = true;
  const setBtnLabel = txt => { if (btn && current()) btn.textContent = txt; };
  setBtnLabel('发表中…');
  criticalAsyncCount++;
  const sig = JSON.stringify({
    actor, body,
    imgs: images.map(f => [f && f.name || '', f && f.size || 0, f && f.lastModified || 0]),
    vid: video ? [video.name || '', video.size || 0, video.lastModified || 0] : null,
    cover: cover || '', mode, vis: picked || null
  });
  const uploadedPaths = [];
  let inserted = false, insertAttempted = false, insertAmbiguous = false;
  let urls = [], videoUrl = '';
  const opId = (MO.draft && MO.draft.gen === compose && MO.draft.sig === sig && MO.draft.opId) ? MO.draft.opId : newOpId();
  const cleanupOrphans = () => {
    if (inserted || insertAmbiguous || !uploadedPaths.length || !sb) return;
    const batch = uploadedPaths.splice(0).filter(p => {
      const cur = storagePathOwners.get(p);
      return !(cur && cur.state === 'committed' && inserted);
    });
    if (batch.length) {
      batch.forEach(p => { storagePathOwners.delete(p); });
      try { sb.storage.from('chat-media').remove(batch).catch(function () {}); } catch (e) {}
    }
  };
  const finishPosted = data => {
    inserted = true;
    uploadedPaths.forEach(p => commitStoragePath(p));
    MO.draft = null;
    if (!current()) return;
    closeMomentCompose(true); toast('已发表');
    if (data) {
      if (visible || hidden) MO.aud[data.id] = { only: visible, hide: hidden };
      if (!MO.list.some(x => x && x.id === data.id)) MO.list.unshift(data);
      MO.likes[data.id] = MO.likes[data.id] || [];
      MO.comments[data.id] = MO.comments[data.id] || [];
      renderMoments();
    }
  };
  toast('正在发表…');
  try {
    let reusedMedia = false;
    if (MO.draft && MO.draft.gen === compose && MO.draft.sig === sig && MO.draft.ambiguous) {
      setBtnLabel('确认发表状态…');
      // 1) 若上一次 insert 请求仍在途，先主动 abort 并短暂等待其收敛：若恰好已成功返回则直接复用结果
      if (MO.draft.pendingInsert) {
        const prev = MO.draft.pendingInsert;
        try { if (prev.ac && !prev.ac.signal.aborted) prev.ac.abort(); } catch (e) {}
        try {
          const settledPrev = await Promise.race([
            prev.promise.then(r => ({ done: true, res: r }), err => ({ done: true, err })),
            new Promise(r => setTimeout(() => r({ done: false }), 150))
          ]);
          if (!current()) return;
          if (settledPrev && settledPrev.done && settledPrev.res && !settledPrev.res.error && settledPrev.res.data) {
            finishPosted(settledPrev.res.data);
            return;
          }
        } catch (e) {}
        MO.draft.pendingInsert = null;
      }
      // 2) 优先按唯一 client_op_id 精确查询；若库尚未迁移该列，退回时间+内容精确比对
      try {
        let found = null, chkOk = false;
        if (S.v_opid !== false) {
          const byOp = await withTimeout(
            () => sb.from('moments').select('id,author_acc,body,images,visibility,created_at,visible_to,video,cover').eq('author_acc', actor).eq('client_op_id', opId).maybeSingle(),
            10000, '状态确认超时'
          );
          if (!current()) return;
          if (byOp && byOp.error && /client_op_id/i.test(String(byOp.error.message || ''))) {
            S.v_opid = false;
          } else if (byOp && !byOp.error) {
            chkOk = true;
            found = byOp.data || null;
          }
        }
        if (!chkOk && S.v_opid === false) {
          const chk = await withTimeout(
            () => sb.from('moments').select('id,author_acc,body,images,visibility,created_at,visible_to,video,cover').eq('author_acc', actor).gte('created_at', MO.draft.sinceIso).order('created_at', { ascending: false }).limit(20),
            10000, '状态确认超时'
          );
          if (!current()) return;
          if (chk && !chk.error && Array.isArray(chk.data)) {
            chkOk = true;
            found = chk.data.find(m =>
              m && (m.body || '') === body &&
              JSON.stringify(m.images || []) === JSON.stringify(MO.draft.urls || []) &&
              (m.video || null) === (MO.draft.videoUrl || null) &&
              (m.cover || null) === (MO.draft.cover || null)
            ) || null;
          }
        }
        if (chkOk) {
          if (found) { finishPosted(found); return; }
          urls = (MO.draft.urls || []).slice();
          videoUrl = MO.draft.videoUrl || '';
          reusedMedia = true;
        } else {
          insertAmbiguous = true;
          toast('网络不稳定，暂无法确认上一条是否已发表，请稍后重试或刷新查看');
          return;
        }
      } catch (ce) {
        insertAmbiguous = true;
        if (current()) toast('网络不稳定，暂无法确认上一条是否已发表，请稍后重试或刷新查看');
        return;
      }
    }
    if (!reusedMedia) {
      for (let i = 0; i < images.length; i++) {
        let blob = images[i];
        const stepTxt = '上传图片 ' + (i + 1) + '/' + images.length + '…';
        setBtnLabel(stepTxt);
        if (images.length > 1) toast(stepTxt);
        if (!imgOrig()) { try { blob = await withTimeout(() => compressImage(blob), 15000, '图片处理超时'); } catch (e) { logErr('momentImg', e); } }   // 跟聊天图片一样：默认原图，“我”里选了压缩才压到长边 1600
        if (!current()) return;
        const { contentType: ct, ext } = prepareMediaUpload(blob, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
        const path = actor + '/moment_' + now() + '_' + i + '.' + ext;
        let _tok = false;
        try {
          const tb = await withTimeout(() => makeThumb(blob), 10000, '缩略图处理超时');
          if (tb && current()) {
            const ut = await storageUploadWithTimeout(path + '.t', tb, { contentType: 'image/jpeg', cacheControl: '31536000' }, 25000, { isActive: current });
            _tok = !ut.error;
            if (_tok || ut.ambiguous) uploadedPaths.push(path + '.t');
          }
        } catch (e) { logErr('momentThumb', e); }
        let _iw = 0, _ih = 0;
        try { const _bm = await withTimeout(() => createImageBitmap(blob), 8000, '读取尺寸超时'); _iw = _bm.width; _ih = _bm.height; if (_bm.close) _bm.close(); } catch (e) {}
        if (!current()) return;
        const up = await storageUploadWithTimeout(path, blob, { contentType: ct, cacheControl: '31536000' }, 45000, { isActive: current });
        if (!up.error || up.ambiguous) uploadedPaths.push(path);
        if (up.error) throw up.error;
        if (!current()) return;
        const _fr = [(_iw && _ih) ? 'w=' + _iw + '&h=' + _ih : '', _tok ? 't=1' : ''].filter(Boolean).join('&');
        urls.push(canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl) + (_fr ? '#' + _fr : ''));
      }
      if (!current()) return;
      if (video) {
        setBtnLabel('上传视频…');
        toast('正在上传视频…');
        const { contentType: vct, ext: vext } = prepareMediaUpload(video, { fallbackMime: 'video/mp4', fallbackExt: 'mp4' });
        const path = actor + '/moment_v_' + now() + '.' + vext;
        const upv = await storageUploadWithTimeout(path, video, { contentType: vct, cacheControl: '31536000' }, 90000, { isActive: current });
        if (!upv.error || upv.ambiguous) uploadedPaths.push(path);
        if (upv.error) throw upv.error;
        if (!current()) return;
        videoUrl = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
      }
    }
    if (!current()) return;
    setBtnLabel('正在发表…');
    const row = { author_acc: actor, body, images: urls, visibility: privatePost ? 'private' : 'friends', visible_to: visible, video: videoUrl || null, cover: cover || null };
    if (hidden) row.hidden_from = hidden;   // 数据库会把名单挪进只有作者能读的表里
    if (S.v_opid !== false) row.client_op_id = opId;
    const sinceIso = new Date(Math.max(0, Date.now() - 5000)).toISOString();
    const runInsert = (payload) => {
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      const exec = () => {
        let q = sb.from('moments').insert(payload).select('id,author_acc,body,images,visibility,created_at,visible_to,video,cover');
        if (ac && q && typeof q.abortSignal === 'function') q = q.abortSignal(ac.signal);
        return q.single();
      };
      const promise = Promise.resolve().then(exec);
      return { ac, promise };
    };
    insertAttempted = true;
    let insTask = runInsert(row);
    const insTimeoutMs = Number(window.__MOMENT_INSERT_TIMEOUT_MS) || 20000;
    let insRes;
    try {
      insRes = await withTimeout(() => insTask.promise, insTimeoutMs, '发表超时，请检查网络后重试');
    } catch (te) {
      if (insTask.ac) { try { insTask.ac.abort(); } catch (e) {} }
      insertAmbiguous = true;
      MO.draft = { gen: compose, sig, opId, ambiguous: true, urls: urls.slice(), videoUrl, cover: cover || '', sinceIso, pendingInsert: insTask };
      throw te;
    }
    // 若数据库尚未执行 client_op_id 隔离迁移，自动降级重发一次（不阻塞现有生产库）
    if (insRes && insRes.error && row.client_op_id && /client_op_id/i.test(String(insRes.error.message || ''))) {
      S.v_opid = false;
      delete row.client_op_id;
      insTask = runInsert(row);
      try {
        insRes = await withTimeout(() => insTask.promise, insTimeoutMs, '发表超时，请检查网络后重试');
      } catch (te2) {
        if (insTask.ac) { try { insTask.ac.abort(); } catch (e) {} }
        insertAmbiguous = true;
        MO.draft = { gen: compose, sig, opId, ambiguous: true, urls: urls.slice(), videoUrl, cover: cover || '', sinceIso, pendingInsert: insTask };
        throw te2;
      }
    }
    // 若唯一索引 client_op_id 命中 23505（说明旧请求已先落库），查询该条并幂等收敛
    if (insRes && insRes.error && (String(insRes.error.code || '') === '23505' || /duplicate key|unique constraint|moments_author_client_op_id_uidx/i.test(String(insRes.error.message || '')))) {
      const existing = await withTimeout(
        () => sb.from('moments').select('id,author_acc,body,images,visibility,created_at,visible_to,video,cover').eq('author_acc', actor).eq('client_op_id', opId).maybeSingle(),
        10000, '状态确认超时'
      );
      if (existing && !existing.error && existing.data) { finishPosted(existing.data); return; }
    }
    const { data, error } = insRes || {};
    if (error) {
      if (isNetErr(error) || /超时|timeout|abort/i.test(String(error.message || ''))) {
        insertAmbiguous = true;
        MO.draft = { gen: compose, sig, opId, ambiguous: true, urls: urls.slice(), videoUrl, cover: cover || '', sinceIso, pendingInsert: null };
      }
      if (hidden && /hidden_from/.test(error.message || '')) { S.v9 = false; throw new Error('“不给谁看”要先运行 11-19 的数据库更新（朋友圈权限），这条没发出去'); }
      throw error;
    }
    finishPosted(data);
  } catch (e) {
    if (insertAttempted && !insertAmbiguous && (isNetErr(e) || /超时|timeout|abort/i.test(String((e && e.message) || '')))) {
      insertAmbiguous = true;
      MO.draft = { gen: compose, sig, opId, ambiguous: true, urls: urls.slice(), videoUrl, cover: cover || '', sinceIso: new Date(Math.max(0, Date.now() - 10000)).toISOString(), pendingInsert: null };
    }
    if (!current()) return;
    logErr('momentPost', e); toast('发表失败：' + ((e && e.message) || '请重试'));
  } finally {
    cleanupOrphans();
    if (momentPostInFlightGen === compose) momentPostInFlightGen = -1;
    criticalAsyncCount = Math.max(0, criticalAsyncCount - 1);
    if (btn && current()) { btn.textContent = '发表'; btn.disabled = false; }
  }
}
const pendingMomentLikes = new Map();
async function toggleMomentLike(id) {
  if (pendingMomentLikes.has(id)) return;
  const generation = accountGeneration, actor = ME();
  pendingMomentLikes.set(id, generation);
  const previous = MO.likes[id] || [], liked = previous.includes(actor);
  MO.likes[id] = liked ? previous.filter(a => a !== actor) : previous.concat(actor);
  if (!liked) SFX.like();
  refreshMomentReact(id);
  try {
    const result = liked
      ? await sb.from('moment_likes').delete().eq('moment_id', id).eq('account_id', actor)
      : await sb.from('moment_likes').insert({ moment_id: id, account_id: actor });
    if (result.error) throw result.error;
  } catch (e) {
    if (generation !== accountGeneration) return;
    MO.likes[id] = previous; refreshMomentReact(id);
    toast('操作失败：' + (e.message || '请重试'));
  } finally {
    if (pendingMomentLikes.get(id) === generation) pendingMomentLikes.delete(id);
  }
}
function paintMoAtChips() {
  const el = $('mo-at-chips'); if (!el) return;
  el.innerHTML = moAtSel.map(function (x) {
    return '<span class="mo-at-chip" data-acc="' + esc(x.acc) + '">＠' + esc(x.name) + '<b>×</b></span>';
  }).join('');
  el.onclick = function (e) {
    const b = e.target.closest('b'); if (!b) return;
    const chip = e.target.closest('.mo-at-chip'); if (!chip) return;
    const acc = chip.getAttribute('data-acc');
    moAtSel = moAtSel.filter(function (x) { return x.acc !== acc; });
    paintMoAtChips();
  };
}
function commentMoment(id, reply) {
  const toAcc = (reply && reply.acc) || '';
  const toName = toAcc ? peerName(toAcc) : '';
  const title = toName ? '回复 ' + toName : '评论';
  moAtSel = [];
  openForm(title, [{ ph: title + '…（最多 200 字）', max: 200 }], async ([v]) => {
    v = String(v || '').trim(); if (!v) return '写点什么';
    const gen = accountGeneration, actor = ME();
    const parent = reply && reply.cid && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reply.cid) ? reply.cid : null;
    const tmp = { id: 'tmp' + now(), moment_id: id, author_acc: actor, body: v, created_at: new Date().toISOString(), reply_to_acc: toAcc || null, parent_id: parent };
    const ats = moAtSel.slice();
    (MO.comments[id] = MO.comments[id] || []).push(tmp); refreshMomentReact(id);
    sb.from('moment_comments').insert({ moment_id: id, author_acc: actor, body: v, reply_to_acc: tmp.reply_to_acc, parent_id: tmp.parent_id }).select('id,created_at').single().then(function (r) {
      if (gen !== accountGeneration) return;
      if (r.error) {
        MO.comments[id] = (MO.comments[id] || []).filter(function (c) { return c !== tmp; }); refreshMomentReact(id);
        toast('评论失败：' + ((r.error && r.error.message) || '请重试'));
      } else if (r.data) {
        tmp.id = r.data.id; tmp.created_at = r.data.created_at; refreshMomentReact(id);
        if (ats.length) {
          const rows = ats.map(function (x) {
            return { moment_id: id, comment_id: r.data.id, from_acc: actor, to_acc: x.acc, body: v.slice(0, 120) };
          });
          sb.from('moment_mentions').insert(rows).then(function (rr) {
            if (rr.error) logErr('momentMention', rr.error);
          }, function (e) { logErr('momentMention', e); });
        }
      }
    }, function (e) {
      if (gen !== accountGeneration) return;
      MO.comments[id] = (MO.comments[id] || []).filter(function (c) { return c !== tmp; }); refreshMomentReact(id);
      logErr('momentComment', e); toast('评论失败：' + ((e && e.message) || '请重试'));
    });
    return null;
  }, '发送', {
    after: '<div class="mo-at-row"><button type="button" class="mo-at-btn" id="mo-at-pick">＠ 提醒好友</button><span class="mo-at-chips" id="mo-at-chips"></span></div>',
    mount: function () {
      const btn = $('mo-at-pick'); if (!btn) return;
      btn.onclick = function () {
        const items = (S.friends || []).map(function (a) { return { acc: a, name: peerName(a) }; });
        if (!items.length) { toast('还没有好友'); return; }
        openPick('提醒谁（可多选）', items, function (picked) {
          (picked || []).forEach(function (a) {
            if (moAtSel.some(function (x) { return x.acc === a; })) return;
            moAtSel.push({ acc: a, name: peerName(a) });
            const inp = $('fsf0');
            if (inp) {
              const tag = '@' + peerName(a);
              if (inp.value.indexOf(tag) < 0) inp.value = (inp.value ? inp.value.replace(/\s+$/, '') + ' ' : '') + tag + ' ';
              try { inp.focus(); } catch (e) {}
            }
          });
          paintMoAtChips();
        });
      };
      paintMoAtChips();
    }
  });
}
function deleteMoment(id) {
  const mm = MO.list.find(function (m) { return m.id === id; });
  openActs('删除这条朋友圈？\n点赞和评论也会一起删除。', [
    { label: '删除', danger: true, fn: async function () {
      const gen = accountGeneration, meAcc = ME();
      const { error } = await sb.from('moments').delete().eq('id', id);
      if (gen !== accountGeneration) return;
      if (error) { toast('删除失败：' + ((error && error.message) || '请重试')); return; }
      if (mm && Array.isArray(mm.images)) {
        const keys = [];
        mm.images.forEach(function (u) { const m = /\/chat-media\/([^?]+)/.exec(String(u || '').split('#')[0]); const k = m ? decodeURIComponent(m[1]) : ''; if (k && k.indexOf(ME() + '/moment_') === 0) { keys.push(k); if (/[#&]t=1(&|$)/.test(String(u))) keys.push(k + '.t'); } });
        if (keys.length) sb.storage.from('chat-media').remove(keys).catch(function () {});
      }
      if (mm && typeof mm.video === 'string' && mm.video) {
        const mv = /\/chat-media\/([^?]+)/.exec(mm.video);
        if (mv) { const kv = decodeURIComponent(mv[1]); if (kv.indexOf(ME() + '/moment_v_') === 0) sb.storage.from('chat-media').remove([kv]).catch(function () {}); }
      }
      MO.list = MO.list.filter(function (m) { return m.id !== id; });
      delete MO.likes[id]; delete MO.comments[id];
      renderMoments(); toast('已删除');
    } },
    { label: '取消', fn: null }
  ]);
}
function openMomentImage(url) {
  lbList = [{ id: 'moment', url: url }]; lbIdx = 0;
  $('lb-save').style.display = 'none'; lbShow(); $('lightbox').classList.add('active');
}
function paintMomentBadge() {
  const b = $('moment-badge'); if (!b) return;
  const n = (MO.notices || []).length + (MO.ats || []).length;
  b.style.display = n ? 'inline-block' : 'none';
  b.title = n ? (n + ' 条新动态提醒') : '';
}
function renderMomentNotices() {
  const el = $('moment-notify'); if (!el) return;
  const ats = MO.ats || [], nts = MO.notices || [];
  if (!ats.length && !nts.length) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = '';
  const atHTML = ats.length ? '<div class="mo-notify-title">有人＠你</div>' + ats.map(function (n) {
    return '<div class="mo-notice at" data-id="' + esc(n.moment_id) + '"><b>' + esc(peerName(n.from_acc)) + '</b> 在评论里＠了你<span>' + fmtTime(n.created_at) + '</span>' +
      (n.body ? '<div>' + esc(n.body) + '</div>' : '') + '</div>';
  }).join('') : '';
  const ntHTML = nts.length ? '<div class="mo-notify-title">最近互动</div>' + nts.map(function (n) {
    return '<div class="mo-notice" data-id="' + esc(n.moment_id) + '"><b>' + esc(peerName(n.actor)) + '</b> ' +
      (n.kind === 'like' ? '赞了' : '评论了') + '你的朋友圈<span>' + fmtTime(n.created_at) + '</span>' +
      (n.kind === 'comment' ? '<div>' + esc(n.preview) + '</div>' : '') + '</div>';
  }).join('') : '';
  el.innerHTML = atHTML + ntHTML;
}
async function momentNotifyCheck() {
  if (!sb || !S.me || document.hidden) return;
  const generation = accountGeneration;
  try {
    // @ 提醒：不依赖自己有没有朋友圈，先单独查
    let atRes = null;
    try { atRes = await sb.from('moment_mentions').select('id,moment_id,from_acc,body,created_at').eq('to_acc', ME()).is('seen_at', null).order('created_at', { ascending: false }).limit(20); } catch (e) { logErr('momentAt', e); }
    if (generation !== accountGeneration) return;
    MO.ats = (atRes && atRes.data) ? atRes.data : [];
    const atActors = Array.from(new Set(MO.ats.map(function (x) { return x.from_acc; })));
    if (atActors.length) await Promise.all(atActors.map(function (a) { return fetchProfile(a); }));

    if (generation !== accountGeneration) return;
    const { data: ms, error } = await sb.from('moments').select('id,body,created_at').eq('author_acc', ME()).order('created_at', { ascending: false }).limit(60);
    if (generation !== accountGeneration) return;
    if (error || !ms || !ms.length) { MO.notices = []; paintMomentBadge(); renderMomentNotices(); return; }
    const ids = ms.map(function (m) { return m.id; }), map = {}; ms.forEach(function (m) { map[m.id] = m; });
    const since = S.me.moments_seen_at || '1970-01-01T00:00:00Z';
    const [lk, cm] = await Promise.all([
      sb.from('moment_likes').select('moment_id,account_id,created_at').in('moment_id', ids).neq('account_id', ME()).gt('created_at', since),
      sb.from('moment_comments').select('moment_id,author_acc,body,created_at').in('moment_id', ids).neq('author_acc', ME()).gt('created_at', since)
    ]);
    if (generation !== accountGeneration) return;
    const list = [];
    (lk.data || []).forEach(function (x) { list.push({ kind: 'like', actor: x.account_id, moment_id: x.moment_id, created_at: x.created_at, preview: (map[x.moment_id] && map[x.moment_id].body) || '你的朋友圈' }); });
    (cm.data || []).forEach(function (x) { list.push({ kind: 'comment', actor: x.author_acc, moment_id: x.moment_id, created_at: x.created_at, preview: x.body }); });
    list.sort(function (a, b) { return Date.parse(b.created_at) - Date.parse(a.created_at); });
    MO.notices = list.slice(0, 30);
    const actors = Array.from(new Set(MO.notices.map(function (n) { return n.actor; })));
    await Promise.all(actors.map(function (a) { return fetchProfile(a); }));
    if (generation === accountGeneration) { paintMomentBadge(); renderMomentNotices(); }
  } catch (e) { logErr('momentNotify', e); }
}
let _moSeenT = 0;
async function markMomentsSeen() {
  if (!S.me || !$('tab-moments')?.classList.contains('active')) return;
  const generation = accountGeneration;
  const t = new Date().toISOString();
  try {
    const result = await sb.from('profiles').update({ moments_seen_at: t }).eq('id', S.uid);
    if (result.error) throw result.error;
    if (generation !== accountGeneration) return;
    S.me.moments_seen_at = t; MO.notices = []; saveCache(); paintMomentBadge(); renderMomentNotices();
    const ids = (MO.ats || []).map(function (x) { return x.id; });
    if (ids.length) {
      try { await sb.from('moment_mentions').update({ seen_at: t }).in('id', ids).eq('to_acc', ME()); } catch (e) { logErr('momentAtSeen', e); }
      if (generation === accountGeneration) { MO.ats = []; paintMomentBadge(); renderMomentNotices(); }
    }
  } catch (e) { logErr('momentSeen', e); }
}

/* 选择成员弹窗 */
let pickCb = null, pickSel = new Set();
function openPick(title, items, cb) {
  raiseSheet('pick-sheet', 'pick-backdrop');
  pickCb = cb; pickSel = new Set();
  $('pick-title').textContent = title || '选择成员';
  $('pick-list').innerHTML = (items || []).length
    ? items.map(function (x) { return '<button type="button" class="pick-item" data-acc="' + esc(x.acc) + '"><span class="pk-name">' + esc(x.name || x.acc) + '</span><span class="pk-ck">✓</span></button>'; }).join('')
    : '<div class="grp-empty">没有可选的成员</div>';
  $('pick-ok').textContent = '确定';
  $('pick-backdrop').classList.add('active'); $('pick-sheet').classList.add('active');
}
function closePick() { $('pick-backdrop').classList.remove('active'); $('pick-sheet').classList.remove('active'); pickCb = null; pickSel = new Set(); }
function pickToggle(acc) {
  if (!acc) return;
  if (pickSel.has(acc)) pickSel.delete(acc); else pickSel.add(acc);
  Array.prototype.forEach.call($('pick-list').querySelectorAll('.pick-item'), function (el) { el.classList.toggle('on', pickSel.has(el.getAttribute('data-acc'))); });
  $('pick-ok').textContent = pickSel.size ? '确定（' + pickSel.size + '）' : '确定';
}
/* ================= 多选 ================= */
let selMode = false, selSet = new Set();
function paintMulti() {
  try {
    const bar = $('multi-bar'); if (!bar) return;
    $('multi-count').textContent = '已选 ' + selSet.size + ' 条';
    bar.classList.toggle('active', selMode);
    ['multi-fwd', 'multi-copy', 'multi-del'].forEach(i => { const b = $(i); if (b) b.disabled = selSet.size === 0; });
  } catch (e) {}
}
function startMulti(id) {
  selMode = true; selSet = new Set(); document.body.classList.add('multi');
  if (id) { selSet.add(id); const el = msgElOf(id); if (el) el.classList.add('sel'); }
  paintMulti();
}
function toggleSel(id) {
  if (!id) return;
  const el = msgElOf(id);
  if (selSet.has(id)) { selSet.delete(id); if (el) el.classList.remove('sel'); }
  else { selSet.add(id); if (el) el.classList.add('sel'); }
  paintMulti();
}
function exitMulti() {
  selSet.forEach(function (id) { const el = msgElOf(id); if (el) el.classList.remove('sel'); });
  selSet = new Set(); selMode = false; document.body.classList.remove('multi'); paintMulti();
}
function multiDel() {
  const n = selSet.size; if (!n) return;
  selSet.forEach(function (id) {
    hidden.add(id); removePending(id, { cancelled: true, revoke: true });
    const el = msgElOf(id); if (el) { el.remove(); if (typeof _groupMsgsFn === 'function') try { _groupMsgsFn(); } catch (e) {} }
  });
  saveHidden(); saveOutQueue(); exitMulti();
  if (!$('chat-messages').querySelector('.msg')) chatRender(true);
  notePreview(S.conv); updateChatFailBar(); updateChatPinBar(); sched('list');
  toast('已删除 ' + n + ' 条（仅在你这边）');
}
function multiCopy() {
  const ids = S.msgs.filter(function (m) { return selSet.has(m.id) && m.type === 'text' && !isCtrlMsg(m); }).map(function (m) { return m.id; });
  if (!ids.length) { toast('选中的消息里没有可复制的文字'); return; }
  const txt = ids.map(function (id) { const m = S.msgs.find(function (x) { return x.id === id; }); const _mc = parseMusicMsg(m.body); if (_mc) return _mc.t + (_mc.a ? ' — ' + _mc.a : '') + (m.body.split(SEP)[3] ? '\n' + m.body.split(SEP)[3] : ''); const _pl = parsePollMsg(m.body); if (_pl) return '[投票] ' + _pl.q + '\n' + _pl.o.map((x, i) => (i + 1) + '. ' + x).join('\n'); const _lc = parseLocMsg(m.body); if (_lc) return '[位置] ' + _lc.name + (_lc.addr ? '（' + _lc.addr + '）' : ''); const _wb = parseWebMsg(m.body); if (_wb) return _wb.t + '\n' + _wb.u; const _pn = parsePlanMsg(m.body); if (_pn) return '[共同计划] ' + _pn.t; return parseQ(m.body).text; }).join('\n');
  copyText(txt, function () { toast('已复制 ' + ids.length + ' 条文字'); exitMulti(); });
}
function multiFwd() {
  if (!selSet.size) return;
  const okTypes = { text: 1, image: 1, voice: 1, sticker: 1, video: 1, file: 1 };
  const ids = S.msgs.filter(function (m) {
    return m && selSet.has(m.id) && okTypes[m.type] && !m._st && !isCtrlMsg(m);
  }).map(function (m) { return m.id; });
  if (!ids.length) { toast('撤回的消息、通话记录不能转发'); exitMulti(); return; }
  const items = [];
  items.push({ label: '发给自己（备忘）', fn: function () {
    let sent = 0;
    ids.forEach(function (id) { const m = S.msgs.find(function (x) { return x.id === id; }); if (m) { try { if (forwardTo(m, ME(), true)) sent++; } catch (e) {} } });
    if (sent) { SFX.send(); toast('已转发 ' + sent + ' 条给自己'); } else toast('所选消息暂无法转发');
    exitMulti();
  } });
  S.friends.filter(a => !isBlocked(a)).forEach(function (a) {
    items.push({ label: peerName(a), fn: function () {
      let sent = 0;
      ids.forEach(function (id) { const m = S.msgs.find(function (x) { return x.id === id; }); if (m) { try { if (forwardTo(m, a, true)) sent++; } catch (e) {} } });
      if (sent) { SFX.send(); toast('已转发 ' + sent + ' 条给 ' + peerName(a)); } else toast('所选消息暂无法转发给 ' + peerName(a));
      exitMulti();
    } });
  });
  (GRP.list || []).forEach(function (g) {
    items.push({ label: '群 · ' + g.name, fn: function () {
      let sent = 0;
      ids.forEach(function (id) { const m = S.msgs.find(function (x) { return x.id === id; }); if (m) { try { if (forwardToGroup(m, g.id, true)) sent++; } catch (e) {} } });
      if (sent) { SFX.send(); toast('已转发 ' + sent + ' 条到「' + g.name + '」'); } else toast(groupMuteState(g.id).muted ? '该群当前禁言中，无法转发' : '所选消息暂无法转发到该群');
      exitMulti();
    } });
  });
  items.push({ label: '取消', danger: true, fn: function () { exitMulti(); } });
  openActs('转发给', items);
}
document.addEventListener('click', function (e) {
  if (!selMode) return;
  const el = e.target && e.target.closest ? e.target.closest('.msg') : null;
  if (!el) return;
  e.preventDefault(); e.stopPropagation();
  toggleSel(el.getAttribute('data-id'));
}, true);
/* ================= 主题切换 / 导出聊天记录 ================= */
function applyTheme() {
  const t = LS.get('ch2theme', 'auto');
  try {
    if (t === 'auto') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', t);
    // 系统画的部分（键盘、输入框、网页框底色、状态栏）跟着 App 的主题走，不跟手机系统（index.html 开头也做了一样的事）
    const tc = document.querySelectorAll('meta[name="theme-color"]');
    tc.forEach((m, i) => m.setAttribute('content', t === 'dark' ? '#13121a' : t === 'light' ? '#f7f4ef' : (i ? '#13121a' : '#f7f4ef')));
    const cs = document.querySelector('meta[name="color-scheme"]'); if (cs) cs.setAttribute('content', t === 'auto' ? 'light dark' : t);
    const dark = t === 'dark' || (t === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    if (window.caches && 'serviceWorker' in navigator) {
      caches.open('chatter-shell-v1').then(cache => cache.put(
        new URL('./.chatter-launch-theme', document.baseURI).href,
        new Response(dark ? 'dark' : 'light')
      )).catch(() => {});
    }
    setBtnVal('btn-theme', '主题', t === 'auto' ? '跟随系统' : (t === 'dark' ? '深色' : '浅色'));
  } catch (e) {}
}
function setBtnVal(id, title, val) {
  const b = $(id); if (!b) return;
  const vEl = b.querySelector('.mi-v');
  if (vEl) {
    if (val) vEl.textContent = val;
    else vEl.remove();
    return;
  }
  if (b.querySelector('.mi-ic')) {
    if (val) {
      const span = document.createElement('span');
      span.className = 'mi-v';
      span.textContent = val;
      const arr = b.querySelector('.mi-arr');
      if (arr) b.insertBefore(span, arr); else b.appendChild(span);
    }
    return;
  }
  b.textContent = val ? (title + '：' + val) : title;
}
applyTheme();
window.addEventListener('storage', e => { if (e.key === 'ch2theme' || e.key === null) applyTheme(); });
if (window.matchMedia) {
  const scheme = matchMedia('(prefers-color-scheme: dark)');
  const follow = () => { if (LS.get('ch2theme', 'auto') === 'auto') applyTheme(); };
  if (scheme.addEventListener) scheme.addEventListener('change', follow);
  else if (scheme.addListener) scheme.addListener(follow);
}
/* ================= 清空聊天记录 / 搜索 ================= */
function clearConv(conv) {
  const c = convOf(conv); let t = c ? (Date.parse(c.last_ts || 0) || 0) : 0;
  if (S.conv === conv) S.msgs.forEach(m => { t = Math.max(t, Date.parse(m.created_at) || 0); });
  // 以服务器的“现在”为界：服务器上会话的最后时间有时比消息本身晚一点，只按最后一条消息的时间记，同步后旧的那句话会又冒出来
  t = Math.max(t, now() + skewMs);
  setClr(conv, t);
  if (c) c.unread = 0;
  if (S.conv === conv) { S.hasMore = false; chatRender(true); }
  markReadSoon(conv, true); sched('list'); sched('title'); saveCache(); toast('已清空（仅在你这边，对方不受影响）');
}
function confirmClear(conv, isList) {
  openActs(isList ? '删除这个会话？聊天记录会在你这边清空，对方不受影响，对方再发消息时会重新出现。' : '清空这个聊天的全部记录？只在你这边清空，对方不受影响。', [{ label: isList ? '删除会话' : '清空聊天记录', danger: true, fn: () => clearConv(conv) }, { label: '取消', fn: null }]);
}
let csT = 0, csSeq = 0;
function openSearch() { $('chat-search').classList.add('active'); $('cs-input').value = ''; $('cs-list').innerHTML = '<div class="cs-empty">输入关键字，搜索这个聊天里的文字消息</div>'; setTimeout(() => $('cs-input').focus(), 60); }
function closeSearch() { $('chat-search').classList.remove('active'); $('cs-input').blur(); }
function hl(text, q) {
  const i = text.toLowerCase().indexOf(q.toLowerCase()); if (i < 0) return esc(text.slice(0, 80));
  const a = Math.max(0, i - 14), b = Math.min(text.length, i + q.length + 40);
  return (a > 0 ? '…' : '') + esc(text.slice(a, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, b)) + (b < text.length ? '…' : '');
}
async function runChatSearch(q) {
  q = (q || '').trim(); const seq = ++csSeq, conv = S.conv, generation = chatGeneration;
  if (!q) { $('cs-list').innerHTML = '<div class="cs-empty">输入关键字，搜索这个聊天里的文字消息</div>'; return; }
  $('cs-list').innerHTML = '<div class="cs-empty">搜索中…</div>';
  let rows = [];
  try {
    const pat = '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%';
    const { data, error } = await sb.from('messages').select('id,conv_key,from_acc,to_acc,type,body,created_at').eq('conv_key', conv).eq('type', 'text').ilike('body', pat).order('created_at', { ascending: false }).limit(80);
    if (error) throw error; rows = (data || []).map(rowToMsg);
  } catch (e) { logErr('search-chat', e); rows = S.msgs.filter(m => m.type === 'text'); }
  if (seq !== csSeq || generation !== chatGeneration) return;
  const low = q.toLowerCase();
  const hit = rows.filter(m => !isHidden(m) && !isCtrlMsg(m) && !parseMusicMsg(m.body) && !parsePollMsg(m.body) && !parseLocMsg(m.body) && !parseWebMsg(m.body) && !parsePlanMsg(m.body) && parseQ(m.body).text.toLowerCase().indexOf(low) >= 0).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, 50);
  $('cs-list').innerHTML = hit.length ? hit.map(m => '<div class="cs-item" data-id="' + esc(m.id) + '"><div class="cs-meta">' + esc(m.from_acc === ME() ? '我' : peerName(m.from_acc)) + ' · ' + esc(new Date(m.created_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })) + '</div><div class="cs-text">' + hl(parseQ(m.body).text, q) + '</div></div>').join('') : '<div class="cs-empty">没有找到相关消息</div>';
}
async function gotoMsg(id) {
  closeSearch();
  const generation = chatGeneration;
  const revealInMem = () => {
    if (!msgElOf(id) && S.msgs.some(x => x && x.id === id)) {
      S.renderLimit = Math.max(S.renderLimit || 200, S.msgs.length);
      chatRender(false);
    }
  };
  revealInMem();
  if (!msgElOf(id) && S.hasMore && S.conv) toast('正在定位历史消息…');
  let netErr = false;
  for (let i = 0; generation === chatGeneration && i < 40 && !msgElOf(id) && S.hasMore && S.conv; i++) {
    const st = await loadOlder();
    revealInMem();
    if (msgElOf(id)) break;
    if (st === 'err') { netErr = true; break; }
    if (st === 'end') break;
    if (st === 'busy') { await new Promise(r => setTimeout(r, 150)); }
  }
  if (generation !== chatGeneration) return;
  revealInMem();
  if (msgElOf(id)) jumpTo(id); else toast(netErr ? '网络不好，暂时无法加载更早的消息' : '这条消息太久远，没能定位到');
}

/* ================= 管理已发送的聊天附件 ================= */
const ST_RANGES = [['st-30', 30], ['st-7', 7], ['st-all', 0]];
const ST_NAME = /^((?:\d{12,13}_[a-z0-9]{4,10}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.[a-z0-9]{1,8})(?:\.(?:t|jpg))?$/i;
let storeView = null;
const fmtMB = b => b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(1) + ' MB';
const stBase = name => ST_NAME.exec(name)?.[1] || '';
const stCurrent = view => storeView === view && view.generation === accountGeneration;
function resetStore() {
  storeView = null;
  if ($('store-box')) $('store-box').style.display = 'none';
  if ($('btn-store')) $('btn-store').setAttribute('aria-expanded', 'false');
}
function stProtected(owner) {
  const keep = new Set();
  const prefix = SUPABASE_URL + '/storage/v1/object/public/chat-media/';
  function keepUrl(url) {
    if (typeof url !== 'string' || !url.startsWith(prefix)) return;
    try {
      const key = decodeURIComponent(url.slice(prefix.length).split(/[?#]/)[0]);
      if (key.startsWith(owner + '/')) keep.add(stBase(key.slice(owner.length + 1)));
    } catch (e) { /* 无效链接不指向存储文件 */ }
  }
  (S.stk || []).forEach(sticker => keepUrl(sticker.url));
  S.out.forEach(m => {
    if (m.from_acc !== owner) return;
    if (m._ext) keep.add(m.id + '.' + m._ext);
    keepUrl(m.type === 'file' ? parseFile(m.body)?.u : m.body);
  });
  return keep;
}
function stPick(files, days) {
  if (!days) return files;
  const cutoff = now() - days * 86400000;
  const keep = new Set();
  files.forEach(f => {
    const legacy = /^(\d{12,13})_/.exec(f.name);
    const t = Date.parse(f.created_at || '') || Date.parse(f.updated_at || '') || Number(legacy?.[1]);
    if (!(t > 0 && t < cutoff)) keep.add(stBase(f.name));
  });
  return files.filter(f => !keep.has(stBase(f.name)));
}
function stRender(view) {
  const files = view.files;
  const size = files.reduce((total, file) => total + (Number(file.metadata?.size) || 0), 0);
  const tot = $('store-total');
  if (S.stUsed != null) {
    const r = Math.min(1, S.stUsed / ST_QUOTA);
    tot.style.display = '';
    tot.innerHTML = '<div class="st-tl">项目存储已用 ' + fmtDec(S.stUsed) + '</div><div class="st-bar' + (r >= 0.9 ? ' warn' : '') + '"><i style="width:' + Math.max(1, Math.round(r * 100)) + '%"></i></div>';
  }
  const count = files.length;
  $('store-info').textContent = count
    ? '可管理 ' + count + ' 个聊天附件文件（含缩略图和封面），约 ' + fmtMB(size) + '。删除后，所有聊天里引用同一附件的人都将无法再打开它。'
    : '暂无可清理的聊天附件。';
  ST_RANGES.forEach(([id, days]) => {
    const n = stPick(files, days).length, button = $(id);
    button.disabled = !n;
    button.textContent = (days ? '删除 ' + days + ' 天前' : '删除全部可清理附件') + (n ? '（' + n + '）' : '');
  });
}
async function loadStore() {
  if (!sb || !ME()) return;
  $('store-box').style.display = 'block';
  if (storeView?.deleting) return;
  const view = { owner: ME(), generation: accountGeneration, files: null, deleting: false };
  storeView = view;
  $('store-info').textContent = '正在读取已发送附件…';
  $('store-total').style.display = 'none';
  ST_RANGES.forEach(([id]) => { $(id).disabled = true; });
  checkStorage(true).then(() => { if (stCurrent(view) && view.files && !view.deleting) stRender(view); });
  try {
    if (S.v6 !== false && !await loadStickers(true)) throw new Error('读取表情列表失败');
    const files = new Map(), storage = sb.storage.from('chat-media');
    for (let offset = 0; stCurrent(view); offset += 100) {
      const { data, error } = await storage.list(view.owner, { limit: 100, offset, sortBy: { column: 'name', order: 'asc' } });
      if (!stCurrent(view)) return;
      if (error || !Array.isArray(data)) throw error || new Error('附件列表无效');
      data.forEach(f => { if (f?.name && f.id !== null && stBase(f.name)) files.set(f.name, f); });
      if (data.length < 100) break;
    }
    if (!stCurrent(view)) return;
    const keep = stProtected(view.owner);
    view.files = Array.from(files.values()).filter(f => !keep.has(stBase(f.name)));
    stRender(view);
  } catch (e) {
    if (!stCurrent(view)) return;
    logErr('store', e);
    $('store-info').textContent = '暂时读不到可清理的附件，请稍后收起再打开。';
  }
}
function stClean(days) {
  const view = storeView;
  if (!view?.files || view.deleting || !stCurrent(view)) return;
  const list = stPick(view.files, days);
  if (!list.length) return;
  openActs('删除 ' + list.length + ' 个附件文件？\n从服务器删除后，双方的聊天记录将无法重新下载这些附件。已经下载的副本可能保留。此操作无法撤销。', [
    { label: '取消', fn: null },
    { label: '删除 ' + list.length + ' 个附件文件', danger: true, fn: () => stDelete(view, list) }
  ]);
}
async function stDelete(view, list) {
  if (!stCurrent(view) || view.deleting) return;
  view.deleting = true;
  ST_RANGES.forEach(([id]) => { $(id).disabled = true; });
  $('store-info').textContent = '正在核对这批附件…';
  let done = 0, skipped = 0, unconfirmed = 0;
  try {
    if (S.v6 !== false && !await loadStickers(true)) {
      if (stCurrent(view)) toast('暂时无法核对正在使用的表情，请稍后再试');
      return;
    }
    const storage = sb.storage.from('chat-media');
    for (let i = 0; i < list.length && stCurrent(view); i += 50) {
      const batch = list.slice(i, i + 50), keep = stProtected(view.owner);
      const keys = batch.filter(f => !keep.has(stBase(f.name))).map(f => view.owner + '/' + f.name);
      skipped += batch.length - keys.length;
      if (!keys.length) continue;
      try {
        const { data, error } = await storage.remove(keys);
        if (!stCurrent(view)) return;
        if (error) throw error;
        const count = Array.isArray(data) ? Math.min(data.length, keys.length) : 0;
        done += count; unconfirmed += keys.length - count;
      } catch (e) { logErr('store-rm', e); unconfirmed += keys.length; }
      if (stCurrent(view)) $('store-info').textContent = '已处理 ' + Math.min(i + 50, list.length) + ' / ' + list.length + ' 个附件文件…';
    }
    if (stCurrent(view)) {
      toast('已删除 ' + done + ' 个附件文件' + (skipped ? '，跳过 ' + skipped + ' 个正在使用的文件' : '')
        + (unconfirmed ? '，' + unconfirmed + ' 个未确认，已重新读取列表' : ''));
    }
  } finally {
    if (stCurrent(view)) {
      storeView = null;
      if ($('store-box').style.display === 'block') loadStore();
    }
  }
}

/* ================= 表情包 / 视频 / 文件 / 保存到手机 / 转发 ================= */
const NEED_V6 = '当前服务暂未开通表情包、视频和文件功能，请联系管理员升级';
const MB = 1048576, FILE_MAX = 50 * MB, OLD_MAX = 20 * MB, STK_MAX = 10 * MB, STK_LIMIT = 500;
const fileMax = () => S.v6 === false ? OLD_MAX : FILE_MAX;
const isStoreUrl = u => typeof u === 'string' && u.length <= 500 && u.indexOf(SUPABASE_URL + '/storage/v1/object/public/chat-media/') === 0;
const fmtSize = b => b >= MB ? (b / MB).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const cpSlice = (s, n) => Array.from(String(s || '')).slice(0, n).join('');   // 按字数截断（和数据库的 left() 一致）
function parseFile(body) {
  try {
    const j = JSON.parse(body);
    if (!j || typeof j !== 'object' || typeof j.u !== 'string' || !j.u) return null;
    if (!isStoreUrl(j.u) && j.u.indexOf('blob:') !== 0) return null;
    return { u: j.u, n: cpSlice(typeof j.n === 'string' && j.n ? j.n : '文件', 120), s: Math.max(0, +j.s || 0) };
  } catch (e) { return null; }
}
const extOfName = n => { const m = /\.([a-z0-9]{1,8})$/i.exec(String(n || '')); return m ? m[1].toLowerCase() : ''; };
const extOfUrl = u => { const m = /\.([a-z0-9]{1,8})(?:[?#]|$)/i.exec(String(u || '').split('/').pop() || ''); return m ? m[1].toLowerCase() : ''; };
const extOfType = (t, d) => { const s = String(t || '').split('/')[1] || ''; return ({ jpeg: 'jpg', 'svg+xml': 'svg', quicktime: 'mov', 'x-m4v': 'm4v', 'x-matroska': 'mkv' })[s] || (/^[a-z0-9]{1,5}$/i.test(s) ? s.toLowerCase() : d); };

/* ---- 表情数据：emoji + 中文关键词（用于搜索和联想） ---- */
const EMO_SRC = [
  ['笑脸', '😀 笑 开心 哈哈|😃 笑 开心 高兴|😄 笑 开心 哈哈哈|😁 嘿嘿 笑 呲牙|😆 哈哈 大笑 乐|😅 尴尬 汗 苦笑|🤣 笑死 笑哭 哈哈哈 打滚|😂 笑哭 笑死 哈哈 破涕为笑|🙂 微笑 呵呵 嗯|🙃 倒脸 无奈 调皮|😉 眨眼 调皮|😊 害羞 开心 微笑|😇 天使 乖 无辜|🥰 喜欢 爱 幸福|😍 花痴 喜欢 爱|🤩 星星眼 崇拜 哇 厉害|😘 亲亲 么么哒 飞吻|😗 亲 啵|😚 亲亲 害羞|😋 好吃 馋 美味|😛 吐舌 调皮|😜 调皮 吐舌 眨眼|🤪 疯 搞怪 傻|😝 调皮 略略略|🤑 钱 发财 财迷|🤗 抱抱 拥抱 抱|🤭 偷笑 捂嘴 嘻嘻|🤫 嘘 安静 保密|🤔 想 思考 疑问|🤐 闭嘴 不说|🤨 怀疑 疑惑 挑眉|😐 无语 面无表情|😑 无语 呵呵 无奈|😶 无言 沉默|😏 得意 坏笑 哼|😒 不爽 嫌弃|🙄 白眼 无语 翻白眼|😬 尴尬 龇牙|😌 放松 欣慰 满足|😔 失落 难过 沮丧|😪 困 瞌睡|🤤 流口水 馋 想吃|😴 睡觉 困 晚安 睡了|😷 口罩 生病 感冒|🤒 发烧 生病|🤕 受伤 疼|🤢 恶心 想吐|🤮 吐 恶心|🤧 打喷嚏 感冒|🥵 热 好热|🥶 冷 好冷|🥴 晕 醉 迷糊|😵 晕 头晕|🤯 炸裂 震惊 崩溃|🤠 牛仔 帅|🥳 庆祝 派对 生日 耶|😎 酷 帅 墨镜 得意|🤓 学霸 书呆子 眼镜|🧐 观察 研究|😕 困惑 疑惑 不解|😟 担心 忧虑|🙁 不开心 难过|😮 哇 惊讶|😯 惊讶 哦|😲 震惊 惊讶 吃惊|😳 脸红 害羞 尴尬 啊这|🥺 可怜 委屈 求求 拜托|🥹 感动 忍泪 委屈|🥲 含泪微笑 苦笑|😨 害怕 吓|😰 冷汗 紧张 焦虑|😥 失望 唉|😢 哭 难过 伤心|😭 大哭 哭 伤心 呜呜|😱 惊恐 吓死 尖叫 震惊|😖 纠结 难受|😣 忍 坚持 难受|😞 失望 失落|😓 汗 累|😩 累 疲惫 崩溃|😫 累死 好累|🥱 打哈欠 困 无聊|😤 生气 哼 气|😡 生气 愤怒 气死|😠 生气 怒|🤬 骂人 暴怒|😈 坏 恶魔 坏笑|💀 骷髅 死了 笑死|💩 便便 屎|🤡 小丑|👻 鬼 幽灵 吓|👽 外星人|🤖 机器人|😺 猫 笑|😹 猫 笑哭|😻 猫 喜欢 花痴|🙈 不看 害羞 捂眼 猴子|🙉 不听 猴子|🙊 不说 捂嘴 猴子|🫠 融化 无语|🫡 敬礼 收到 遵命|🫣 偷看 害羞|🫢 捂嘴 惊讶'],
  ['手势', '👍 赞 好 棒 点赞 可以 好的|👎 差 踩 不行|👌 好的 ok 可以 没问题 收到|✌️ 耶 胜利 剪刀手|🤞 好运 祈祷|🤟 爱你|🤘 摇滚|🤙 打电话 联系|👈 左|👉 右 你|👆 上|👇 下|☝️ 一 注意|✋ 停 举手|🖐️ 手掌 五|👋 你好 拜拜 再见 嗨 挥手|👏 鼓掌 厉害 棒 拍手|🙌 欢呼 万岁 太好了|👐 张开手|🤲 捧|🙏 谢谢 拜托 求 祈祷 感谢|🤝 握手 合作 成交|💪 加油 厉害 强壮 努力|✍️ 写 记录|💅 美甲 优雅|👀 看 偷看 围观 眼睛|🫶 比心 爱你|🫰 比心'],
  ['爱心', '❤️ 爱心 爱 红心 喜欢|🧡 橙心|💛 黄心|💚 绿心|💙 蓝心|💜 紫心|🖤 黑心|🤍 白心|🤎 棕心|💔 心碎 伤心 失恋|❣️ 爱|💕 爱心 喜欢|💞 爱心|💓 心跳|💗 心动|💖 闪亮爱心|💘 一箭穿心 丘比特|💝 礼物 爱心|💋 吻 亲 红唇|💯 一百分 满分 完美'],
  ['动物和自然', '🐶 狗 小狗 汪|🐱 猫 小猫 喵|🐭 老鼠|🐹 仓鼠|🐰 兔子 兔|🦊 狐狸|🐻 熊|🐼 熊猫 国宝|🐨 考拉|🐯 老虎 虎|🦁 狮子|🐮 牛 奶牛|🐷 猪 小猪|🐸 青蛙 蛙|🐵 猴子|🐔 鸡|🐧 企鹅|🐦 鸟|🐤 小鸡|🦆 鸭子 鸭|🦉 猫头鹰|🐺 狼|🐴 马|🦄 独角兽|🐝 蜜蜂|🦋 蝴蝶|🐌 蜗牛 慢|🐢 乌龟 慢|🐍 蛇|🐙 章鱼|🐟 鱼 摸鱼|🐠 热带鱼|🐳 鲸鱼|🐬 海豚|🦈 鲨鱼|🐊 鳄鱼|🦖 恐龙|🐉 龙|🐾 爪印 脚印|🌹 玫瑰 花|🌸 樱花 花|🌻 向日葵|🌷 郁金香|🍀 四叶草 幸运|🌲 树|🌈 彩虹|☀️ 太阳 晴天 早安|🌙 月亮 晚安|⭐ 星星|✨ 闪亮 闪闪|⚡ 闪电|🔥 火 厉害 火爆|❄️ 雪 冷|☁️ 云|🌧️ 下雨 雨|☔ 雨伞 下雨|🌊 浪 海'],
  ['吃喝', '🍎 苹果|🍊 橘子|🍋 柠檬 酸|🍉 西瓜 吃瓜|🍇 葡萄|🍓 草莓|🍑 桃子|🍒 樱桃|🥭 芒果|🍍 菠萝|🥝 猕猴桃|🍌 香蕉|🍅 番茄 西红柿|🥑 牛油果|🌽 玉米|🌶️ 辣椒 辣|🍞 面包|🥐 可颂|🧀 奶酪|🍳 煎蛋 做饭|🍔 汉堡 饿了|🍟 薯条|🍕 披萨|🌭 热狗|🍜 面 拉面 吃面|🍝 意面|🍚 米饭 吃饭 饭|🍛 咖喱|🍣 寿司|🍱 便当|🥟 饺子|🍤 炸虾|🍙 饭团|🍦 冰淇淋|🍰 蛋糕|🎂 生日蛋糕 生日 生日快乐|🍫 巧克力|🍬 糖 糖果|🍭 棒棒糖|🍩 甜甜圈|🍪 饼干|🍿 爆米花 看戏|🥤 饮料|🧋 奶茶 珍珠奶茶|☕ 咖啡|🍵 茶|🍺 啤酒 喝酒|🍻 干杯 喝酒 碰杯|🥂 干杯 庆祝 香槟|🍷 红酒'],
  ['生活', '🎉 庆祝 恭喜 撒花 耶|🎊 彩球 庆祝|🎈 气球|🎁 礼物|🏆 奖杯 冠军 第一|🥇 金牌 第一|⚽ 足球|🏀 篮球|🎮 游戏 打游戏|🎵 音乐|🎶 音乐 唱歌|🎤 唱歌 麦克风|🎧 耳机 听歌|📷 拍照 相机|📱 手机|💻 电脑 工作 上班|⌚ 手表 时间|⏰ 闹钟 起床|⏳ 等待 稍等|📚 书 学习 看书|✏️ 笔 写|💡 灯泡 主意 想法 灵感|💰 钱 发财|💸 花钱|🧧 红包|🏠 家 回家|🚗 车 开车 出发|🚌 公交|🚇 地铁|✈️ 飞机 出差 旅行|🚀 火箭 冲 起飞|🏃 跑 跑步 马上到|🚶 走路|🛏️ 睡觉 床|🛁 洗澡|💤 睡觉 困|💬 聊天 说话|💭 想 想法|📣 喇叭 打call 通知|🔔 铃 提醒|🎯 目标|🧸 玩具熊|🎀 蝴蝶结|👑 皇冠 王|💎 钻石'],
  ['符号', '✅ 对 好的 完成 收到|❌ 错 不行 不|❓ 问号 疑问 什么|❗ 感叹号 注意|⚠️ 警告 注意|💢 生气 怒|💥 爆炸 砰|🆗 ok 好的|🆒 酷|🆘 救命 求救|🌟 星星 闪亮|⭕ 圈 对|➕ 加']
];
const EMOJI = [];
const _emoSeen = new Map();
EMO_SRC.forEach(([c, s]) => s.split('|').forEach(x => { const p = x.trim().split(/\s+/); if (!p[0]) return; const prev = _emoSeen.get(p[0]); if (prev) { p.slice(1).forEach(w => { if (!prev.k.includes(w)) prev.k.push(w); }); return; } const item = { e: p[0], k: p.slice(1), c }; _emoSeen.set(p[0], item); EMOJI.push(item); }));
const BIG = Array.from(new Set('😂 🤣 😭 🥺 😢 😍 🥰 😘 😎 🤔 😏 🙄 😤 😡 😱 🤯 😴 🥱 😋 🤤 😳 😅 👌 🙈 🤗 🤭 🤫 😇 🤡 💩 👍 👌 🙏 👏 💪 🎉 🔥 💯 ❤️ 💔 🐶 🐱 🐷 🌹 🧋 🎂'.split(' ')));
/* 文字贴纸：自己画的（不用别人的图），发出去只占几个字节 */
const PAL = { pink: ['#ff8fb4', '#ff3d77'], violet: ['#a594ff', '#6c5ce7'], orange: ['#ffb46b', '#ff6f3c'], teal: ['#4fd8cf', '#159e98'], blue: ['#6cc0ff', '#3a74f5'], green: ['#86dc6e', '#2fa84a'], yellow: ['#ffe27a', '#ffb31f', 1], red: ['#ff7f7f', '#e3364a'], grey: ['#a9b0c2', '#69728a'] };
const TSTK = [
  ['ok', '收到', '👌', 'green', '收到 好的 ok 知道了'], ['hd', '好的', '👍', 'blue', '好的 好 行 可以 ok'], ['wa', '晚安', '🌙', 'violet', '晚安 睡觉 睡了'],
  ['za', '早安', '☀️', 'orange', '早安 早上好 早'], ['zm', '在吗', '👀', 'teal', '在吗 在不在 人呢'], ['hh', '哈哈哈', '😂', 'yellow', '哈哈哈 哈哈 笑死 好笑'],
  ['xx', '谢谢', '🙏', 'pink', '谢谢 感谢 谢了 多谢'], ['xk', '辛苦了', '💪', 'orange', '辛苦了 辛苦 累'], ['jy', '加油', '🔥', 'red', '加油 冲 努力'],
  ['an', '爱你', '❤️', 'pink', '爱你 爱 喜欢你'], ['bb', '抱抱', '🤗', 'orange', '抱抱 拥抱 抱'], ['xn', '想你', '🥺', 'violet', '想你 想 思念'],
  ['sq', '生气', '😤', 'red', '生气 哼 气死 怒'], ['wq', '委屈', '😢', 'blue', '委屈 呜呜 难过'], ['wy', '无语', '😑', 'grey', '无语 呵呵 服了'],
  ['zj', '震惊', '😱', 'teal', '震惊 吓 天哪'], ['hy', '好耶', '🎉', 'yellow', '好耶 耶 太好了 庆祝'], ['cy', '冲鸭', '🚀', 'blue', '冲鸭 冲 出发 加油'],
  ['sd', '稍等', '⏳', 'grey', '稍等 等等 等一下 等我'], ['md', '马上到', '🏃', 'green', '马上到 马上 快到了 在路上'], ['cl', '吃了吗', '🍚', 'orange', '吃了吗 吃饭 饭'],
  ['xb', '下班啦', '🎈', 'teal', '下班啦 下班 下班了 放学'], ['dq', '对不起', '🙇', 'violet', '对不起 抱歉 不好意思'], ['mw', '没问题', '👌', 'green', '没问题 可以 ok 行'],
  ['lh', '厉害', '👏', 'orange', '厉害 牛 太强了 棒'], ['kl', '哭了', '😭', 'blue', '哭了 哭 呜呜 伤心'], ['ee', '嗯嗯', '🙂', 'teal', '嗯嗯 嗯 好'],
  ['by', '拜拜', '👋', 'pink', '拜拜 再见 拜'], ['dc', '打call', '📣', 'violet', '打call 支持 应援'], ['kx', '开心', '😊', 'yellow', '开心 高兴 快乐'],
  ['my', '摸鱼', '🐟', 'teal', '摸鱼 划水 偷懒'], ['kn', '好困', '🥱', 'grey', '好困 困 困了'], ['el', '饿了', '🍔', 'orange', '饿了 饿 想吃'],
  ['sr', '生日快乐', '🎂', 'pink', '生日快乐 生日 祝福'], ['gx', '恭喜', '🧧', 'red', '恭喜 恭喜发财 祝贺'], ['hk', '好看', '😍', 'pink', '好看 漂亮 美 帅'],
  ['ns', '你说得对', '👌', 'blue', '你说得对 对 是的 有道理'], ['bx', '不想上班', '😩', 'grey', '不想上班 上班 累'], ['dd', '等等我', '🐢', 'green', '等等我 等我 慢'],
  ['tn', '太难了', '🤯', 'violet', '太难了 难 崩溃']
];
const TMAP = {}; TSTK.forEach((t, i) => { t.i = i; TMAP[t[0]] = t; });
const validStk = b => typeof b === 'string' && (/^e:[^\s]{1,16}$/u.test(b) || (/^t:[a-z0-9]{1,8}$/.test(b) && !!TMAP[b.slice(2)]) || isStoreUrl(b));
function tstkHTML(t, small) {
  const c = PAL[t[3]] || PAL.violet;
  return '<span class="tstk' + (small ? ' sm' : '') + (c[2] ? ' dk' : '') + (Array.from(t[1]).length >= 4 ? ' l4' : '') + '" style="--c1:' + c[0] + ';--c2:' + c[1] + ';--r:' + (t.i % 2 ? '3deg' : '-4deg') + '"><i>' + t[2] + '</i><b>' + esc(t[1]) + '</b></span>';
}
function stkInner(body, small) {
  body = String(body || '');
  if (body.indexOf('e:') === 0) return '<span class="emo">' + esc(body.slice(2, 20)) + '</span>';
  if (body.indexOf('t:') === 0) { const t = TMAP[body.slice(2)]; return t ? tstkHTML(t, small) : '<span class="emo">🙂</span>'; }
  if (isStoreUrl(body) || body.indexOf('blob:') === 0) return '<img src="' + esc(disp(body)) + '" alt="" decoding="async"' + (small ? ' loading="lazy"' : '') + '>';
  return '<span class="stk-bad">[表情]</span>';
}

/* ---- 后端版本：setup-v6.sql 有没有运行过 ---- */
let schemaAt = 0;
async function checkSchema(force) {
  if (!sb || !S.me || S.v8 === true || (!force && now() - schemaAt < (S.v6 === false || S.v7 === false || S.v8 === false ? 5000 : 30000))) return;   // 还没运行 SQL 时 5 秒内可以再查（运行完回来马上能用）
  schemaAt = now();
  const was7 = S.v7, was8 = S.v8;
  try {
    const { data, error } = await sb.rpc('chatter_schema');
    if (error) { if (isMissingFn(error)) { S.v6 = false; S.v7 = false; S.v8 = false; } else logErr('schema', error); }
    else { S.v6 = (+data || 0) >= 6; S.v7 = (+data || 0) >= 7; S.v8 = (+data || 0) >= 8; }
  } catch (e) { logErr('schema', e); }
  if (S.v7 && was7 !== true) { loadRemarks(); checkStorage(true); }
  if (S.v8 && was8 !== true) { pushSync(); paintPush(); }
  if ($('emoji-panel').classList.contains('active')) { renderEp(); if (S.v6) loadStickers(true); }   // 表情列表等打开面板时再读，省流量
}

/* ---- 我的表情（存在数据库 stickers 表，文件在自己的文件夹 sticker_ 开头） ---- */
let stkLoading = null, stkOk = false;
const stkKey = () => 'ch2stk:' + (S.uid || ''), recKey = () => 'ch2stkr:' + (S.uid || '');
function stkSave() { LS.set(stkKey(), S.stk || []); }
async function loadStickers(force) {
  if (!sb || !S.me || S.v6 === false) return false;
  if (!force && stkOk && S.stkAt && now() - S.stkAt < 60000) return true;
  const generation = accountGeneration;
  if (stkLoading?.generation === generation) return stkLoading.promise;
  const request = { generation, promise: null };
  stkLoading = request;
  request.promise = (async () => {
    try {
      const { data, error } = await sb.from('stickers').select('id,url,kw,created_at').eq('owner_acc', ME()).order('created_at', { ascending: false }).limit(STK_LIMIT);
      if (generation !== accountGeneration) return false;
      if (error) { if (isMissingFn(error)) S.v6 = false; else logErr('stk', error); return false; }
      S.stk = data || []; S.stkAt = now(); stkOk = true; stkSave();
      if ($('emoji-panel').classList.contains('active')) renderEp();
      return true;
    } catch (e) { logErr('stk', e); return false; }
  })().finally(() => { if (stkLoading === request) stkLoading = null; });
  return request.promise;
}
function recentList() { return (LS.get(recKey(), []) || []).filter(validStk); }
function pushRecent(b) { const r = recentList().filter(x => x !== b); r.unshift(b); LS.set(recKey(), r.slice(0, 16)); }
function dropRecent(b) { LS.set(recKey(), recentList().filter(x => x !== b)); }

async function addStickerBlob(blob, kw) {
  if (S.v6 === false) throw new Error(NEED_V6);
  if ((S.stk || []).length >= STK_LIMIT) throw new Error('“我的表情”最多 ' + STK_LIMIT + ' 个，先删掉一些再加');
  const gen = accountGeneration;
  const ct = blob.type || 'image/png';
  const url = await upload(blob, extOfType(ct, 'png'), ct, 'sticker_');
  if (gen !== accountGeneration) throw new Error('账号已切换');
  try { return await insertSticker(url, kw, gen); }
  catch (e) {   // 记录没存上：把刚传的文件删掉，免得白占空间
    try { if (gen === accountGeneration) { const m = /\/chat-media\/([^?#]+)/.exec(url); if (m) sb.storage.from('chat-media').remove([decodeURIComponent(m[1])]); } } catch (x) {}
    throw e;
  }
}
async function insertSticker(url, kw, expectedGen) {
  const gen = expectedGen == null ? accountGeneration : expectedGen, owner = ME();
  if (gen !== accountGeneration || !owner) throw new Error('账号已切换');
  const { data, error } = await sb.from('stickers').insert({ owner_acc: owner, url, kw: cpSlice((kw || '').trim(), 60) }).select('id,url,kw,created_at').single();
  if (gen !== accountGeneration) throw new Error('账号已切换');
  if (error) { if (isMissingFn(error)) S.v6 = false; throw error; }
  S.stk = [data].concat(S.stk || []); stkSave(); return data;
}
async function addStickerFiles(files) {
  const gen = accountGeneration;
  const list = Array.from(files || []).filter(f => isImageFile(f));
  if (!list.length) { if (files && files.length) toast('请选择图片（GIF 动图也可以）'); return; }
  let ok = 0, big = 0, fail = 0, err = '';
  toast('正在添加 ' + list.length + ' 个表情…');
  for (const f of list) {
    if (gen !== accountGeneration) return;
    if (f.size > STK_MAX) { big++; continue; }
    try { await addStickerBlob(f, ''); if (gen !== accountGeneration) return; ok++; renderEp(); }
    catch (e) { if (gen !== accountGeneration) return; fail++; err = (e && e.message) || ''; logErr('stk-add', e); if (S.v6 === false || /最多/.test(err)) break; }
  }
  if (gen !== accountGeneration) return;
  renderEp();
  toast((ok ? '已添加 ' + ok + ' 个表情（原图），长按可以设置搜索关键词' : '没有添加成功') + (big ? '；' + big + ' 个超过 10MB 已跳过' : '') + (fail ? '；' + fail + ' 个失败' + (err ? '：' + err : '') : ''));
}
async function addToStickers(m) {
  if (S.v6 === false) { toast(NEED_V6); return; }
  const gen = accountGeneration, meAcc = ME();
  const url = m.body;
  if (m.type === 'sticker' && !isStoreUrl(url)) { toast('这是表情库里的表情，在“表情库”里就能找到'); return; }
  if (!isStoreUrl(url)) { toast('这条消息还没发送完成'); return; }
  if (!stkOk) await loadStickers(true);
  if (gen !== accountGeneration) return;
  if ((S.stk || []).some(s => s.url === url)) { toast('已经在“我的表情”里了'); return; }
  try {
    toast('正在添加到表情…');
    if (url.indexOf('/chat-media/' + meAcc + '/') > 0) await insertSticker(url, '', gen);   // 自己发的图：直接用同一个文件，不重复占空间
    else {                                                                          // 对方发的图：复制一份到自己文件夹，对方清理空间也不影响
      const r = await fetch(disp(url)); if (gen !== accountGeneration) return;
      if (!r.ok) throw new Error('图片读取失败（HTTP ' + r.status + '）');
      const b = await r.blob(); if (gen !== accountGeneration) return;
      if (!/^image\//.test(b.type || '')) throw new Error('这个文件不是图片');
      if (b.size > STK_MAX) throw new Error('图片超过 10MB，不能做表情');
      await addStickerBlob(b, '');
    }
    if (gen !== accountGeneration) return;
    renderEp(); toast('已添加到“我的表情”，长按可以设置搜索关键词');
  } catch (e) { if (gen !== accountGeneration) return; logErr('stk-from', e); toast('添加失败：' + ((e && e.message) || '请重试')); }
}
function stkActs(id) {
  const s = (S.stk || []).find(x => x.id === id); if (!s) return;
  openActs('我的表情' + (s.kw ? '\n搜索关键词：' + s.kw : '\n还没有搜索关键词'), [
    { label: s.kw ? '修改搜索关键词' : '设置搜索关键词', fn: () => setTimeout(() => editStkKw(s), 50) },
    { label: '移到最前面', fn: () => stkTop(s) },
    { label: '删除这个表情', danger: true, fn: () => stkDel(s) },
    { label: '取消', fn: null }]);
}
function editStkKw(s) {
  const gen = accountGeneration;
  openForm('搜索关键词（多个用空格隔开）', [{ ph: '比如：猫 可爱 摸头', val: s.kw || '', max: 60 }], async ([v]) => {
    if (gen !== accountGeneration) return null;
    v = cpSlice(String(v || '').replace(/\s+/g, ' ').trim(), 60);
    if (v === (s.kw || '')) return null;
    const { data, error } = await sb.from('stickers').update({ kw: v }).eq('id', s.id).select('id');
    if (gen !== accountGeneration) return null;
    if (error || !data || !data.length) return '保存失败：' + ((error && error.message) || '没有权限');
    s.kw = v; stkSave(); renderEp(); toast(v ? '关键词已保存，搜索“' + v.split(' ')[0] + '”就能找到' : '关键词已清除'); return null;
  }, '保存');
}
async function stkTop(s) {
  const gen = accountGeneration;
  const t = new Date().toISOString();
  const { data, error } = await sb.from('stickers').update({ created_at: t }).eq('id', s.id).select('id');
  if (gen !== accountGeneration) return;
  if (error || !data || !data.length) { toast('操作失败，请重试'); return; }
  s.created_at = t; S.stk = [s].concat(S.stk.filter(x => x.id !== s.id)); stkSave(); renderEp();
}
let stkManage = false, stkSel = new Set();
async function stkDelSel() {
  const gen = accountGeneration;
  const ids = Array.from(stkSel); if (!ids.length) { toast('先选几个表情'); return; }
  let n = 0;
  for (const id of ids) {
    if (gen !== accountGeneration) return;
    const s = (S.stk || []).find(x => x.id === id); if (!s) continue;
    const { data, error } = await sb.from('stickers').delete().eq('id', id).select('id');
    if (gen !== accountGeneration) return;
    if (error || !data || !data.length) continue;
    S.stk = S.stk.filter(x => x.id !== id); dropRecent(s.url); n++;
  }
  if (gen !== accountGeneration) return;
  stkSave(); stkSel.clear(); stkManage = false; renderEp();
  toast(n ? '已删除 ' + n + ' 个表情' : '删除失败，请重试');
}
async function stkDel(s) {
  const gen = accountGeneration;
  const { data, error } = await sb.from('stickers').delete().eq('id', s.id).select('id');
  if (gen !== accountGeneration) return;
  if (error || !data || !data.length) { toast('删除失败，请重试'); return; }
  S.stk = S.stk.filter(x => x.id !== s.id); stkSave(); dropRecent(s.url); renderEp();
  // 文件不删：已经发出去的这个表情在聊天记录里还要能看到。以后在“存储空间”里按时间清理时会一起清掉。
  toast('已从“我的表情”删除（已经发出的不受影响）');
}

/* ---- 表情面板 ---- */
let epTabNow = 'emoji';
function epItem(b) { return '<div class="stk-it' + (b.indexOf('e:') === 0 ? ' e' : '') + '" data-b="' + esc(b) + '">' + stkInner(b, true) + '</div>'; }
function epNeed() { return '<div class="ep-empty">' + NEED_V6 + '<br><small>（开通前文字、图片和语音均可正常发送）</small></div>'; }
function renderEp() {
  const q = $('ep-search').value.trim();
  $('emoji-panel').classList.toggle('finding', !!q);
  document.querySelectorAll('#emoji-panel .ep-tabs button').forEach(b => b.classList.toggle('on', b.dataset.ep === epTabNow));
  ['emoji', 'lib', 'mine', 'find'].forEach(k => $('ep-' + k).classList.toggle('on', q ? k === 'find' : k === epTabNow));
  if (q) { $('ep-find').innerHTML = renderFind(q); return; }
  if (epTabNow === 'emoji') {
    const el = $('ep-emoji'); if (el.dataset.full) return;
    let cat = '', h = '';
    EMOJI.forEach(x => { if (x.c !== cat) { cat = x.c; h += '<div class="ep-cat">' + esc(cat) + '</div>'; } h += '<span data-e="' + esc(x.e) + '">' + x.e + '</span>'; });
    el.innerHTML = h; el.dataset.full = '1'; return;
  }
  if (S.v6 === false) { $('ep-' + epTabNow).innerHTML = epNeed(); return; }
  if (epTabNow === 'lib') {
    const rec = recentList();
    $('ep-lib').innerHTML = (rec.length ? '<div class="ep-cat">最近使用</div>' + rec.map(epItem).join('') : '') +
      '<div class="ep-cat">文字贴纸</div>' + TSTK.map(t => epItem('t:' + t[0])).join('') +
      '<div class="ep-cat">大表情</div>' + BIG.map(e => epItem('e:' + e)).join('');
    return;
  }
  const list = S.stk || [];
  if (!S.stk && !stkOk) { $('ep-mine').innerHTML = '<div class="ep-empty">加载中…</div>'; return; }
  if (stkManage) {
    $('ep-mine').innerHTML = '<div class="ep-cat">已选 ' + stkSel.size + ' / ' + list.length +
      '　<button id="stk-all" class="ep-mini" type="button">全选</button>' +
      '<button id="stk-del-sel" class="ep-mini danger" type="button">删除</button>' +
      '<button id="stk-done" class="ep-mini" type="button">完成</button></div>' +
      list.map(s => '<div class="stk-m' + (stkSel.has(s.id) ? ' sel' : '') + '" data-b="' + esc(s.url) + '" data-sid="' + esc(s.id) + '"><img src="' + esc(disp(s.url)) + '" alt="" loading="lazy" decoding="async"></div>').join('') +
      (list.length ? '' : '<div class="ep-empty">还没有表情</div>');
    return;
  }
  $('ep-mine').innerHTML = '<div class="ep-cat">我的表情 ' + list.length + ' / ' + STK_LIMIT + '　点一下发送，长按可设关键词或删除　<button id="stk-mg" class="ep-mini" type="button">管理</button></div>' +
    '<div class="stk-add" role="button" aria-label="添加表情">＋</div>' +
    list.map(s => '<div class="stk-m" data-b="' + esc(s.url) + '" data-sid="' + esc(s.id) + '"><img src="' + esc(disp(s.url)) + '" alt="" loading="lazy" decoding="async"></div>').join('') +
    (list.length ? '' : '<div class="ep-empty">点 ＋ 从相册选图片做成表情（原图不压缩，GIF 动图也行）<br>聊天里长按对方的图片，也能“添加到表情”</div>');
}
function kwMatch(words, q) { return words.some(w => w.toLowerCase().indexOf(q) >= 0); }
function findStk(q, exact) {
  q = q.trim().toLowerCase(); if (!q) return { mine: [], txt: [], emo: [] };
  const hit = ws => exact ? ws.some(w => { w = w.toLowerCase(); return w === q || (q.length >= 2 && w.indexOf(q) === 0); }) : kwMatch(ws, q);
  const mine = (S.stk || []).filter(s => s.kw && hit(s.kw.split(' '))).map(s => s.url);
  const txt = TSTK.filter(t => hit([t[1]].concat(t[4].split(' ')))).map(t => 't:' + t[0]);
  const seen = new Set(), emo = [];
  EMOJI.forEach(x => { if (!seen.has(x.e) && (x.e === q || hit(x.k))) { seen.add(x.e); emo.push('e:' + x.e); } });
  return { mine, txt, emo };
}
function renderFind(q) {
  if (S.v6 === false) return epNeed();
  const r = findStk(q, false);
  if (!r.mine.length && !r.txt.length && !r.emo.length) return '<div class="ep-empty">没有找到“' + esc(q) + '”相关的表情<br><small>自己的表情可以长按设置关键词，就能搜到了</small></div>';
  return (r.mine.length ? '<div class="ep-cat">我的表情</div>' + r.mine.map(epItem).join('') : '') +
    (r.txt.length ? '<div class="ep-cat">文字贴纸</div>' + r.txt.map(epItem).join('') : '') +
    (r.emo.length ? '<div class="ep-cat">大表情（点一下直接发送）</div>' + r.emo.slice(0, 80).map(epItem).join('') : '');
}
function openEp() {
  const p = $('emoji-panel'); hideSuggest();
  if (p.classList.contains('active')) { p.classList.remove('active'); return; }
  p.classList.add('active'); renderEp();
  if (S.v6 !== true) checkSchema(); else loadStickers();
}
function epTab(k) { epTabNow = k; LS.set('ch2eptab', k); $('ep-search').value = ''; renderEp(); const el = $('ep-' + k); if (el) el.scrollTop = 0; if (k === 'mine') loadStickers(); }
function sendSticker(b) {
  if (!S.conv || !validStk(b) || !canSendHere()) return;
  if (S.v6 === false) { toast(NEED_V6); return; }
  addLocal(newMsg('sticker', b)); pushRecent(b);
  if (epTabNow === 'lib' && !$('ep-search').value.trim() && $('emoji-panel').classList.contains('active')) renderEp();
}

/* ---- 联想表情：输入框里打的字刚好是关键词时，上面冒出几个表情（和微信一样） ---- */
function stkSuggest(v) {
  v = String(v || '').trim();
  if (!v || Array.from(v).length > 6 || S.v6 === false || !S.conv || $('emoji-panel').classList.contains('active')) { hideSuggest(); return; }
  const r = findStk(v, true), list = r.mine.concat(r.txt, r.emo).slice(0, 6);
  if (!list.length) { hideSuggest(); return; }
  const el = $('stk-suggest'); el.innerHTML = list.map(epItem).join(''); el.classList.add('active');
}
function hideSuggest() { const el = $('stk-suggest'); if (el.classList.contains('active')) { el.classList.remove('active'); el.innerHTML = ''; } }
function sendSuggest(b) {
  if (!canSendHere()) return;
  const input = $('chat-input'); input.value = ''; draftSave(S.conv, '', true); syncSendReady(); hideSuggest(); sendSticker(b);
  requestAnimationFrame(chatGrow);
}

/* ---- 发视频 / 发文件（原文件上传，不压缩） ---- */
/* 读视频时长，并截第 0.1 秒的画面做封面（最长边 720 像素的 JPEG）。只用手机里的文件，不联网；视频本身不动 */
function videoProbe(file) {
  return new Promise(res => {
    let done = false, u = '', dur = null;
    const v = document.createElement('video');
    const fin = poster => {
      if (done) return; done = true; clearTimeout(t);
      try { v.removeAttribute('src'); v.load(); } catch (e) {} try { URL.revokeObjectURL(u); } catch (e) {}
      res({ dur, poster: poster || null });
    };
    const t = setTimeout(() => fin(null), 6000);
    const grab = () => {
      try {
        const w = v.videoWidth, h = v.videoHeight; if (!w || !h) { fin(null); return; }
        const k = Math.min(1, 720 / Math.max(w, h)), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
        const g = c.getContext('2d'); g.drawImage(v, 0, 0, c.width, c.height);
        const px = g.getImageData(0, 0, c.width, c.height).data; let lit = 0;   // 截到的是全黑（有些手机没解出画面）就不用
        for (let i = 0; i < px.length; i += 4 * 97) if (px[i] + px[i + 1] + px[i + 2] > 24) { lit = 1; break; }
        if (!lit || !c.toBlob) { fin(null); return; }
        c.toBlob(b => fin(b && b.size > 0 ? b : null), 'image/jpeg', 0.82);
      } catch (e) { fin(null); }
    };
    v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', ''); v.preload = 'auto';
    v.onloadedmetadata = () => { const d = v.duration; dur = d > 0 && isFinite(d) ? Math.min(86400, Math.round(d)) : null; try { v.currentTime = Math.min(0.1, (d || 1) / 2); } catch (e) { fin(null); } };
    v.onseeked = () => { v.onseeked = null; grab(); };
    v.onerror = () => fin(null);
    try { u = URL.createObjectURL(file); v.src = u; v.load(); } catch (e) { fin(null); }
  });
}
let VPV = { file: null, resolve: null, url: '', dur: 0, start: 0, end: 0, compress: false, poster: null, cover: null, busy: false, rec: null };
function vpvFmt(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
function vpvPaintRange() {
  const d = VPV.dur || 0;
  $('vpv-range').textContent = vpvFmt(VPV.start) + ' - ' + vpvFmt(VPV.end) + (d ? ' / ' + vpvFmt(d) : '');
  const cut = (!d && VPV.start > 0.08) || (d && (VPV.start > 0.08 || VPV.end < d - 0.08));
  $('vpv-tip').textContent = (VPV.compress || cut) ? '裁剪和压缩都会重新编码，可能降低画质，处理时可取消' : '两条滑杆裁开头和结尾；不裁不压就是原样发送';
}
function openVideoPreview(file, pr) {
  return new Promise(function (resolve) {
    VPV.file = file; VPV.resolve = resolve; VPV.poster = (pr && pr.poster) || null; VPV.cover = null;
    VPV.compress = false; VPV.busy = false; VPV.rec = null; VPV.start = 0; VPV.end = 0;
    try { const _ct = !!(document.createElement('video').captureStream); if (!_ct) { ['vpv-start','vpv-end','vpv-compress'].forEach(function (id) { const el = document.getElementById(id); if (el) { el.disabled = true; el.style.opacity = '.35'; } }); toast(file.size > fileMax() ? '原视频过大，这台设备不能裁剪，请在系统相册里裁短后再发' : '这台设备不支持裁剪或压缩，可以直接发送原视频'); } } catch (e) {}
    try { if (VPV.url) URL.revokeObjectURL(VPV.url); } catch (e) {}
    VPV.url = URL.createObjectURL(file);
    const v = $('vpv-video'); v.src = VPV.url; try { v.load(); } catch (e) {}
    $('vpv-compress').classList.remove('on'); $('vpv-compress').textContent = '压缩：关';
    $('vpv-progress').style.display = 'none'; $('vpv-bar-i').style.width = '0';
    VPV.dur = (pr && pr.dur) || 0; VPV.end = VPV.dur;
    $('vpv-start').value = 0; $('vpv-end').value = 1000;
    v.addEventListener('loadedmetadata', function () {
      const d = isFinite(v.duration) ? v.duration : 0;
      if (d && (!VPV.dur || Math.abs(d - VPV.dur) > 1)) { VPV.dur = d; VPV.end = d; $('vpv-end').value = 1000; }
      vpvPaintRange();
    }, { once: true });
    vpvPaintRange();
    raiseSheet('vpv-sheet', 'vpv-backdrop');
    $('vpv-backdrop').classList.add('active'); $('vpv-sheet').classList.add('active');
  });
}
function closeVideoPreview(result) {
  VPV.cancelEncode = true;
  try { if (VPV.rec && VPV.rec.state !== 'inactive') VPV.rec.stop(); } catch (e) {}
  $('vpv-backdrop').classList.remove('active'); $('vpv-sheet').classList.remove('active');
  const v = $('vpv-video'); try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
  $('vpv-progress').style.display = 'none';
  const r = VPV.resolve; VPV.resolve = null; VPV.file = null;
  try { if (VPV.url) URL.revokeObjectURL(VPV.url); } catch (e) {}
  VPV.url = '';
  if (r) r(result || null);
}
function vpvCancelEncode() {
  VPV.cancelEncode = true;
  try { if (VPV.rec && VPV.rec.state !== 'inactive') VPV.rec.stop(); } catch (e) {}
  try { $('vpv-video').pause(); } catch (e) {}
}
async function vpvEncode() {
  const preview = VPV.resolve, v = $('vpv-video');
  if (!v.captureStream) throw new Error('这台设备的浏览器不支持视频编辑，只能原样发送');
  const start = Math.max(0, VPV.start), end = Math.min(VPV.end, VPV.dur || v.duration || 0);
  if (end - start < 0.2) throw new Error('裁剪后太短了');
  const w = v.videoWidth || 720, h = v.videoHeight || 1280;
  const scale = VPV.compress ? Math.min(1, 720 / Math.max(w, h)) : 1;
  const cw = Math.max(2, Math.round(w * scale / 2) * 2), ch = Math.max(2, Math.round(h * scale / 2) * 2);
  const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
  const ctx = cv.getContext('2d');
  const mixed = new MediaStream();
  cv.captureStream(30).getVideoTracks().forEach(function (t) { mixed.addTrack(t); });
  try { const vs = v.captureStream(); if (vs) vs.getAudioTracks().forEach(function (t) { mixed.addTrack(t); }); } catch (e) {}
  try {
    if (!window.MediaRecorder) throw new Error('这台设备不能处理视频');
    const mime = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp8,opus', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
    if (!mime) throw new Error('这台设备不能编码所选视频');
    const rec = new MediaRecorder(mixed, { mimeType: mime, videoBitsPerSecond: VPV.compress ? 1600000 : 4000000, audioBitsPerSecond: 96000 });
    VPV.rec = rec; VPV.cancelEncode = false;
    const parts = [];
    rec.ondataavailable = function (e) { if (e.data && e.data.size) parts.push(e.data); };
    const stopped = new Promise(function (r) { rec.onstop = r; });
    $('vpv-progress').style.display = 'flex';
    try { v.pause(); v.currentTime = start; } catch (e) {}
    await new Promise(function (r) { const h2 = function () { v.removeEventListener('seeked', h2); r(); }; v.addEventListener('seeked', h2, { once: true }); setTimeout(r, 700); });
    if (VPV.resolve !== preview || VPV.cancelEncode) throw new Error('已取消');
    rec.start(120);
    await v.play();
    const total = Math.max(0.2, end - start);
    await new Promise(function (resolve, reject) {
      const tick = function () {
        if (VPV.resolve !== preview || VPV.cancelEncode) { try { rec.stop(); } catch (e) {} reject(new Error('已取消')); return; }
        const t = v.currentTime - start;
        $('vpv-bar-i').style.width = Math.max(0, Math.min(100, Math.round(t / total * 100))) + '%';
        $('vpv-ptext').textContent = '处理中 ' + vpvFmt(Math.min(t, total)) + ' / ' + vpvFmt(total);
        if (v.currentTime >= end || v.ended) { try { rec.stop(); } catch (e) {} resolve(); return; }
        try { ctx.drawImage(v, 0, 0, cw, ch); } catch (e) {}
        requestAnimationFrame(tick);
      };
      tick();
    });
    await stopped;
    if (VPV.resolve !== preview || VPV.cancelEncode) throw new Error('已取消');
    const outputType = (rec.mimeType || mime).split(';')[0];
    const blob = new Blob(parts, { type: outputType });
    if (!blob.size) throw new Error('处理失败，请重试');
    return new File([blob], outputType === 'video/mp4' ? 'clip.mp4' : 'clip.webm', { type: outputType });
  } finally {
    stopStream(mixed);
    if (VPV.resolve === preview) {
      vpvCancelEncode();
      VPV.rec = null;
      $('vpv-progress').style.display = 'none';
    }
  }
}
async function vpvSendNow() {
  if (VPV.busy || !VPV.resolve) return;
  const preview = VPV.resolve, v = $('vpv-video');
  const d = VPV.dur || v.duration || 0;
  const cut = VPV.start > 0.08 || (d && VPV.end < d - 0.08);
  if (!VPV.compress && !cut) { if (VPV.file.size > fileMax()) { toast('原视频超过 ' + fileMax() / MB + 'MB，请先裁短或压缩'); return; } closeVideoPreview({ file: VPV.file, poster: VPV.cover || VPV.poster, dur: d > 0 && isFinite(d) ? Math.min(86400, Math.max(1, Math.round(d))) : null }); return; }
  VPV.busy = true;
  try {
    const f = await vpvEncode();
    if (VPV.resolve !== preview) return;
    if (f.size > fileMax()) { VPV.busy = false; toast('处理后仍超过 ' + fileMax() / MB + 'MB，请再裁短一些'); return; }
    closeVideoPreview({ file: f, poster: VPV.cover || VPV.poster, dur: Math.max(1, Math.round(VPV.end - VPV.start)) });
  } catch (e) {
    if (VPV.resolve !== preview) return;
    VPV.busy = false;
    toast((e && e.message === '已取消') ? '已取消处理' : ('视频处理失败：' + ((e && e.message) || '请重试')));
  }
}
async function sendVideo(file) {
  if (!S.conv || !canSendHere()) return;
  const generation = chatGeneration;
  const pr = await videoProbe(file);
  if (generation !== chatGeneration) return;
  const r = await openVideoPreview(file, pr);
  if (!r || generation !== chatGeneration || !canSendHere()) return;
  const f = r.file;
  const { contentType: vct, ext } = prepareMediaUpload(f, { fallbackMime: 'video/mp4', fallbackExt: 'mp4' });
  const ex = { _blob: f, _ext: ext, _ct: vct };
  const poster = r.poster || pr.poster;
  if (poster) { ex._poster = poster; try { ex._pu = URL.createObjectURL(poster); } catch (e) {} }
  addLocal(newMsg('video', URL.createObjectURL(f), r.dur || pr.dur, ex));
}
function sendDoc(file) {
  const n = cpSlice(file.name || '文件', 120), lu = URL.createObjectURL(file);
  const { contentType: ct, ext } = prepareMediaUpload(file, { fallbackMime: 'application/octet-stream', fallbackExt: 'bin', safeDoc: true });
  addLocal(newMsg('file', JSON.stringify({ u: lu, n, s: file.size }), null, { _blob: file, _ext: ext, _ct: ct, _fm: { n, s: file.size } }));
}
const kindOf = f => isImageFile(f) ? 'image' : isVideoFile(f) ? 'video' : 'file';
async function sendFiles(files) {
  if (!S.conv || !canSendHere()) return;
  const generation = chatGeneration;
  const list = Array.from(files || []).filter(f => f && f.size > 0);
  if (!list.length) { if (files && files.length) toast('这个文件是空的'); return; }
  if (list.length > 9) toast('一次最多 9 个，已发送前 9 个');
  if (S.v6 === false && list.some(f => kindOf(f) !== 'image')) await checkSchema();   // 也许刚运行完 setup-v6.sql
  let big = 0, need = 0;
  for (const f of list.slice(0, 9)) {
    if (generation !== chatGeneration) return;
    const k = kindOf(f);
    if (k !== 'image' && S.v6 === false) { need++; continue; }
    if (k !== 'video' && k !== 'image' && f.size > fileMax()) { big++; continue; }
    if (k === 'image') await sendImage(f); else if (k === 'video') await sendVideo(f); else sendDoc(f);
    await new Promise(r => setTimeout(r, 60));
  }
  if (need) toast(NEED_V6);
  else if (big) toast(big + ' 个文件超过 ' + (fileMax() / MB) + 'MB，已跳过；请选择较小的文件');
}

/* ---- 保存到手机：先下载好，再调出系统的“存储图像 / 存储视频 / 存储到文件” ---- */
const stampName = t => { const d = new Date(t || now()); return 'Chatter_' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds()); };
function dlFile(f) {
  const u = URL.createObjectURL(f), a = document.createElement('a');
  a.href = u; a.download = f.name; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(u); } catch (e) {} }, 60000); toast('已请求下载「' + (f.name || '文件') + '」，请在下载列表里查看');
}
function shareFile(f, second, generation = accountGeneration) {
  if (generation !== accountGeneration) return;
  return navigator.share({ files: [f] }).catch(e => {
    if (generation !== accountGeneration) return;
    if (e && e.name === 'AbortError') return;
    if (e && e.name === 'NotAllowedError' && !second) { openActs('文件准备好了（' + fmtSize(f.size) + '）', [{ label: '保存 / 分享', fn: () => shareFile(f, true, generation) }, { label: '取消', fn: null }]); return; }
    logErr('share', e); dlFile(f);
  });
}
let saving2 = false;
async function saveToPhone(url, name) {
  if (!url || saving2) return;
  const generation = accountGeneration;
  const desk = (function () { try { return window.matchMedia('(hover:hover) and (pointer:fine)').matches; } catch (e) { return false; } })();
  // 电脑：先弹「另存为」（必须在点击的手势里，不能等下载完再弹，否则浏览器会拦）
  let handle = null;
  if (desk && window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: name }); }
    catch (e) { if (e && e.name === 'AbortError') return; handle = null; }
  }
  saving2 = true; toast('正在准备…');
  let f = null;
  try {
    const src = disp(url).split('#')[0];
    let r = null;
    // 看大图时后台小助手已经下载的原件可以直接保存；缩略图不能充作原图。
    if (isStoreUrl(canon(src)) && currentImageSession(imageSession)) {
      try { r = await caches.match(src, { cacheName: imageSession.name }); } catch (e) {}
    }
    if (!r || !r.ok) r = await fetch(src);
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    const b = await r.blob(); if (!b.size) throw new Error('文件为空');
    const ext = extOfName(name), types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', mp4: 'video/mp4' };
    const type = (!b.type || b.type === 'application/octet-stream') && types[ext] ? types[ext] : b.type;
    f = new File([b], name, { type: type || 'application/octet-stream' });
  } catch (e) {
    if (generation === accountGeneration) {
      logErr('save', e);
      if (e.status === 404 || e.status === 410) toast('找不到原文件，可能已经被清理');
      else if (e.status === 401 || e.status === 403) toast('这台设备没有读取原文件的权限');
      else toastUndo('文件没有下载完整', '重试', () => { if (generation === accountGeneration) saveToPhone(url, name); });
    }
  }
  saving2 = false; if (!f || generation !== accountGeneration) return;
  if (handle) {
    try {
      const w = await handle.createWritable(); await w.write(f); await w.close();
      toast('已保存到你选的位置：' + name); return;
    } catch (e) { logErr('save-write', e); toast('写入失败，改走浏览器下载'); }
  }
  let can = false; try { can = !!(navigator.canShare && navigator.share && navigator.canShare({ files: [f] })); } catch (e) {}
  if (can) {
    if (navigator.userActivation && !navigator.userActivation.isActive) {
      openActs('文件准备好了（' + fmtSize(f.size) + '）', [{ label: '保存 / 分享', fn: () => shareFile(f, true, generation) }, { label: '取消', fn: null }]);
    } else shareFile(f, false, generation);
    return;
  }
  dlFile(f);
}
function saveMsg(m) {
  if (m.type === 'file') { const f = parseFile(m.body); if (f) saveToPhone(f.u, f.n); return; }
  const def = m.type === 'video' ? 'mp4' : 'jpg';
  saveToPhone(m.body, stampName(m.created_at) + '.' + (extOfUrl(m.body) || def));
}

/* ---- 转发 ---- */
function openForward(m) {
  const list = [];
  if (S.conv && S.conv !== SELF_KEY()) {
    if (isGroupKey(S.conv)) { const _gid = gidOf(S.conv); list.push({ label: '发回当前群 · ' + grpName(S.conv), fn: function () { forwardToGroup(m, _gid); } }); }
    else if (S.peer && !isBlocked(S.peer)) { const _p = S.peer; list.push({ label: '发回当前聊天 · ' + peerName(_p), fn: function () { forwardTo(m, _p); } }); }
  }
  list.push({ label: '发给自己（备忘）', fn: function () { forwardTo(m, ME()); } });
  S.friends.filter(a => !isBlocked(a) && a !== S.peer).forEach(function (a) { list.push({ label: peerName(a), fn: function () { forwardTo(m, a); } }); });
  (GRP.list || []).filter(g => 'g:' + g.id !== S.conv).forEach(function (g) { list.push({ label: '群 · ' + g.name, fn: function () { forwardToGroup(m, g.id); } }); });
  if (list.length <= 1) { toast('还没有可以转发的聊天'); return; }
  list.push({ label: '取消', fn: null });
  openActs('转发给', list);
}
function forwardToGroup(m, gid, silent) {
  if (!gid) return false;
  if (groupMuteState(gid).muted) { if (!silent) toast('该群当前禁言中，无法转发'); return false; }
  if (/^(sticker|video|file)$/.test(m.type) && S.v6 === false) { if (!silent) toast(NEED_V6); return false; }
  const conv = 'g:' + gid;
  const fm = { id: uuid(), conv: conv, from_acc: ME(), to_acc: conv, type: m.type, body: m.type === 'text' ? parseQ(m.body).text : m.body, dur: m.dur || null, created_at: stampAfterClr(conv), _st: 'sending' };
  if (conv === S.conv) addLocal(fm);
  else { S.out.set(fm.id, fm); touchConv(conv, previewOf(fm), fm.created_at, false); deliver(fm); }
  if (!silent) toast('已转发到「' + ((grpOf(conv) || {}).name || '群聊') + '」');
  return true;
}
function momentFwdImages(mm) { return Array.isArray(mm.images) ? mm.images.filter(Boolean).map(function (u) { return String(u).split('#')[0]; }) : []; }
function forwardMomentTo(mm, acc) {
  if (isBlocked(acc)) { toast('你已拉黑对方，无法转发'); return; }
  const gen = accountGeneration, imgs = momentFwdImages(mm);
  const head = '【朋友圈】' + peerName(mm.author_acc) + (mm.body ? ('：' + mm.body) : '');
  forwardTo({ type: 'text', body: head }, acc);
  imgs.forEach(function (u, i) { setTimeout(function () { if (gen === accountGeneration) forwardTo({ type: 'image', body: u }, acc, true); }, 150 * (i + 1)); });
  if (typeof mm.video === 'string' && mm.video) setTimeout(function () { if (gen === accountGeneration) forwardMomentVideo(mm, convKeyOf(ME(), acc), acc); }, 150 * (imgs.length + 1));
}
function forwardMomentToGroup(mm, gid) {
  if (groupMuteState(gid).muted) { toast('该群当前禁言中，无法转发'); return; }
  const gen = accountGeneration, imgs = momentFwdImages(mm);
  const head = '【朋友圈】' + peerName(mm.author_acc) + (mm.body ? ('：' + mm.body) : '');
  forwardToGroup({ type: 'text', body: head }, gid);
  imgs.forEach(function (u, i) { setTimeout(function () { if (gen === accountGeneration) forwardToGroup({ type: 'image', body: u }, gid, true); }, 150 * (i + 1)); });
  if (typeof mm.video === 'string' && mm.video) setTimeout(function () { if (gen === accountGeneration) forwardMomentVideo(mm, 'g:' + gid, 'g:' + gid); }, 150 * (imgs.length + 1));
}
function grabVideoPoster(url) {
  return new Promise(function (res) {
    try {
      const v = document.createElement('video');
      v.crossOrigin = 'anonymous'; v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.src = url;
      const done = function (val) { try { v.removeAttribute('src'); v.load(); } catch (e) {} res(val); };
      const t = setTimeout(function () { done(null); }, 8000);
      const draw = function () {
        try {
          const c = document.createElement('canvas');
          const w = v.videoWidth || 640, h = v.videoHeight || 360;
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(v, 0, 0, w, h);   // 第 0 秒：和朋友圈里看到的第一帧一致
          c.toBlob(function (b) { clearTimeout(t); done(b); }, 'image/jpeg', 0.9);
        } catch (e) { clearTimeout(t); done(null); }
      };
      v.onloadeddata = function () { draw(); };
      v.onseeked = function () { draw(); };
      v.onerror = function () { clearTimeout(t); done(null); };
      v.load();
    } catch (e) { res(null); }
  });
}
async function forwardMomentVideo(mm, conv, to) {
  if (!mm || typeof mm.video !== 'string' || !mm.video) return;
  const _gen = accountGeneration;
  try {
    toast('正在转发视频…');
    let cover = mm.cover || null;
    try {
      if (!cover) {
        const p = await grabVideoPoster(canon(mm.video));
        if (p) cover = await upload(p, 'jpg', 'image/jpeg', 'vcover_');
      }
    } catch (e) { logErr('fwd-cover', e); }
    if (_gen !== accountGeneration) return;
    const fm = { id: uuid(), conv: conv, from_acc: ME(), to_acc: to, type: 'video', body: mm.video, cover: cover, dur: mm.video_dur || null, created_at: stampAfterClr(conv), _st: 'sending' };
    if (conv === S.conv) addLocal(fm);
    else { S.out.set(fm.id, fm); touchConv(conv, '[视频]', fm.created_at, false); deliver(fm); }
  } catch (e) { logErr('fwd-video', e); toast('视频转发失败，检查网络'); }
}
function forwardTo(m, acc, silent) {  if (isBlocked(acc)) { if (!silent) toast('你已拉黑对方，无法转发'); return false; } if (/^(sticker|video|file)$/.test(m.type) && S.v6 === false) { if (!silent) toast(NEED_V6); return false; }
  const conv = convKeyOf(ME(), acc);
  const fm = { id: uuid(), conv, from_acc: ME(), to_acc: acc, type: m.type, body: m.type === 'text' ? parseQ(m.body).text : m.body, dur: m.dur || null, created_at: stampAfterClr(conv), _st: 'sending' };
  if (conv === S.conv) addLocal(fm);
  else { S.out.set(fm.id, fm); touchConv(conv, previewOf(fm), fm.created_at, false); deliver(fm); if (!silent) SFX.send(); }
  if (!silent) toast('已转发给 ' + peerName(acc));
  return true;
}

/* ---- 会话置顶 / 消息免打扰（只记在这台手机上） ---- */
let pins = {}, mutes = {}, pmUid = null;
function pmLoad() { if (pmUid !== S.uid) { pins = LS.get('ch2pin:' + (S.uid || ''), {}) || {}; mutes = LS.get('ch2mute:' + (S.uid || ''), {}) || {}; pmUid = S.uid; } }
const isPinned = k => { pmLoad(); return !!pins[k]; };
const isMuted = k => { pmLoad(); return !!mutes[k]; };
function togglePin(k) {
  pmLoad();
  const on = !pins[k];
  if (on) pins[k] = now(); else delete pins[k];
  LS.set('ch2pin:' + (S.uid || ''), pins);
  sched('list');
  try {
    if (sb && S.uid && isPinned(k) !== undefined) {
      const patch = { pinned_at: on ? new Date().toISOString() : null };
      sb.from('conversations').update(patch).eq('owner_acc', ME()).eq('conv_key', k).select('conv_key').then(function (r) {
        if (r && !r.error && (!r.data || !r.data.length)) sb.from('conversations').insert({ owner_acc: ME(), conv_key: k, peer_acc: peerOf(k, ME()), last_body: '', last_ts: new Date().toISOString(), last_read_ts: new Date().toISOString(), pinned_at: patch.pinned_at }).then(function () {}, function () {});
      }, function () {});
    }
  } catch (e) {}
  toast(on ? '已置顶' : '已取消置顶');
}
/* profiles / conversations / user_mutes realtime listeners merged into S.chDb */
function onProfileChange(row) {
  if (!row || !row.account_id) return;
  const acc = row.account_id;
  S.profiles[acc] = Object.assign(S.profiles[acc] || {}, row);
  if (acc === ME()) {
    const _recent = Date.now() - LS.get('ch2bubbleAt', 0) < 600000;
    if (row.bubble_color && window.__bubApply && !(_recent && LS.get('ch2bubble', '') && LS.get('ch2bubble', '') !== row.bubble_color)) window.__bubApply(row.bubble_color, true);
    if (S.me) { if (row.nickname) S.me.nickname = row.nickname; if (typeof row.signature === 'string') S.me.signature = row.signature; }
  }
  if (S.conv && row.bubble_color) chatRender(S.stick);
  sched('list'); sched('contacts'); sched('title'); sched('me');
}
const USER_DATA_PREFIX_RE = /^ch2(?:outq:|dr:|del:|pvh:|eds:|rd:|mfav:|muLike:|mute:|muteOk:|whereFav:|ws:|nstate:)/;
const DEVICE_PREF_RE = /^ch2(?:theme|font|vs|sfx|imgq|lib4:|lastV|ice|updTry|dev|imgSession|imgDrop:|transConsent|p2Mock)/;
function clearAccountStorage(uid, opts) {
  const purged = !!(opts && opts.purged);
  try {
    ['ch2bubble', 'ch2bubbleAt', 'ch2bubbleCustom', 'ch2kickAt', 'ch2loginAt', 'ch2night', 'ch2hideBanner', 'ch2privBlur'].forEach(k => localStorage.removeItem(k));
    Object.keys(localStorage).forEach(k => {
      if (DEVICE_PREF_RE.test(k)) return;
      if (!purged && (USER_DATA_PREFIX_RE.test(k) || /^ch2ws(?:Hist|Seen|Pos)?:/.test(k))) return;
      if (uid && (k === 'ch2:' + uid || k.endsWith(':' + uid) || k.includes(':' + uid + ':'))) { localStorage.removeItem(k); return; }
      if (!uid && k.startsWith('ch2') && !USER_DATA_PREFIX_RE.test(k)) localStorage.removeItem(k);
    });
  } catch (e) {}
  try { window.__chatterPaintPriv && window.__chatterPaintPriv(); window.__chatterPaintNight && window.__chatterPaintNight(); window.__bubApply && window.__bubApply('violet', 'reset'); } catch (e) {}
}
let logoutPending = false;
// 搜索模块可能尚未加载。退出时也要按原账号清理旧版留下的离线文章。
function forgetBrowserData(uid, opts) {
  if (!uid) return Promise.resolve();
  const purged = !!(opts && opts.purged);
  // 正常退出保留搜索收藏/规则(ch2ws:)；仅注销账号时连同收藏一并清理
  const keys = (purged ? ['ch2ws'] : []).concat(['ch2wsHist', 'ch2wsSeen', 'ch2wsPos', 'ch2wsFrm', 'ch2wsTabs', 'ch2muNow', 'ch2muRecent', 'ch2navRecent', 'ch2navView']);
  for (const key of keys) LS.del(key + ':' + uid);
  if (!window.indexedDB) return Promise.resolve();
  return new Promise(resolve => {
    const req = indexedDB.open('chatter-ws');
    req.onupgradeneeded = () => req.transaction.abort(); // 从未用过浏览器，无需创建空库
    req.onerror = () => resolve();
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('art', 'readwrite');
        tx.objectStore('art').delete(IDBKeyRange.bound(uid + '|', uid + '}', false, true));
        tx.oncomplete = tx.onabort = tx.onerror = () => { db.close(); resolve(); };
      } catch (e) { db.close(); resolve(); }
    };
  }).catch(e => logErr('清理浏览器数据', e));
}
async function logout(opts) {
  try { const _me = ME(); if (window.__chatterNativeApi) window.__chatterNativeApi.clearAccountNotifications(_me ? String(_me) : ''); if (window.__chatterClearNavHistory) window.__chatterClearNavHistory(); } catch (e) {}
  const purged = !!(opts && opts.purged);
  const curUid = S.uid || '';
  const purgeUid = purged ? curUid : '';
  if (purged && curUid) {
    try {
      ['ch2outq:', 'ch2dr:', 'ch2del:', 'ch2pvh:', 'ch2eds:', 'ch2rd:', 'ch2mfav:', 'ch2muLike:', 'ch2mute:', 'ch2muteOk:', 'ch2whereFav:', 'ch2onboard:', 'ch2ws:', 'ch2nstate:'].forEach(p => LS.del(p + curUid)); LS.del('ch2p2mock:' + curUid + ':space'); LS.del('ch2p2mock:' + curUid + ':plans');
      LS.del('ch2whereFav:guest');
      sessionStorage.setItem('ch2deleted', '1');
    } catch (e) {}
  }
  if (logoutPending) return;
  logoutPending = true;
  const generation = accountGeneration;
  try { await pushLogout(); } catch (e) {}
  if (generation !== accountGeneration) { logoutPending = false; return; }
  const cleanup = forgetBrowserData(curUid, { purged });
  const messageCleanup = teardown({ purgePending: purged });
  showAuth();
  clearAccountStorage(curUid, { purged }); if (curUid) LS.del('ch2dr:' + curUid);
  try { window.__chatterPaintPriv && window.__chatterPaintPriv(); window.__chatterPaintNight && window.__chatterPaintNight(); window.__bubApply && window.__bubApply('violet', 'reset'); } catch (e) {}
  // GoTrue may leave a local token after a network failure during sign-out.
  const afterTeardown = accountGeneration;
  try {
    if (sb) {
      const result = await sb.auth.signOut({ scope: 'local' });
      if (result.error) throw result.error;
    }
  } catch (e) {
    if (afterTeardown === accountGeneration) {
      try { localStorage.removeItem('sb-' + AUTH_KEY_REF + '-auth-token'); } catch (x) {}
    }
  }
  const localMusicCleanup = purgeUid ? Promise.race([new Promise(res => { try { const r = indexedDB.deleteDatabase('ch2muLocal:' + purgeUid); r.onsuccess = r.onerror = r.onblocked = () => res(); } catch (e) { res(); } }), new Promise(res => setTimeout(res, 1500))]) : Promise.resolve();
  await Promise.all([cleanup, messageCleanup, localMusicCleanup]);
  if (!S.uid) location.reload();
  else logoutPending = false;
}
function devId() { let d = LS.get('ch2dev', ''); if (!d) { d = 'd' + Math.random().toString(36).slice(2, 10); LS.set('ch2dev', d); } return d; }
function recordDevice() {
  if (!sb || !S.uid) return;
  try {
    const ua = (navigator.userAgent || '').slice(0, 110);
    sb.from('user_devices').upsert({ account: ME(), device_id: devId(), ua: ua, last_at: new Date().toISOString() }, { onConflict: 'account,device_id' }).then(function () {}, function () {});
  } catch (e) {}
}
const tsOf = v => Date.parse(String(v || '').replace(/\.(\d+)/, (x, d) => '.' + (d + '00').slice(0, 3)));   // 服务器时间带 6 位小数秒，iPhone 的 Date.parse 不一定认：统一成 3 位
let kickedOut = false, kickAt = 0;
function beKicked() {
  if (kickedOut) return; kickedOut = true;
  const generation = accountGeneration;
  LS.set('ch2loginAt', Date.now());
  toast('已在其他设备退出登录');
  setTimeout(function () { if (generation === accountGeneration) logout(); }, 900);
}
/* ================= 添加到桌面 ================= */
let pwaEvt = null;
window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); pwaEvt = e; });
const isStandaloneApp = () => { try { return navigator.standalone === true || !!(window.matchMedia && (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches)); } catch (e) { return false; } };
function a2hsEnv() {
  const ua = navigator.userAgent || '';
  const ipad = /ipad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const ios = ipad || /iphone|ipod/i.test(ua);
  const sv = /Version\/(\d+)/.exec(ua);
  return {
    ios: ios, ipad: ipad, android: /android/i.test(ua),
    inapp: /MicroMessenger|QQ\/|Weibo|DingTalk|AlipayClient|Lark|Feishu|FBAN|FBAV|Instagram|Line\//i.test(ua),   // 微信、QQ 等 App 里打开的网页
    otherIOS: ios && /CriOS|FxiOS|EdgiOS|OPiOS|UCBrowser|Quark|MQQBrowser|baiduboxapp|SogouMobile/i.test(ua),
    safariV: sv ? +sv[1] : 0
  };
}
async function showA2HS(auto) {
  if (isStandaloneApp()) { if (!auto) toast('已经是桌面应用了'); return; }
  if (pwaEvt) {   // 安卓 Chrome 等：真的能一键添加
    try { pwaEvt.prompt(); const r = await pwaEvt.userChoice; pwaEvt = null; toast(r && r.outcome === 'accepted' ? '正在添加…' : '已取消'); } catch (e) {}
    return;
  }
  const e = a2hsEnv();
  let title = '把 Chatter 添加到桌面', steps = [], link = false, note = '';
  if (e.inapp) {
    title = '先用浏览器打开'; link = true;
    steps = ['点右上角的「···」', e.android ? '选「在浏览器打开」' : '选「在 Safari 中打开」', '在浏览器里再点一次“添加到桌面”'];
    note = '微信、QQ 里打开的网页不能添加到桌面，也收不到通知。';
  } else if (e.otherIOS) {
    link = true;
    steps = ['复制下面的网址', '打开 iPhone 自带的 Safari，粘贴打开', '在 Safari 里点“添加到桌面”'];
    note = '这个浏览器添加到桌面不一定好用，Safari 最稳。';
  } else if (e.ios) {
    steps = ['在 Safari 的工具栏里找到分享按钮（方框加向上的箭头）。新版 Safari 要先点「···」才看得到「分享」', '点「分享」后往下滑，点「添加到主屏幕」', '右上角点「添加」'];
    note = '工具栏可能在屏幕底部，也可能在顶部（看你 Safari 的设置）。添加后从桌面图标打开：像手机应用一样全屏，能收通知，也不会被浏览器的滑动手势带走。';
  } else if (e.android) {
    steps = ['打开浏览器的菜单：一般是「⋮」「≡」或「···」按钮，有的在右上角，有的在底部中间或右下角', '找「添加到桌面」「添加到主屏幕」「发送到桌面」或「安装应用」（有的浏览器放在「工具箱」里）', '按提示确认'];
    note = '点了以后桌面上没有图标：到手机「设置」→「应用」→ 你用的浏览器 →「权限」，打开「桌面快捷方式」，再添加一次。';
  } else {
    steps = ['用手机打开这个网址', '在浏览器菜单里找「添加到桌面」或「添加到主屏幕」']; link = true;
  }
  const old = $('a2hs'); if (old) old.remove();
  const d = document.createElement('div'); d.id = 'a2hs';
  d.innerHTML = '<div class="a2hs-card"><div class="a2hs-t">' + esc(title) + '</div><ol>' + steps.map(t => '<li>' + esc(t) + '</li>').join('') + '</ol>' +
    (note ? '<div class="a2hs-n">' + esc(note) + '</div>' : '') +
    (link ? '<button type="button" class="a2hs-copy">复制网址</button>' : '') +
    '<button type="button" class="a2hs-ok">知道了</button></div>';
  d.addEventListener('click', function (ev) {
    if (ev.target.closest('.a2hs-copy')) { copyText(location.origin + location.pathname); return; }
    if (ev.target === d || ev.target.closest('.a2hs-ok')) d.remove();
  });
  document.body.appendChild(d);
}
function a2hsNudge() {   // 在浏览器里用手机打开时，每 7 天最多主动提示一次
  try {
    if (isStandaloneApp()) return;
    const e = a2hsEnv(); if (!e.ios && !e.android) return;
    if (now() - (LS.get('ch2a2hs', 0) || 0) < 7 * 864e5) return;
    LS.set('ch2a2hs', now());
    setTimeout(function () { if (!$('a2hs') && !S.call) showA2HS(true); }, 2500);
  } catch (e) {}
}
async function kickOthers() {   // 退出其他设备：服务器删掉它们的推送登记、登录失效；它们联网后自己回到登录页
  try {
    let ep = null;
    try { const reg = await swReg(); const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null; ep = sub ? sub.endpoint : null; } catch (e) {}
    const r = await sb.rpc('kick_others', { p_keep: ep });
    if (r && r.error && !isMissingFn(r.error)) { toast('操作失败：' + (r.error.message || r.error.code)); return; }
    const srv = !!(r && !r.error && r.data);
    let t = srv ? r.data : null;
    if (!srv) {   // 还没运行 11-17 的 SQL：用以前的办法（只记个时间，其他设备自己退出）
      t = new Date().toISOString();
      const r2 = await sb.from('profiles').update({ kick_at: t }).eq('id', S.uid);
      if (r2 && r2.error) { toast('操作失败：' + r2.error.message); return; }
    }
    LS.set('ch2kickAt', t); LS.set('ch2loginAt', now() + (skewMs || 0));
    try { const so = await sb.auth.signOut({ scope: 'others' }); if (so && so.error) logErr('kick-signout', so.error); } catch (e) { logErr('kick-signout', e); }   // 其他设备的登录凭证作废（本机不受影响）
    toast(srv ? '已退出其他设备：它们马上收不到通知，联网后会回到登录页' : '其他设备下次联网时会自动退出');
    if (srv && !ep) { try { pushSync(); } catch (e) {} }
  } catch (e) { toast('网络失败，没发出去'); }
}
function checkKick() {
  if (!sb || !S.uid || kickedOut) return;
  kickAt = now();
  const generation = accountGeneration, uid = S.uid;
  sb.rpc('session_alive').then(function (r) {
    if (generation === accountGeneration && r && !r.error && r.data === false) beKicked();
  }, function () {});   // 服务器确认这次登录已被“退出其他设备”作废
  sb.rpc('my_kick_at').then(async function (r) {
    if (generation !== accountGeneration) return;
    let k = r && r.data;
    if (r && r.error && isMissingFn(r.error)) {
      const old = await sb.from('profiles').select('kick_at').eq('id', uid).maybeSingle();
      k = old.data && old.data.kick_at;
    }
    if (!k || generation !== accountGeneration) return;
    const mine = LS.get('ch2kickAt', '') || 0;
    if (mine && Math.abs(tsOf(k) - tsOf(mine)) < 5000) { LS.set('ch2loginAt', Date.now()); return; }   // 本机发起的踢人：时间差 5 秒内算自己，不踢自己
    const la = LS.get('ch2loginAt', 0) || 0;
    if (tsOf(k) > la + 1500) beKicked();
  }).catch(function () {});
}
async function syncMyBubble() {
  if (!sb || !S.uid) return;
  const _gen = accountGeneration, _uid = S.uid;
  try {
    const r = await sb.from('profiles').select('bubble_color').eq('id', _uid).maybeSingle();
    if (r.error || _gen !== accountGeneration || S.uid !== _uid) return;
    const v = r && r.data && r.data.bubble_color;
    const local = LS.get('ch2bubble', '');
    const localAt = LS.get('ch2bubbleAt', 0);
    const recent = Date.now() - localAt < 600000;
    const migKey = 'ch2bubMig:' + _uid;
    if (recent && local && local !== 'violet' && v === 'violet') {
      // 刚在本机选过、服务器还没收到：补传，别让默认紫盖回去
      try { await sb.from('profiles').update({ bubble_color: local }).eq('id', _uid); } catch (e) {}
      return;
    }
    if (recent && local && local !== v) return;   // 刚选过，忽略旧的服务器值
    if (!LS.get(migKey, 0) && local && local !== 'violet' && v === 'violet') {
      // 服务器还没有这个人的颜色记录（默认紫），本机选过：上传本机颜色，不覆盖
      LS.set(migKey, 1);
      try { await sb.from('profiles').update({ bubble_color: local }).eq('id', _uid); } catch (e) {}
      return;
    }
    LS.set(migKey, 1);
    if (!v || v === local) return;
    if (window.__bubApply) window.__bubApply(v, true);
    else {
      LS.set('ch2bubble', v);
      if (v === 'violet') document.documentElement.style.removeProperty('--mine'); else { const css = bubCss(v); if (css) document.documentElement.style.setProperty('--mine', css); }
      const o = { violet: '紫', blue: '蓝', green: '绿', orange: '橙', pink: '粉', black: '黑' };
      setBtnVal('btn-bubble', '气泡颜色', o[v] || '自定义');
    }
    rememberColor(ME(), v);
  } catch (e) {}
}

async function syncPins() {
  if (!sb || !S.uid) return;
  const _gen = accountGeneration, _uid = S.uid;
  try {
    const r = await sb.from('conversations').select('conv_key,pinned_at').eq('owner_acc', ME());
    if (r.error || _gen !== accountGeneration || S.uid !== _uid) return;
    const srv = {};
    (r.data || []).forEach(function (x) { if (x.pinned_at) srv[x.conv_key] = Date.parse(x.pinned_at) || 1; });
    pmLoad();
    const flag = 'ch2pinOk:' + (S.uid || '');
    const synced = LS.get(flag, 0);
    if (Object.keys(srv).length || synced) { pins = srv; LS.set('ch2pin:' + (S.uid || ''), pins); sched('list'); }
    else if (Object.keys(pins).length) { Object.keys(pins).forEach(function (k) { try { sb.from('conversations').update({ pinned_at: new Date(pins[k] || Date.now()).toISOString() }).eq('owner_acc', ME()).eq('conv_key', k).then(function () {}, function () {}); } catch (e) {} }); }
    LS.set(flag, 1);
  } catch (e) {}
}
function toggleMute(k) {
  pmLoad();
  const on = !mutes[k];
  if (on) mutes[k] = 1; else delete mutes[k];
  LS.set('ch2mute:' + (S.uid || ''), mutes);
  if (on) {
    try {
      const tag = isGroupKey(k) ? 'g:' + gidOf(k) : 'm:' + peerOf(k, ME());
      swReg().then(function (r) { return r && r.getNotifications ? r.getNotifications() : []; }).then(function (list) { (list || []).forEach(function (n) { if ((n.tag || '') === tag) n.close(); }); }, function () {});
    } catch (e) {}
  }
  try {
    if (sb && S.uid) {
      if (on) sb.from('user_mutes').insert({ owner_acc: ME(), conv_key: k }).then(function () {}, function () {});
      else sb.from('user_mutes').delete().eq('owner_acc', ME()).eq('conv_key', k).then(function () {}, function () {});
    }
  } catch (e) {}
  sched('list'); sched('title');
  toast(on ? '已开启消息免打扰：不响铃、不弹通知、不计入未读总数' : '已关闭消息免打扰');
}
function convActs(it) {
  const k = it.dataset.key, gp = isGroupKey(k);
  const items = [
    { label: isPinned(k) ? '取消置顶' : '置顶聊天', fn: () => togglePin(k) },
    { label: isMuted(k) ? '关闭消息免打扰' : '消息免打扰', fn: () => toggleMute(k) }
  ];
  if (gp) {
    items.push({ label: '群信息 / 邀请好友', fn: () => setTimeout(() => grpInfo(k), 50) });
    items.push({ label: '退出群聊', danger: true, fn: () => setTimeout(() => confirmGrpLeave(k), 50) });
  }
  items.push({ label: '删除会话', danger: true, fn: () => setTimeout(() => confirmClear(k, true), 50) });
  items.push({ label: '取消', fn: null });
  openActs(gp ? grpName(k) : peerName(it.dataset.peer), items);
}

/* ---- 文字里的网址变成可以点的链接 ---- */
const URL_RE = /(https?:\/\/[^\s<>"'，。！？、；：（）【】《》「」]+|www\.[a-z0-9-]+\.[^\s<>"'，。！？、；：（）【】《》「」]+)/gi;
function linkify(t) {
  const invitation = /^邀请你一起导航 · ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(t);
  if (invitation) return navInviteButton(invitation[1]);
  t = String(t == null ? '' : t); let out = '', last = 0;
  String(t).replace(URL_RE, (m, g, off) => {
    const u = m.replace(/[.,!?;:)\]}>]+$/, ''); if (!u) return m;
    out += esc(t.slice(last, off)) + '<a href="' + esc(/^www\./i.test(u) ? 'https://' + u : u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + '</a>';
    last = off + u.length; return m;
  });
  return out + esc(t.slice(last));
}
function mentionsOf(m) {
  let a = m && m.mentions;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = null; } }
  return Array.isArray(a) ? a.filter(function (x) { return x && x.acc && x.name; }) : [];
}
function isAtMe(m) { return m.from_acc !== ME() && mentionsOf(m).some(function (x) { return x.acc === ME() || x.acc === '@all'; }); }
function mentionify(text, mentions) {
  let h = linkify(text);
  const parts = h.split(/(<a\b[^>]*>.*?<\/a>|<[^>]+>)/g);
  (Array.isArray(mentions) ? mentions : []).forEach(function (x) {
    if (!x || !x.name) return;
    const tok = esc('@' + x.name);
    for (let i = 0; i < parts.length; i += 2) {
      if (parts[i]) parts[i] = parts[i].split(tok).join('<span class="at">' + tok + '</span>');
    }
  });
  return parts.join('');
}

/* ================= 好友备注 / 好友资料 / 上传进度 / 存储提醒 / 导出聊天记录 ================= */
/* ---- 好友备注：存在数据库（换手机也在）；还没运行 setup-v7.sql 时先存在这台手机上，运行后自动同步上去 ---- */
const rmkKey = () => 'ch2rmk:' + (S.uid || '');
function rmkSave() { LS.set(rmkKey(), S.remarks || {}); }
function rmkRender() { sched('list'); sched('contacts'); sched('title'); if (S.peer) renderChatTitle(); if (pfAcc) renderProfile(); }
let rmkLoading = null, rmkAt = 0;
function loadRemarks() {
  if (!sb || !S.me || S.v7 !== true || rmkLoading || now() - rmkAt < 3000) return rmkLoading;
  const gen = accountGeneration, uid = S.uid, meAcc = ME();
  rmkAt = now();
  const task = (async () => {
    try {
      let { data, error } = await sb.from('friendships').select(S.v9 === false ? 'friend_acc,remark,created_at' : 'friend_acc,remark,created_at,hide_moments,skip_moments').eq('owner_acc', meAcc);
      if (gen !== accountGeneration || S.uid !== uid) return;
      if (error && S.v9 !== false && /hide_moments|skip_moments/.test(error.message || '')) {   // 还没运行 11-19 的朋友圈权限 SQL
        S.v9 = false;
        ({ data, error } = await sb.from('friendships').select('friend_acc,remark,created_at').eq('owner_acc', meAcc));
        if (gen !== accountGeneration || S.uid !== uid) return;
      }
      if (error) { if (isMissingFn(error) || /remark/.test(error.message || '')) S.v7 = false; else logErr('remarks', error); return; }
      if (S.v9 !== false) {
        const mp = {};
        (data || []).forEach(r => { if (r.hide_moments || r.skip_moments) mp[r.friend_acc] = { h: !!r.hide_moments, s: !!r.skip_moments }; });
        const changed = JSON.stringify(mp) !== JSON.stringify(S.mperm || {});
        S.v9 = true; S.mperm = mp; LS.set(mpKey(), mp);
        if (changed && MO.list.length) { MO.sig = ''; renderMomentsFiltered(); }
      }
      const old = S.remarks || {}, next = {}, at = {};
      (data || []).forEach(r => { if (r.remark) next[r.friend_acc] = { r: r.remark }; if (r.created_at) at[r.friend_acc] = Date.parse(r.created_at) || 0; });
      S.frAt = at;
      for (const a in old) {   // 这台手机上先存着、还没同步的备注：现在传上去
        if (!old[a].p) continue;
        if (gen !== accountGeneration || S.uid !== uid) return;
        next[a] = old[a];
        try { const { error: e2 } = await sb.rpc('set_remark', { p_friend: a, p_remark: old[a].r || '' }); if (gen !== accountGeneration || S.uid !== uid) return; if (!e2) { if (old[a].r) next[a] = { r: old[a].r }; else delete next[a]; } } catch (x) {}
      }
      if (gen !== accountGeneration || S.uid !== uid) return;
      S.remarks = next; rmkSave(); rmkRender();
    } catch (e) { logErr('remarks', e); }
  })();
  rmkLoading = task;
  task.finally(() => { if (rmkLoading === task) rmkLoading = null; });
  return task;
}
async function setRemark(acc, text) {
  const gen = accountGeneration, uid = S.uid;
  const r = cpSlice(String(text || '').replace(/\s+/g, ' ').trim(), 20);
  let synced = false;
  if (S.v7 !== false) {
    try {
      const { error } = await sb.rpc('set_remark', { p_friend: acc, p_remark: r });
      if (gen !== accountGeneration || S.uid !== uid) return null;
      if (!error) synced = true;
      else if (isMissingFn(error)) S.v7 = false;
      else return '保存失败：' + (/not friends/.test(error.message) ? '你们已经不是好友了' : error.message);
    } catch (e) { if (gen !== accountGeneration || S.uid !== uid) return null; if (!isNetErr(e)) return '保存失败：' + (e.message || '请重试'); }
  }
  if (gen !== accountGeneration || S.uid !== uid) return null;
  S.remarks = S.remarks || {};
  if (r || !synced) S.remarks[acc] = synced ? { r } : { r, p: 1 }; else delete S.remarks[acc];
  if (!r && synced) delete S.remarks[acc];
  rmkSave(); rmkRender();
  toast(synced ? (r ? '备注已保存' : '备注已清除') : (r ? '备注已保存在这台手机上' : '备注已清除') + (S.v7 === false ? '（服务升级后会自动同步到你的其他设备）' : '（网络恢复后会同步）'));
  return null;
}
function editRemark(acc) {
  openForm('给“' + nickOf(acc) + '”设置备注', [{ ph: '备注（最多 20 字）', hint: '只有你自己看得到；留空就是删除备注', val: remarkOf(acc), max: 20 }], ([v]) => setRemark(acc, v), '保存');
}

/* ---- 好友的朋友圈权限：不让对方看我的朋友圈 / 不看对方的朋友圈（11-19 的 SQL 运行后才有） ---- */
const mpKey = () => 'ch2mperm:' + (S.uid || '');
const mpOf = a => (S.mperm && S.mperm[a]) || { h: false, s: false };
async function setMomentPerm(acc, hide, skip) {
  const generation = accountGeneration;
  try {
    const { data, error } = await sb.rpc('set_moment_perm', { p_friend: acc, p_hide: hide, p_skip: skip });
    if (generation !== accountGeneration) return false;
    if (error) {
      if (isMissingFn(error)) { S.v9 = false; toast('这个功能要先运行 11-19 的数据库更新（朋友圈权限）'); }
      else toast('保存失败：' + (/not friends/.test(error.message || '') ? '你们已经不是好友了' : (error.message || '请重试')));
      return false;
    }
    S.mperm = S.mperm || {};
    const v = { h: !!(data && data.hide), s: !!(data && data.skip) };
    if (v.h || v.s) S.mperm[acc] = v; else delete S.mperm[acc];
    LS.set(mpKey(), S.mperm);
    return true;
  } catch (e) { toast(isNetErr(e) ? '网络不好，没保存，稍后再试' : '保存失败：' + ((e && e.message) || '请重试')); return false; }
}
function openMomentPerm(acc) {
  if (!acc || S.friends.indexOf(acc) < 0) return;
  const p = mpOf(acc), who = peerName(acc);
  openActs('“' + who + '”的朋友圈权限', [
    { label: '不让对方看我的朋友圈：' + (p.h ? '开' : '关'), fn: async function () {
      if (await setMomentPerm(acc, !p.h, null)) toast(!p.h ? '已设置：' + who + ' 看不到你的朋友圈（对方不会收到通知）' : '已取消：' + who + ' 又能看到你的朋友圈');
      if (pfAcc === acc) renderProfile();
    } },
    { label: '不看对方的朋友圈：' + (p.s ? '开' : '关'), fn: async function () {
      if (await setMomentPerm(acc, null, !p.s)) { toast(!p.s ? '已设置：朋友圈里不再显示 ' + who + ' 的动态' : '已取消：朋友圈里又会显示 ' + who + ' 的动态'); MO.sig = ''; renderMomentsFiltered(); }
      if (pfAcc === acc) renderProfile();
    } },
    { label: '关闭', fn: null }
  ]);
}

/* ---- 好友资料页 ---- */
let pfAcc = null;
function openProfile(acc) {
  raiseSheet('profile-card', 'pf-backdrop');
  if (!acc) return; pfAcc = acc; renderProfile();
  $('pf-backdrop').classList.add('active'); $('profile-card').classList.add('active'); pfOpenAt = now();
  const p = S.profiles[acc];
  if (!p || !p._at || now() - p._at > 30000) fetchProfile(acc, true).then(function () { if (pfAcc === acc) renderProfile(); }, function () {});
}
let pfOpenAt = 0;
function closeProfile() { pfAcc = null; $('pf-backdrop').classList.remove('active'); $('profile-card').classList.remove('active'); }
function renderProfile() {
  const a = pfAcc; if (!a) return;
  const friend = S.friends.indexOf(a) >= 0, rm = remarkOf(a);
  $('pf-av').innerHTML = avatarHTML(nickOf(a), avatarOf(a), isOnline(a), a);
  const coverEl = $('pf-cover');
  const _pm = profileMetaCache[a];
  const _hasKnownCover = !!(S.profiles[a] && (S.profiles[a]._at || typeof S.profiles[a].cover_url === 'string')) || !!_pm;
  if (coverEl) {
    const cu = (S.profiles[a] && typeof S.profiles[a].cover_url === 'string' ? S.profiles[a].cover_url : '') || (_pm && _pm.c) || '';
    const _scu = safeCssBgUrl(disp(cu));
    if (_scu) {
      if (coverEl.dataset.cu !== _scu) {
        coverEl.dataset.cu = _scu;
        const _applyCov = function () {
          if (pfAcc !== a || coverEl.dataset.cu !== _scu) return;
          coverEl.style.background = ''; coverEl.style.backgroundImage = 'url("' + _scu + '")';
          coverEl.style.backgroundPosition = 'center'; coverEl.style.backgroundSize = 'cover'; coverEl.style.backgroundRepeat = 'no-repeat';
        };
        const _im = new Image(); _im.onload = _applyCov;
        _im.onerror = function () { if (pfAcc === a && coverEl.dataset.cu === _scu) { coverEl.style.backgroundImage = ''; const h = hueOf(a); coverEl.style.background = 'linear-gradient(135deg,hsl(' + h + ',68%,62%),hsl(' + ((h + 55) % 360) + ',70%,52%))'; } };
        _im.src = _scu;
        if (_im.complete && _im.naturalWidth) _applyCov();
        else { coverEl.style.backgroundImage = ''; coverEl.style.background = 'var(--surface2)'; }
      }
    } else if (!_hasKnownCover) {
      delete coverEl.dataset.cu;
      coverEl.style.backgroundImage = ''; coverEl.style.background = 'var(--surface2)';
    } else {
      delete coverEl.dataset.cu;
      coverEl.style.backgroundImage = ''; const h = hueOf(a); coverEl.style.background = 'linear-gradient(135deg,hsl(' + h + ',68%,62%),hsl(' + ((h + 55) % 360) + ',70%,52%))';
    }
  }
  $('pf-name').textContent = peerName(a);
  $('pf-sub').innerHTML = (rm ? '<div>昵称：' + esc(nickOf(a)) + '</div>' : '') + '<div>账号：@' + esc(a) + '</div><div class="pf-on' + (isOnline(a) ? ' on' : '') + '">' + (isOnline(a) ? '在线' : '离线') + '</div>';
  const sg = ((S.profiles[a] && typeof S.profiles[a].signature === 'string' ? S.profiles[a].signature : '') || (_pm && _pm.s) || '').trim();
  const se = $('pf-sign'); if (se) { se.textContent = sg; se.style.display = sg ? '' : 'none'; }
  $('pf-remark').textContent = rm ? '修改备注' : '设置备注';
  const mpb = $('pf-mperm');
  if (mpb) { const p = mpOf(a); mpb.textContent = '朋友圈权限' + (p.h && p.s ? '：不让对方看、不看对方' : p.h ? '：不让对方看' : p.s ? '：不看对方' : ''); }
  ['pf-chat', 'pf-voice', 'pf-video', 'pf-remark', 'pf-mperm', 'pf-del'].forEach(id => { const el = $(id); if (el) el.style.display = friend ? '' : 'none'; });
  const blkBtn = $('pf-block');
  if (blkBtn) { blkBtn.style.display = a !== ME() ? '' : 'none'; blkBtn.textContent = isBlocked(a) ? '解除拉黑' : '拉黑'; }
  const addBtn = $('pf-add');
  if (addBtn) {
    const self = a === ME();
    addBtn.style.display = (!friend && !self && !isBlocked(a)) ? '' : 'none';
    addBtn.dataset.acc = a;
    addBtn.disabled = false;
    addBtn.textContent = '加好友';
  }
}
function pfCall(video) {
  const a = pfAcc; closeProfile(); if (!a) return;
  if (S.call) { toast('正在通话中'); return; }
  openConv(convKeyOf(ME(), a), a); setTimeout(() => startCall(video), 60);
}

/* ---- 上传进度：直接调用 Storage 接口（格式和官方库对文件的做法一样）才能拿到进度；出问题就退回官方库上传 ---- */
function xhrUpload(path, blob, ct, tok, onPct) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    let settled = false, stallT = 0;
    const clearStall = () => { if (stallT) { clearTimeout(stallT); stallT = 0; } };
    const done = (ok, val) => { if (settled) return; settled = true; clearStall(); if (ok) res(val); else rej(val); };
    const bumpStall = () => {
      clearStall();
      stallT = setTimeout(() => { const e = new Error('上传超时'); e.status = 0; done(false, e); try { x.abort(); } catch (x2) {} }, 30000);
    };
    x.open('POST', API_URL + '/storage/v1/object/chat-media/' + path.split('/').map(encodeURIComponent).join('/'));
    x.setRequestHeader('Authorization', 'Bearer ' + tok); x.setRequestHeader('apikey', SUPABASE_KEY); x.setRequestHeader('x-upsert', 'false');
    if (x.upload) x.upload.onprogress = e => { bumpStall(); if (e.lengthComputable && e.total > 0) onPct(e.loaded / e.total); };
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) { done(true); return; }
      let j = {}; try { j = JSON.parse(x.responseText || '{}'); } catch (e) {}
      const err = new Error(j.message || j.error || ('HTTP ' + x.status)); err.status = x.status; err.statusCode = String(j.statusCode || x.status); done(false, err);
    };
    x.onerror = () => { const e = new Error('Failed to fetch'); e.status = 0; done(false, e); };
    x.onabort = x.onerror;
    const fd = new FormData(); fd.append('cacheControl', '31536000');
    fd.append('', ct && blob.type !== ct ? new Blob([blob], { type: ct }) : blob);
    bumpStall();
    x.send(fd);
  });
}
const tooBigErr = e => !!e && (e.status === 413 || String(e.statusCode) === '413' || /maximum allowed size|exceeded|too large/i.test(String(e.message || '')));
let upLastAt = {};
function upPct(m, f) {   // 更新气泡上的百分比（只改那几个字，不重画）
  const pct = Math.max(0, Math.min(100, Math.floor(f * 100))); if (m._pct === pct) return;
  if (pct < 100 && now() - (upLastAt[m.id] || 0) < 150) return; upLastAt[m.id] = now(); m._pct = pct;
  const el = msgElOf(m.id); if (!el) return;
  const t = pct >= 100 ? '处理中…' : '上传中 ' + pct + '%';
  el.querySelectorAll('.vup, .uppct, .fup').forEach(x => { x.textContent = t; });
  const bar = el.querySelector('.upbar i'); if (bar) bar.style.width = pct + '%';
}

/* ---- 存储快满提醒：两个人一共用了多少（需要 setup-v7.sql） ---- */
const ST_QUOTA = 1e9;   // 免费版 1 GB，按 10 亿字节算（偏保守，宁可早一点提醒）
const fmtDec = b => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB';   // 和 1 GB 用同一种算法显示
let stAt = 0;
async function checkStorage(force) {
  if (!sb || !S.me || S.v7 !== true || (!force && now() - stAt < 10 * 60000)) return;
  stAt = now();
  const generation = accountGeneration;
  try {
    const { data, error } = await sb.rpc('storage_used');
    if (generation !== accountGeneration) return;
    if (error) { if (isMissingFn(error)) S.v7 = false; else logErr('storage_used', error); return; }
    S.stUsed = Math.max(0, +data || 0);
    const r = S.stUsed / ST_QUOTA, day = new Date().toISOString().slice(0, 10), key = 'ch2stwarn:' + (S.uid || '');
    if (r >= 0.8 && LS.get(key, '') !== day && $('store-box').style.display !== 'block') {
      LS.set(key, day);
      openActs('存储空间快满了：所有账号共用了 ' + Math.round(r * 100) + '%（约 ' + fmtDec(S.stUsed) + ' / 1 GB）\n满了以后图片、视频、文件都会发不出去', [
        { label: '管理已发送附件', fn: () => { if (generation !== accountGeneration) return; document.querySelector('.app-nav button[data-tab=me]').click(); loadStore(); } },
        { label: '知道了', fn: null }]);
    }
  } catch (e) { logErr('storage_used', e); }
}

/* ---- 导出聊天记录：当前聊天的全部消息存成一个网页文件 ---- */
let exporting = false;
function visibleExportRows(rows, uid) {
  // 在生成文件的这一刻读取本账号的删除记录，涵盖冷启动和其他标签页的操作。
  let ids, cleared;
  try {
    ids = JSON.parse(localStorage.getItem('ch2del:' + uid) || '[]');
    cleared = JSON.parse(localStorage.getItem('ch2clr:' + uid) || '{}');
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') ||
        !cleared || typeof cleared !== 'object' || Array.isArray(cleared) ||
        !Object.values(cleared).every(value => Number.isFinite(value) && value >= 0)) throw Error();
  } catch (e) { throw Error('无法读取这台设备的删除记录，请稍后重试'); }
  const deleted = new Set([...hidden, ...ids]);
  const recalls = new Map(), visible = [];
  for (const r of rows) {
    const conv = r.conv_key;
    const cutoff = Math.max(clrOf(conv), cleared[conv] || 0);
    if (deleted.has(String(r.id)) || (cutoff > 0 && Date.parse(r.created_at) <= cutoff)) continue;
    if (!recalls.has(conv)) recalls.set(conv, recallMap(conv, true));
    if (r.type === 'recalled' || Object.prototype.hasOwnProperty.call(recalls.get(conv), r.id)) {
      const clean = { ...r, type: 'recalled', body: '' };
      for (const field of ['dur', 'cover', 'mentions', 'edited_at']) {
        if (field in clean) clean[field] = null;
      }
      visible.push(clean);
    } else visible.push(r);
  }
  return visible;
}
async function exportChat(conv) {
  if (exporting || !S.uid || !S.me || !conv) return; exporting = true;
  const uid = S.uid, generation = accountGeneration, peer = peerOf(conv, ME()), MAX = 20000;
  toast('正在导出聊天记录…');
  try {
    const all = []; let cur = null, truncated = false;
    for (let page = 0; page < 25; page++) {
      let q = sb.from('messages').select('id,conv_key,from_acc,to_acc,type,body,dur,created_at').eq('conv_key', conv)
        .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1000);
      q = beforeMessage(q, cur);
      const { data, error } = await q;
      if (generation !== accountGeneration) return;
      if (error) throw error;
      const rows = data || [];
      rows.forEach(r => { if (all.length < MAX) all.push(r); });
      if (all.length >= MAX) { truncated = true; break; }
      if (rows.length < 1000) break;
      cur = rows[rows.length - 1];
      if (page % 4 === 3) { toast('正在导出… 已读取 ' + all.length + ' 条'); await new Promise(r => setTimeout(r, 0)); }   // 让手机有机会喘口气、把提示画出来
    }
    toast('正在整理聊天记录…');
    await new Promise(r => setTimeout(r, 30));
    if (generation !== accountGeneration) return;
    const list = visibleExportRows(all, uid).map(rowToMsg).reverse();
    if (!list.length) { toast('这个聊天还没有可导出的消息'); return; }
    const f = new File([exportHTML(peer, list, truncated)], 'Chatter聊天记录_' + peerName(peer).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 20) + '_' + stampName().slice(8) + '.html', { type: 'text/html' });
    let can = false; try { can = !!(navigator.canShare && navigator.share && navigator.canShare({ files: [f] })); } catch (e) {}
    const more = truncated ? '，只导出了最近 ' + MAX + ' 条' : '';
    if (can) openActs('导出好了：一共 ' + list.length + ' 条消息（' + fmtSize(f.size) + '）' + more, [{ label: '保存 / 分享', fn: () => shareFile(f, true, generation) }, { label: '取消', fn: null }]);
    else { dlFile(f); toast('已开始下载（' + list.length + ' 条' + more + '）'); }
  } catch (e) { if (generation === accountGeneration) { logErr('export', e); toast(isNetErr(e) ? NET_MSG : '导出失败：' + ((e && e.message) || '请重试')); } }
  finally { if (generation === accountGeneration) exporting = false; }
}
function exportHTML(peer, list, truncated) {
  const gp = isGroupKey(peer), titleName = gp ? grpName(peer) : peerName(peer);
  const d2 = t => { const d = new Date(t); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
  const safeMediaUrl = u => { const s = String(u || ''); return (isStoreUrl(s) || /^https?:\/\//i.test(s)) ? disp(s) : ''; };
  const link = (u, t) => { const su = safeMediaUrl(u); return su ? '<a href="' + esc(su) + '" target="_blank" rel="noopener">' + esc(t) + '</a>' : esc(t); };
  const body = m => {
    switch (m.type) {
      case 'text': { const pl = parsePollMsg(m.body); if (pl) return '[投票] ' + esc(pl.q) + '（' + pl.o.map(esc).join(' / ') + '）'; const mu = parseMusicMsg(m.body); if (mu) return '[音乐] ' + esc(mu.t || '') + (mu.a ? ' - ' + esc(mu.a) : ''); const wb = parseWebMsg(m.body); if (wb) return '[网页] ' + esc(wb.t || '') + ' (' + esc(wb.u || '') + ')'; const pn = parsePlanMsg(m.body); if (pn) return '[共同计划] ' + esc(pn.t || ''); const q = parseQ(m.body); return (q.q ? '<blockquote>' + esc(String(q.q.snip || '').slice(0, 120)) + '</blockquote>' : '') + linkify(q.text).replace(/\n/g, '<br>'); }
      case 'image': { const su = safeMediaUrl(m.body); return su ? '<a href="' + esc(su) + '" target="_blank" rel="noopener"><img src="' + esc(su) + '" alt="图片" loading="lazy"></a>' : '[图片]'; }
      case 'video': return link(m.body, '[视频' + (m.dur ? ' ' + fmtDur(m.dur) : '') + '] 点开播放');
      case 'voice': { const su = safeMediaUrl(m.body); return (su ? '<audio controls preload="none" src="' + esc(su) + '"></audio> ' : '[语音] ') + (m.dur ? m.dur + '″' : ''); }
      case 'file': { const fl = parseFile(m.body); return fl ? link(fl.u, '[文件] ' + fl.n + (fl.s ? '（' + fmtSize(fl.s) + '）' : '')) : '[文件]'; }
      case 'sticker': { const b = String(m.body || ''); if (b.indexOf('e:') === 0) return '<span class="emo">' + esc(b.slice(2, 20)) + '</span>'; if (b.indexOf('t:') === 0) { const t = TMAP[b.slice(2)]; return '[表情：' + esc(t ? t[1] : '贴纸') + ']'; } return isStoreUrl(b) ? '<img class="stk" src="' + esc(disp(b)) + '" alt="表情" loading="lazy">' : '[表情]'; }
      case 'call': return '[通话' + (m.dur ? ' ' + fmtDur(m.dur) : '') + ']';
      case 'recalled': return '<i>[已撤回]</i>';
      default: return esc(previewOf(m));
    }
  };
  const visibleList = list.filter(m => !isCtrlMsg(m));
  const rows = visibleList.map(m => '<div class="m' + (m.from_acc === ME() ? ' me' : '') + '"><div class="h"><b>' + esc(m.from_acc === ME() ? (S.me.nickname || ME()) : (gp ? peerName(m.from_acc) : peerName(peer))) + '</b> <span>' + d2(m.created_at) + '</span></div><div class="b">' + body(m) + '</div></div>').join('\n');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chatter 聊天记录</title><style>' +
    'body{font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;padding:16px;background:#f5f3fb;color:#1d1a2e;max-width:720px;margin:0 auto}' +
    'header{padding:8px 0 14px;border-bottom:1px solid #ddd8ee;margin-bottom:10px}h1{font-size:19px;margin:0 0 4px}header p{margin:0;color:#6d6884;font-size:13px}' +
    '.m{padding:8px 0;border-bottom:1px solid #ebe8f4}.h{font-size:13px;color:#6d6884}.h b{color:#3a3360}.me .h b{color:#6c5ce7}.b{margin-top:2px;word-break:break-word}' +
    '.b img{max-width:240px;max-height:240px;border-radius:8px;display:block}.b img.stk{max-width:120px}.emo{font-size:40px}blockquote{margin:0 0 4px;padding:2px 8px;border-left:3px solid #c9c2ea;color:#6d6884;font-size:13px}audio{height:32px;vertical-align:middle}' +
    '</style></head><body><header><h1>' + (gp ? '群聊「' + esc(titleName) + '」的聊天记录' : '和 ' + esc(titleName) + '（@' + esc(peer) + '）的聊天记录') + '</h1><p>导出时间 ' + d2(now()) + '，一共 ' + visibleList.length + ' 条。图片、视频、语音、文件是存储空间里的链接：在“存储空间”里清理掉以后就打不开了，重要的请单独保存。</p>' + (truncated ? '<p><b>注意：</b>消息太多，只导出了最近的一部分（' + list.length + ' 条），更早的没有包含。</p>' : '') + '</header>\n' +
    rows + '\n</body></html>';
}

/* ================= 图片查看器 / 引用跳转 ================= */
let lbList = [], lbIdx = 0;
function lbShow() {
  const it = lbList[lbIdx]; if (!it) return;
  const image = $('lightbox-img');
  if (it.thumb) {
    image.src = it.thumb;
    const original = new Image();
    original.onload = () => { if (lbList[lbIdx] === it && $('lightbox').classList.contains('active')) image.src = it.url; };
    original.src = it.url;
  } else image.src = it.url;
  $('lb-count').textContent = lbList.length > 1 ? (lbIdx + 1) + ' / ' + lbList.length : '';
  $('lb-prev').style.display = lbIdx > 0 ? '' : 'none'; $('lb-next').style.display = lbIdx < lbList.length - 1 ? '' : 'none';
}
function openLightbox(id, customList) {
  lbList = Array.isArray(customList) && customList.length ? customList : S.msgs.filter(m => m.type === 'image' && !isHidden(m) && m.body).map(m => {
    const url = disp(m.body);
    return { id: m.id, url, thumb: /[#&]t=1(?:&|$)/.test(url) ? url.split('#')[0] + '.t' : '', msg: m };
  });
  $('lb-save').style.display = '';
  lbIdx = Math.max(0, lbList.findIndex(x => x.id === id));
  if (!lbList.length) return;
  lbShow(); $('lightbox').classList.add('active');
}
function closeLightbox() { $('lightbox').classList.remove('active'); $('lightbox-img').src = ''; }
function lbMove(d) { const n = lbIdx + d; if (n < 0 || n >= lbList.length) return; lbIdx = n; lbShow(); }
function bindLightbox() {
  const lb = $('lightbox'); let x0 = 0, y0 = 0, swiped = false;
  lb.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; swiped = false; }, { passive: true });
  lb.addEventListener('touchend', e => {
    const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) { swiped = true; lbMove(dx < 0 ? 1 : -1); }
  }, { passive: true });
  lb.addEventListener('click', e => {
    if (swiped) { swiped = false; return; }
    if (e.target.closest('#lb-prev')) { lbMove(-1); return; } if (e.target.closest('#lb-next')) { lbMove(1); return; }
    if (e.target.closest('#lb-save')) { const it = lbList[lbIdx], m = (it && it.msg) || (it && S.msgs.find(x => x.id === it.id)); if (m) saveMsg(m); return; }
    closeLightbox();
  });
  document.addEventListener('keydown', e => { if (!lb.classList.contains('active')) return; if (e.key === 'ArrowLeft') lbMove(-1); else if (e.key === 'ArrowRight') lbMove(1); });
}
function jumpTo(id) {
  let el = msgElOf(id);
  if (!el && S.msgs.some(x => x.id === id)) {
    S.renderLimit = Math.max(S.renderLimit || 200, S.msgs.length);
    chatRender(false);
    el = msgElOf(id);
  }
  if (!el) { gotoMsg(id); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600);
}

/* ================= 提醒：顶部横幅 / 后台系统通知 / 推送（App 关掉也能收到） ================= */
// 推送的流程：这台手机开启通知 → 把手机的推送地址登记到数据库（push_save）；
// 别人给你发消息、打电话时，对方的 App 请 Supabase 里的 chatter-push 函数推一下。
// 推不推、推什么由数据库的 push_job() 决定（必须是好友、你不在线、消息真的刚发出），网页只能“请求”，冒充不了别人。
const PUSH_FN = API_URL + '/functions/v1/chatter-push';
const NEED_V8 = '离线消息推送服务尚未开通，请联系管理员配置后开启';
const NO_FN = '通知服务连不上：Supabase 里还没有部署 chatter-push 函数，或者网络拦住了';
const IOS_NEED = 'iPhone 要先把 Chatter 添加到主屏幕（Safari 底部的分享按钮 → 添加到主屏幕），再从主屏幕的图标打开，才能开启通知；需要 iOS 16.4 以上';
const PUSH = { srv: undefined, srvAt: 0, busy: false, last: '', q: {} };
const pushKey = () => 'ch2push:' + (S.uid || '');
const pushSt = () => LS.get(pushKey(), null) || {};
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = () => /Android/i.test(navigator.userAgent || '');
const standalone = () => navigator.standalone === true || !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches);
const isAndroidApk = () => {
  if (!isAndroid()) return false;
  if (!!window.Capacitor || !!window.Android || !!window.ChatterAndroid) return true;
  const ua = navigator.userAgent || '';
  if (/MicroMessenger|QQ\/|Weibo|DingTalk|AlipayClient|Lark|Feishu|FBAN|FBAV|Instagram|Line\//i.test(ua)) return false;
  return /;\s*wv\)|\bwv\b/i.test(ua);
};
const isAndroidPwa = () => isAndroid() && standalone() && !isAndroidApk();
const isAndroidApp = () => isAndroidApk();
const notePerm = () => (window.Notification && Notification.permission) || 'default';
const NATIVE_NOTIF = { checked: false, permission: 'default', systemEnabled: false, offlinePushAvailable: false };
const isNativeNotifAllowed = () => (NATIVE_NOTIF.permission === 'granted' || NATIVE_NOTIF.permission === 'legacy_granted') && NATIVE_NOTIF.systemEnabled !== false;
const isNativeNotifShell = () => !!(window.__chatterNativeApi && (window.__chatterNativeApi.isAndroidNative() || window.__chatterNativeApi.isIosNative()));
const pushOn = () => {
  if (isNativeNotifShell()) {
    return !!pushSt().on && isNativeNotifAllowed();
  }
  return !!pushSt().on && notePerm() === 'granted' && S.v8 !== false;
};
function pushWhy() {   // 这台手机 / 浏览器能不能开通知：能就返回空字符串
  if (!window.isSecureContext) return '通知需要 https 地址';
  if (isNativeNotifShell()) return '';
  if (isIOS() && !standalone()) return IOS_NEED;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !window.Notification) {
    if (isIOS()) return '这台 iPhone 的系统太旧：要 iOS 16.4 以上才能收通知';
    if (isAndroidApp() && isNativeNotifShell()) return '';
    if (isAndroidApp()) return '当前安卓安装包内置精简网页内核，暂不支持网页系统推送；如需消息推送，请用 Chrome 或 Edge 打开网址并添加到主屏幕';
    return '这个浏览器不支持通知（微信、QQ 里打开的不行，请用 Chrome、Edge 或手机自带的浏览器）';
  }
  return '';
}
function u8(b64) {
  const s = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/'), pad = (4 - s.length % 4) % 4, bin = atob(s + '='.repeat(pad));
  const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out;
}
function sameKey(sub, pub) {
  try { const k = sub.options && sub.options.applicationServerKey; if (!k) return true; const a = new Uint8Array(k), b = u8(pub); return a.length === b.length && a.every((x, i) => x === b[i]); } catch (e) { return true; }
}
let swP = null;
function swReg() {   // 后台小助手（service worker）：只管弹通知、点通知打开聊天，不缓存页面
  if (!('serviceWorker' in navigator)) return Promise.resolve(null);
  if (!swP) swP = navigator.serviceWorker.getRegistration().then(r => r || navigator.serviceWorker.register('sw.js')).catch(e => { swP = null; logErr('sw', e); return null; });
  return swP;
}
async function swActive(ms) {
  const r = await swReg(); if (!r) throw new Error('后台小助手（service worker）装不上，请刷新页面再试');
  if (r.active) return r;
  return Promise.race([navigator.serviceWorker.ready, new Promise((_, rej) => setTimeout(() => rej(new Error('后台小助手（service worker）启动超时，请刷新页面再试')), ms || 10000))]);
}
async function fnCall(body) {
  const generation = accountGeneration;
  let tok = S.token;
  try { const r = await sb.auth.getSession(); tok = (r && r.data && r.data.session && r.data.session.access_token) || tok; } catch (e) {}
  if (!tok || generation !== accountGeneration) throw new Error('还没有登录');
  let r;
  try { r = await fetch(PUSH_FN, { method: 'POST', keepalive: body.op === 'push', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }); }
  catch (e) { const er = new Error(NO_FN); er.net = true; throw er; }
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) { const er = new Error(r.status === 404 ? NO_FN : '通知服务出错（' + r.status + '）' + ((j && (j.error || j.message || j.msg)) ? '：' + (j.error || j.message || j.msg) : '')); er.status = r.status; throw er; }
  if (generation !== accountGeneration) return {};
  PUSH.srv = true; return j || {};
}
/* ---- 网页搜索：界面在 search.js 里，第一次点放大镜才下载；这里给它提供调用服务器、弹菜单、转发这些能力 ---- */
const SEARCH_FN = API_URL + '/functions/v1/chatter-search';
async function wsCall(body, ms) {
  const generation = accountGeneration;
  let tok = S.token;
  try { const r = await sb.auth.getSession(); tok = (r && r.data && r.data.session && r.data.session.access_token) || tok; } catch (e) {}
  if (!tok || generation !== accountGeneration) return { ok: false, code: 'auth', msg: '还没有登录' };
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ac ? setTimeout(function () { try { ac.abort(); } catch (e) {} }, ms || 20000) : 0;
  let r;
  try { r = await fetch(SEARCH_FN, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: 'Bearer ' + tok }, body: JSON.stringify(body), signal: ac ? ac.signal : undefined }); }
  catch (e) { clearTimeout(t); return { ok: false, code: 'net', msg: (e && e.name === 'AbortError') ? '等太久了，网络可能不太好，再试一次' : '连不上搜索服务器，检查一下网络' }; }
  clearTimeout(t);
  let j = null; try { j = await r.json(); } catch (e) {}
  if (generation !== accountGeneration) return { ok: false, code: 'auth', msg: '账号已切换' };
  if (r.status === 404 && !(j && 'ok' in j)) return { ok: false, code: 'nofn', msg: '搜索服务器还没装好' };
  if (!j || !('ok' in j)) return { ok: false, code: r.status === 401 ? 'auth' : 'http', msg: r.status === 401 ? '登录过期了，重新登录一下' : '搜索服务器出错（' + r.status + '）' };
  return j;
}
window.__chWS = {
  call: wsCall, toast: toast, acts: openActs, form: openForm, copy: copyText, logErr: logErr,
  forward: function (text) { openForward({ type: 'text', body: String(text || '') }); },
  forwardWeb: function (obj) { const b = encWebMsg(obj); openForward({ type: 'text', body: b || ((obj && obj.t ? obj.t + '\n' : '') + (obj && obj.u || '')) }); },
  sb: function () { return sb; }, uid: function () { return S.uid; },
  link: function (u, t) { openLink(u, t); }
};
let wsLoading = false, wsThen = null, wsTok = 0, wsGen = 0;
function openWS(then) {   // then：下载好以后做什么（默认打开搜索首页）
  const go = typeof then === 'function' ? then : function () { window.ChatterSearch.open(); };
  if (window.ChatterSearch) { go(); return; }
  wsThen = go; wsGen = accountGeneration;
  if (wsLoading) return;
  const tok = ++wsTok;
  wsLoading = true;
  const slow = setTimeout(function () { if (wsLoading && tok === wsTok) toast('正在打开搜索…'); }, 500);   // 网慢的时候点了放大镜要有反应
  const s = document.createElement('script');
  s.src = 'search.js?v=' + (APP_V || '0');
  const wsDead = setTimeout(function () {
    if (!wsLoading || tok !== wsTok) return;
    clearTimeout(slow); wsLoading = false; wsThen = null; s.onload = s.onerror = null;
    try { s.remove(); } catch (e) {}
    toast('网页浏览加载超时，请重试');
  }, 15000);
  s.onload = function () {
    if (tok !== wsTok) return;
    clearTimeout(wsDead); clearTimeout(slow); wsLoading = false; const f = wsThen, g = wsGen; wsThen = null;
    if (g !== accountGeneration) return;
    if (window.ChatterSearch && f) f(); else if (!window.ChatterSearch) toast('搜索没加载出来，再点一次试试');
  };
  s.onerror = function () {
    if (tok !== wsTok) return;
    clearTimeout(wsDead); clearTimeout(slow); wsLoading = false; wsThen = null; s.onload = s.onerror = null;
    try { s.remove(); } catch (e) {}
    toast('网页浏览没加载出来，检查网络后再点一次');
  };
  document.body.appendChild(s);
}
/* ---- 音乐：界面在 music.js 里，第一次打开音乐才下载 ---- */
let muLoading = false, muThen = null, muTok = 0, muGen = 0, muQuiet = false;
function openMusic(then) {   // then：下载好以后做什么（默认打开音乐首页）
  const go = typeof then === 'function' ? then : function () { window.ChatterMusic.open(); };
  if (window.ChatterMusic) { go(); return; }
  const isQuiet = typeof then === 'function' && !!then.quiet;
  if (muLoading) {
    if (isQuiet) return;
    muThen = go; muGen = accountGeneration;
    if (muQuiet) { muQuiet = false; toast('正在打开音乐…'); }
    return;
  }
  muThen = go; muGen = accountGeneration;
  const tok = ++muTok;
  muLoading = true; muQuiet = isQuiet;
  const slow = isQuiet ? 0 : setTimeout(function () { if (muLoading && tok === muTok && !muQuiet) toast('正在打开音乐…'); }, 500);
  const s = document.createElement('script');
  s.src = 'music.js?v=' + (APP_V || '0');
  const muDead = setTimeout(function () {
    if (!muLoading || tok !== muTok) return;
    clearTimeout(slow); muLoading = false; muThen = null; s.onload = s.onerror = null;
    try { s.remove(); } catch (e) {}
    if (!muQuiet) toast('音乐加载超时，请重试');
  }, 15000);
  s.onload = function () {
    if (tok !== muTok) return;
    clearTimeout(muDead); clearTimeout(slow); muLoading = false; const f = muThen, g = muGen, q = muQuiet; muThen = null;
    if (g !== accountGeneration) return;
    if (window.ChatterMusic && f) f(); else if (!window.ChatterMusic && !q) toast('音乐没加载出来，再点一次试试');
  };
  s.onerror = function () {
    if (tok !== muTok) return;
    clearTimeout(muDead); clearTimeout(slow); muLoading = false; muThen = null; s.onload = s.onerror = null;
    try { s.remove(); } catch (e) {}
    if (!muQuiet) toast('音乐没加载出来，检查网络后再点一次');
  };
  document.body.appendChild(s);
}
function musicPause() { try { if (window.ChatterMusic) window.ChatterMusic.pause(); } catch (e) {} }
function restoreMusicLater() {   // 上次听过歌：打开 App 一会儿后在空闲时加载音乐，底部恢复迷你播放条（不自动播放、先不连 Audius）
  let has = false; try { has = !!localStorage.getItem('ch2muNow:' + S.uid); } catch (e) {}
  if (!has || window.ChatterMusic || !S.uid) return;
  const f = function () { if (window.ChatterMusic) window.ChatterMusic.restore(); }; f.quiet = true;
  const go = function () { openMusic(f); };
  if (window.requestIdleCallback) window.requestIdleCallback(go, { timeout: 6000 }); else go();
}
/* ---- 应用页（底部菜单的“应用”）：小组件 + 图标格子。以后加导航、今天去哪：在 APPS 里加一项，要小组件就在 appsWidgets 里加 ---- */
const APPS = [
  { id: 'search', name: '搜索', ic: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>', open: function () { openWS(); } },
  { id: 'music', name: '音乐', ic: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>', open: function () { openMusic(); } },
  { id: 'map', name: '导航', ic: '<circle cx="12" cy="12" r="9"/><path d="m16 8-2.5 5.5L8 16l2.5-5.5z"/>', open: function () { openNavigation(null); } },
  { id: 'where', name: '今天去哪', ic: '<path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z"/><circle cx="12" cy="11" r="2.2"/>', open: function () { openWhereToday(); } }
];
const APIC = {
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
  next: '<path d="M6 5.5v13l9-6.5z" fill="currentColor" stroke="none"/><path d="M18 5.5v13"/>',
  page: '<path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4M9.5 12h6M9.5 15.5h6"/>'
};
const apIc = function (d, w) { return '<svg class="ic" viewBox="0 0 24 24" style="width:' + (w || 22) + 'px;height:' + (w || 22) + 'px">' + d + '</svg>'; };
function apSeen() { try { const a = JSON.parse(localStorage.getItem('ch2wsSeen:' + S.uid) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function apHost(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
function apOften(list) {   // 常去的网站：浏览记录里去过最多的 4 个（搜索那边“常去的网站”同一个来源）
  const n = {}, first = {};
  list.forEach(function (x, i) { const h = apHost(x.u); if (!h) return; n[h] = (n[h] || 0) + (x.c || 1); if (!(h in first)) first[h] = i; });
  return Object.keys(n).sort(function (a, b) { return n[b] - n[a] || first[a] - first[b]; }).slice(0, 4);
}
function appsWidgets() {   // 小组件：搜索（大）、音乐、接着看
  const seen = apSeen(), often = apOften(seen), last = seen[0], n = window.ChatterMusic && window.ChatterMusic.now();
  let h = '<div class="apx-grid">';
  h += '<div class="apx wide" data-app="search" role="button"><div class="apx-h">' + apIc(APPS[0].ic, 18) + '搜索</div>' +
    '<div class="apx-search">' + apIc('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>', 18) + '<span>搜索或输入网址</span></div>' +
    (often.length ? '<div class="apx-sites">' + often.map(function (s) { return '<button type="button" data-app="site" data-u="' + esc('https://' + s + '/') + '"><i>' + esc((s.replace(/^(m|mobile|zh|en)\./, '')[0] || '?').toUpperCase()) + '</i><span>' + esc(s.replace(/\.(com|org|net|cn|io)$/, '')) + '</span></button>'; }).join('') + '</div>' : '') + '</div>';
  const mu = n
    ? '<div class="apx mu' + (last ? '' : ' wide') + '" data-app="music-now" role="button"><div class="apx-h">' + apIc(APPS[1].ic, 18) + '音乐</div>' +
      (n.art ? '<img class="apx-art" src="' + esc(n.art) + '" alt="" referrerpolicy="no-referrer" onerror="this.style.display=\'none\'">' : '<span class="apx-art">' + apIc(APPS[1].ic, 26) + '</span>') +
      '<div class="apx-meta"><b>' + esc(n.t) + '</b><small>' + esc(n.a || '') + '</small></div><div class="apx-ctl"><button type="button" data-app="music-pp" aria-label="' + (n.bili ? '停止' : (n.playing ? '暂停' : '播放')) + '">' + apIc(n.bili ? '<rect x="6" y="6" width="12" height="12" rx="2"/>' : (n.playing ? APIC.pause : APIC.play), 22) + '</button>' +
      '<button type="button" data-app="music-next" aria-label="下一首">' + apIc(APIC.next, 20) + '</button></div></div>'
    : '<div class="apx mu' + (last ? '' : ' wide') + '" data-app="music" role="button"><div class="apx-h">' + apIc(APPS[1].ic, 18) + '音乐</div><span class="apx-art">' + apIc(APPS[1].ic, 26) + '</span><div class="apx-meta"><b>听点什么</b><small>免费的独立音乐</small></div></div>';
  h += mu;
  navTripsLoad();
  for (const [peer, item] of navTrips) {
    if (item.uid !== S.uid || item.until <= Date.now() || !S.friends.includes(peer)) { navTrips.delete(peer); navTripsSave(); continue; }
    h += '<button type="button" class="apx wide" data-app="resume-map" data-peer="' + esc(peer) +
      '"><b>返回同行地图</b><small>' + esc(peerName(peer)) + '</small></button>';
  }
  if (last) h += '<div class="apx" data-app="last" role="button"><div class="apx-h">' + apIc(APIC.page, 18) + '接着看</div><span class="apx-art">' + esc(((apHost(last.u)[0]) || '?').toUpperCase()) + '</span>' +
    '<b>' + esc(last.t || apHost(last.u)) + '</b><small>' + esc(apHost(last.u)) + '</small></div>';
  return h + '</div>';
}
function renderApps() {
  const box = $('apps-body'); if (!box) return;
  setHTML(box, appsWidgets() + '<div class="ap-sec">应用</div><div class="ap-grid">' +
    APPS.map(function (a) { return '<button type="button" class="ap-ic" data-app="' + a.id + '"><span><svg class="ic" viewBox="0 0 24 24">' + a.ic + '</svg></span>' + esc(a.name) + '</button>'; }).join('') + '</div>');
}
function appsInit() {   // 应用页的点击：只绑一次
  const box = $('apps-body'); if (!box || box.dataset.on) return;
  box.dataset.on = '1';
  box.addEventListener('click', function (e) {
    const b = e.target.closest('[data-app]'); if (!b) return;
    const id = b.dataset.app;
    if (id === 'resume-map') {
      const peer = b.dataset.peer, item = navTrips.get(peer);
      if (item && item.uid === S.uid && item.until > Date.now() && S.friends.includes(peer)) openNavigation(peer, item.id, true);
      else renderApps();
      return;
    }
    if (id === 'music-pp') { e.stopPropagation(); if (window.ChatterMusic) window.ChatterMusic.toggle(); return; }
    if (id === 'music-next') { e.stopPropagation(); if (window.ChatterMusic) window.ChatterMusic.next(); return; }
    if (id === 'music-now') { if (window.ChatterMusic) window.ChatterMusic.open('now'); return; }
    if (id === 'site') { e.stopPropagation(); openLink(b.dataset.u, ''); return; }
    if (id === 'last') { const l = apSeen()[0]; if (l && l.u) openLink(l.u, l.t || ''); return; }
    const a = APPS.find(function (x) { return x.id === id; }); if (a) a.open();
  });
  window.addEventListener('chatter-music', function () { if ($('tab-apps').classList.contains('active')) renderApps(); });
}
let wsPre = false;
function preloadWS() {   // 打开 App 一会儿以后趁空闲先把搜索界面下载到手机里（后台小助手会存下来）：第一次点放大镜、聊天里的链接都不用等下载
  if (wsPre || window.ChatterSearch || wsLoading || !S.uid || navigator.onLine === false) return;
  try { if (navigator.connection && navigator.connection.saveData) return; } catch (e) { /* 读不到就照常 */ }
  wsPre = true;
  const go = function () { try { fetch('search.js?v=' + (APP_V || '0'), { credentials: 'same-origin' }).catch(function () { wsPre = false; }); } catch (e) { wsPre = false; } };
  if (window.requestIdleCallback) window.requestIdleCallback(go, { timeout: 8000 }); else go();
}
// 聊天里的网址：在 App 里打开（以前是跳到系统浏览器）。聊天图片、文件这些自己存储里的链接照旧
function openLink(u, t) { try { if (window.ChatterMusic && window.ChatterMusic.isOpen && window.ChatterMusic.isOpen()) window.ChatterMusic.closeNow(); } catch (e) {} openWS(function () { if (window.ChatterSearch.openPage) window.ChatterSearch.openPage(u, t); else window.open(u, '_blank', 'noopener'); }); }
document.addEventListener('click', function (e) {
  const a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a || a.hasAttribute('download') || a.querySelector('img,video,audio') || !a.closest('#chat-messages')) return;
  const href = a.getAttribute('href') || '';
  if (!/^https?:\/\//i.test(href) || href.indexOf(SUPABASE_URL + '/') === 0 || (PROXY_URL && href.indexOf(PROXY_URL) === 0)) return;
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return;   // 电脑上按住 Ctrl / ⌘ 点：照旧在新标签页打开
  e.preventDefault();
  const place = navPlaceHash(href);
  if (place) { openNavigation(null, null, false, place); return; }
  openLink(href);
}, true);
function navPlaceHash(href) {   // 好友发来的位置：https://…/navigation.html#lat=…&lon=…&name=…
  try { const u = new URL(href, location.href), me = new URL('navigation.html', location.href); return u.origin === me.origin && u.pathname === me.pathname && /(^|&)lat=/.test(u.hash.slice(1)) ? u.hash : ''; } catch (e) { return ''; }
}
const pushBlocked = () => S.v8 === false || (PUSH.srv === false && now() - PUSH.srvAt < 10 * 60000);
async function firePush(kind, to, ref) {   // 请推送函数给 to 推一条（对方在线、不是好友等情况由数据库判断后跳过）
  if (!S.me || pushBlocked()) return null;
  try {
    const j = await fnCall({ op: 'push', kind, to: to || null, ref: ref || null });
    PUSH.last = kind + (j.skip ? '：没推（' + ({ online: '对方在线', read: '对方已经看过', nosub: '对方没开通知', dup: '已经推过', done: '都推过了', ref: '找不到这条', friend: '不是好友', member: '不是群成员', type: '这种消息不推', to: '目标不对', auth: '登录失效' }[j.skip] || j.skip) + '）' : '：已推送到 ' + (j.sent || 0) + ' 台手机');
    return j;
  } catch (e) {
    if (e.status === 404) { PUSH.srv = false; PUSH.srvAt = now(); }
    PUSH.last = kind + '：失败'; logErr('push', e.message || e);
    return e.net || e.status >= 500 ? { retryable: true } : null;
  }
}
function pushAfterSend(m) {   // 消息已入库；同一会话短时间连续发送时只请求最近一条的通知。
  if (m && m.to_acc === ME()) return;   // 自己给自己（备忘）不用推
  if (!m || m.type === 'call' || m.type === 'recalled' || isCtrlMsg(m) || pushBlocked()) return;
  const gp = isGroupKey(m.conv);
  // 上一条的已读时间无法说明对方看过新消息，由服务端按本条消息判断。
  const key = gp ? m.conv : m.to_acc;
  const q = PUSH.q[key] || (PUSH.q[key] = {});
  q.kind = gp ? 'gmsg' : 'msg'; q.to = key; q.ref = m.id; q.msg = m;
  clearTimeout(q.t);
  const dispatch = () => { delete PUSH.q[key]; firePushRetry(q.kind, q.to, q.ref, m); };
  if (document.hidden) dispatch(); else q.t = setTimeout(dispatch, 300);
}
function firePushRetry(kind, to, ref, m) {   // 服务器说“对方在线”就先不推；对方其实刚离开的话，30 秒、80 秒后再问一次（已读了就不推）
  // 群消息：服务器按成员记录推没推过。推出去一部分时，可能还有当时在线的成员，也要过一会儿再问（服务器回“都推过了”就停）
  const generation = accountGeneration, grp = kind === 'gmsg';
  const more = j => !!j && (j.retryable || j.skip === 'online' || (grp && (j.skip === 'nosub' || (!j.skip && !j.error))));
  firePush(kind, to, ref).then(function (j) {
    if (!more(j)) return;
    let n = 0;
    const again = function () {
      n++; if (n > 2) return;
      setTimeout(async function () {
        if (generation !== accountGeneration || !S.me || pushBlocked()) return;
        if (m && !isGroupKey(m.conv)) {
          try { await fetchPeerRead(m.conv); } catch (e) {}   // 先问服务器对方读到哪了：读过就不补推（以前会在“已编辑”通知之外又补一条旧消息通知）
          if (generation !== accountGeneration || isRead(m)) return;
        }
        firePush(kind, to, ref).then(function (j2) { if (more(j2)) again(); });
      }, (PUSH.retryMs || [30000, 50000])[n - 1]);
    };
    again();
  });
}
function flushPush() {   // 发完消息马上切走 App：等不了 1.2 秒，立刻把还没发出的推送请求发掉（手机切到后台后几秒内还能发请求）
  Object.keys(PUSH.q).forEach(k => { const q = PUSH.q[k]; clearTimeout(q.t); delete PUSH.q[k]; firePushRetry(q.kind, q.to, q.ref, q.msg); });
}
async function pushPub() {
  const j = await fnCall({ op: 'key' });
  if (!j.pub) throw new Error(NO_FN);
  LS.set('ch2pushpub', j.pub); return j.pub;
}
async function pushSave(sub, pv) {
  const j = sub.toJSON ? sub.toJSON() : sub, k = (j && j.keys) || {};
  const { error } = await sb.rpc('push_save', { p_endpoint: j.endpoint, p_p256dh: k.p256dh, p_auth: k.auth, p_preview: pv !== false });
  if (error) { if (isMissingFn(error)) { S.v8 = false; throw new Error(NEED_V8); } throw new Error('登记这台手机失败：' + (error.message || error.code)); }
}
function subErr(e) {
  const s = String((e && (e.name + ' ' + e.message)) || e);
  if (/AbortError|push service|Registration failed/i.test(s)) return '连不上手机的推送服务，请换个网络再试';
  if (/NotAllowed|denied|permission/i.test(s)) return '没有通知权限：要在系统设置里允许 Chatter 发通知';
  return (e && e.message) || '开启失败';
}
async function pushSubscribe(expectedGen, expectedIntent) {
  const gen = expectedGen == null ? accountGeneration : expectedGen;
  const intent = expectedIntent == null ? _notifIntentEpoch : expectedIntent;
  const stillValid = () => notifIntentIsCurrent(gen, intent);
  const cleanupStaleSub = async (sub) => {
    if (!shouldCompensatePushRemove(gen, sub && sub.endpoint)) return;
    try { if (sb && S.v8 !== false) await sb.rpc('push_remove', { p_endpoint: sub.endpoint }); } catch (e) {}
    try { if (sub && sub.unsubscribe) await sub.unsubscribe(); } catch (e) {}
  };
  if (!stillValid()) return;
  if (S.v8 !== true) { await checkSchema(true); if (!stillValid()) return; if (S.v8 === false) throw new Error(NEED_V8); }
  const pub = await pushPub(); if (!stillValid()) return;
  const reg = await swActive(); if (!stillValid()) return;
  let sub = await reg.pushManager.getSubscription(); if (!stillValid()) return;
  if (sub && !sameKey(sub, pub)) { try { await sub.unsubscribe(); } catch (e) {} if (!stillValid()) return; sub = null; }
  if (!sub) { try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8(pub) }); } catch (e) { logErr('subscribe', e); throw new Error(subErr(e)); } }
  if (!stillValid()) { await cleanupStaleSub(sub); return; }
  const pv = !hideMsgPreview();
  await enqueuePushWrite(async () => {
    if (!stillValid()) return;
    await pushSave(sub, pv);
  });
  if (!stillValid()) { await cleanupStaleSub(sub); return; }
  LS.set(pushKey(), { on: 1, ep: sub.endpoint, pv, at: now() });
  const j = await firePush('test'); if (!stillValid()) return;
  toast(j && j.sent ? '通知已开启，测试通知几秒内会弹出来' : j && j.skip === 'dup' ? '通知已开启' : '通知已开启，但测试通知没发出去' + (j && j.codes ? '（推送服务回应 ' + j.codes.join('、') + '）' : PUSH.srv === false ? '：' + NO_FN : ''));
}
let _notifIntentEpoch = 0;
let _notifSyncEpoch = 0;
let _notifBusyOwner = 0;
let _notifPvEpoch = 0;
let _notifPvBusyOwner = 0;
let _pushWriteChain = Promise.resolve();
function enqueuePushWrite(task) {
  const next = _pushWriteChain.then(task, task);
  _pushWriteChain = next.catch(() => {});
  return next;
}
function notifIntentIsCurrent(gen, intentEpoch) {
  return gen === accountGeneration && intentEpoch === _notifIntentEpoch;
}
function notifSyncIsCurrent(gen, syncEpoch, intentAtStart, pvEpochAtStart) {
  return gen === accountGeneration && syncEpoch === _notifSyncEpoch && intentAtStart === _notifIntentEpoch && _notifBusyOwner === 0 && (pvEpochAtStart == null || pvEpochAtStart === _notifPvEpoch);
}
function shouldCompensatePushRemove(expectedGen, endpoint) {
  // MOB-R9-01: Only compensate-delete if still on the SAME account AND user explicitly disabled notifications (on === 0).
  // Never delete a live registration when superseded by a newer sync, re-enabled, or switched to another account.
  return expectedGen === accountGeneration && !!endpoint && !pushSt().on;
}
function resetNativeNotifState() {
  _notifIntentEpoch++;
  _notifSyncEpoch++;
  _notifPvEpoch++;
  _notifPvBusyOwner = 0;
  _notifBusyOwner = 0;
  _pushWriteChain = Promise.resolve();
  NATIVE_NOTIF.checked = false;
  NATIVE_NOTIF.permission = 'default';
  NATIVE_NOTIF.systemEnabled = false;
  NATIVE_NOTIF.channelEnabled = true;
  NATIVE_NOTIF.offlinePushAvailable = false;
  PUSH.busy = false;
}
function applyNativeNotifState(nst) {
  if (!nst || typeof nst !== 'object') return false;
  NATIVE_NOTIF.checked = true;
  NATIVE_NOTIF.permission = nst.permission || 'denied';
  NATIVE_NOTIF.systemEnabled = nst.systemEnabled !== false && nst.channelEnabled !== false;
  NATIVE_NOTIF.channelEnabled = nst.channelEnabled !== false;
  NATIVE_NOTIF.offlinePushAvailable = nst.offlinePushAvailable === true;
  return true;
}
function pushEnableClick() {   // 必须在点击里直接请求权限（iPhone 的要求），中间不能先等别的
  if (isNativeNotifShell()) {
    if (_notifBusyOwner !== 0) return; // 防止重复点击导致并发权限弹窗与 busy 所有权冲突
    const gen = accountGeneration;
    const intentEpoch = ++_notifIntentEpoch;
    _notifSyncEpoch++; // 主动操作立即作废此前在途被动同步，反之被动同步绝不取消主动操作
    _notifBusyOwner = intentEpoch;
    PUSH.busy = true; paintPush();
    Promise.resolve(window.__chatterNativeApi.requestNotificationPermission()).then(async st => {
      if (!notifIntentIsCurrent(gen, intentEpoch)) return;
      if (!st || typeof st !== 'object' || st.timeout === true) {
        try {
          const cur = await window.__chatterNativeApi.getNotificationState();
          if (notifIntentIsCurrent(gen, intentEpoch)) applyNativeNotifState(cur);
        } catch (e) {}
        if (notifIntentIsCurrent(gen, intentEpoch)) toast('等待系统通知权限超时，已保留原设置；请重试或到系统设置查看');
        return;
      }
      if (!applyNativeNotifState(st)) return;
      const latest = pushSt();
      const ok = isNativeNotifAllowed();
      if (ok) {
        LS.set(pushKey(), Object.assign({}, latest, { on: 1, pv: latest.pv !== false, nativeLocal: true }));
        toast('已开启安卓原生本地提醒（App 活跃期有效；远程离线推送尚未开通）');
      } else {
        LS.set(pushKey(), Object.assign({}, latest, { on: 0, pv: latest.pv !== false, nativeLocal: false }));
        toast(st.channelEnabled === false
          ? '系统消息通知渠道已关闭，请在系统通知设置中重新开启「消息提醒」渠道'
          : '未获得系统通知权限，请在系统设置中开启 Chatter 通知');
        if (st && st.permission && st.permission !== 'prompt' && window.__chatterNativeApi.openNotificationSettings) {
          window.__chatterNativeApi.openNotificationSettings();
        }
      }
    }).catch(e => { if (notifIntentIsCurrent(gen, intentEpoch)) { logErr('native-push-enable', e); toast('通知权限申请失败'); } })
      .finally(() => {
        if (_notifBusyOwner === intentEpoch) {
          _notifBusyOwner = 0;
          PUSH.busy = false;
          if (gen === accountGeneration) paintPush();
        }
      });
    return;
  }
  const why = pushWhy(); if (why) { toast(why); paintPush(); return; }
  if (_notifBusyOwner !== 0) return;
  const gen = accountGeneration;
  const intentEpoch = ++_notifIntentEpoch;
  _notifSyncEpoch++;
  _notifBusyOwner = intentEpoch;
  const pp = notePerm() === 'granted' ? Promise.resolve('granted') : new Promise(res => { const r = Notification.requestPermission(res); if (r && r.then) r.then(res, () => res('default')); });
  PUSH.busy = true; paintPush();
  pp.then(perm => {
    if (!notifIntentIsCurrent(gen, intentEpoch)) return;
    if (perm === 'granted') return pushSubscribe(gen, intentEpoch);
    toast(perm === 'denied' ? '你没有允许通知。要开的话，到系统设置里允许 Chatter 发通知' : '没有允许通知');
  }).catch(e => { if (notifIntentIsCurrent(gen, intentEpoch)) { logErr('push-enable', e); toast(e.message || '开启失败'); } })
    .finally(() => {
      if (_notifBusyOwner === intentEpoch) {
        _notifBusyOwner = 0;
        PUSH.busy = false;
        if (gen === accountGeneration) paintPush();
      }
    });
}
async function pushDisable(quiet) {
  const generation = accountGeneration;
  const intentEpoch = ++_notifIntentEpoch;
  _notifSyncEpoch++;
  _notifBusyOwner = 0;
  PUSH.busy = false;
  const st = pushSt(); LS.set(pushKey(), Object.assign({}, st, { on: 0, nativeLocal: false }));
  if (isNativeNotifShell()) {
    paintPush();
    let cleared = false;
    try {
      const _me = ME();
      const ack = await window.__chatterNativeApi.clearAccountNotifications(_me ? String(_me) : '');
      cleared = !!(ack && ack.ok === true);
    } catch (e) { cleared = false; }
    if (!notifIntentIsCurrent(generation, intentEpoch)) return;
    paintPush();
    if (!quiet) {
      toast(cleared
        ? '安卓本地通知已关闭，通知栏旧提醒已清理（App 开着时顶部的横幅提醒还在）'
        : '安卓本地通知开关已关闭，但通知栏旧提醒清理未确认（稍后可手动清除）');
    }
    return;
  }
  paintPush();
  try {
    const reg = await swReg(), sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null, ep = (sub && sub.endpoint) || st.ep;
    if (!notifIntentIsCurrent(generation, intentEpoch)) return;
    // Browser unsubscribe also stops delivery when the API is offline.
    const remove = ep && sb && S.v8 !== false ? sb.rpc('push_remove', { p_endpoint: ep }) : null;
    const results = await Promise.allSettled([remove, sub && sub.unsubscribe()]);
    results.forEach(r => { if (r.status === 'rejected' || r.value?.error) logErr('push-off', r.reason || r.value.error); });
    if (reg && reg.getNotifications) (await reg.getNotifications()).forEach(n => n.close());
  } catch (e) { logErr('push-off', e); }
  if (!notifIntentIsCurrent(generation, intentEpoch)) return;
  paintPush(); if (!quiet) toast('通知已关闭（App 开着时顶部的横幅提醒还在）');
}
let _pushPvBusy = false;
async function pushTogglePreview() {
  if (_notifPvBusyOwner !== 0) return;
  const gen = accountGeneration, intentAtStart = _notifIntentEpoch, pvEpoch = ++_notifPvEpoch;
  _notifPvBusyOwner = pvEpoch;
  _pushPvBusy = true;
  _notifSyncEpoch++; // PRIV-R10-01: Active privacy change immediately supersedes any passive pushSync
  const st = pushSt(), pv = st.pv === false;
  if (isNativeNotifShell()) {
    LS.set(pushKey(), Object.assign({}, st, { pv: pv }));
    LS.set('ch2hideBanner', !pv);
    if (_notifPvBusyOwner === pvEpoch) { _notifPvBusyOwner = 0; _pushPvBusy = false; }
    if (typeof window.__chatterPaintPriv === 'function') window.__chatterPaintPriv();
    paintPush();
    toast(pv ? '本地通知将显示消息内容' : '本地通知已隐藏消息正文');
    return;
  }
  // PRIV-R10-01: Record user privacy intent locally with pvDirty=true immediately so failure/reload compensates toward user's latest choice.
  LS.set(pushKey(), Object.assign({}, st, { pv, pvDirty: true }));
  try {
    const reg = await swActive(), sub = await reg.pushManager.getSubscription();
    if (!notifIntentIsCurrent(gen, intentAtStart) || pvEpoch !== _notifPvEpoch || !pushSt().on) return;
    if (!sub) throw new Error('这台手机的通知登记丢了，请先关闭再重新开启');
    // PRIV-R10-01: Serialize server pushSave writes so an in-flight passive pushSync(pv=true) ALWAYS settles BEFORE active pushSave(pv=false) is sent.
    const writeRes = await enqueuePushWrite(async () => {
      if (!notifIntentIsCurrent(gen, intentAtStart) || pvEpoch !== _notifPvEpoch || !pushSt().on) return { skipped: true };
      await pushSave(sub, pv);
      return { skipped: false };
    });
    if (writeRes && writeRes.skipped) return;
    if (!notifIntentIsCurrent(gen, intentAtStart) || !pushSt().on) {
      if (shouldCompensatePushRemove(gen, sub && sub.endpoint)) {
        try { if (sb && S.v8 !== false) await sb.rpc('push_remove', { p_endpoint: sub.endpoint }); } catch (e) {}
      }
      return;
    }
    if (pvEpoch !== _notifPvEpoch) return;
    const latest = pushSt();
    LS.set(pushKey(), Object.assign({}, latest, { pv, pvDirty: false, ep: sub.endpoint, at: now() }));
    LS.set('ch2hideBanner', !pv);
    setBtnVal('btn-hide-banner', '横幅藏正文', !pv ? '开' : '关');
    toast(pv ? '通知与应用内横幅均会显示消息内容' : '通知与应用内横幅均只显示“发来一条新消息”，不显示内容');
  } catch (e) { if (notifIntentIsCurrent(gen, intentAtStart)) toast(e.message || '没改成功'); }
  finally { if (_notifPvBusyOwner === pvEpoch) { _notifPvBusyOwner = 0; _pushPvBusy = false; } }
  paintPush();
}
async function pushSync() {   // 每次打开 App：确认这台手机的登记还在（系统换了推送地址、隔几天刷新一次）
  const generation = accountGeneration; if (!S.me) return;
  if (isNativeNotifShell()) {
    if (_notifBusyOwner !== 0) return; // 主动权限申请进行中，被动同步不介入
    const syncEpoch = ++_notifSyncEpoch;
    const intentAtStart = _notifIntentEpoch;
    const pvEpochAtStart = _notifPvEpoch;
    try {
      const nst = await window.__chatterNativeApi.getNotificationState();
      if (!notifSyncIsCurrent(generation, syncEpoch, intentAtStart, pvEpochAtStart)) return;
      if (applyNativeNotifState(nst)) {
        const latest = pushSt();
        if (latest.on && !isNativeNotifAllowed()) {
          LS.set(pushKey(), Object.assign({}, latest, { on: 0, nativeLocal: false }));
        }
      }
      paintPush();
    } catch (e) { logErr('native-push-sync', e); }
    return;
  }
  if (_notifBusyOwner !== 0 || _notifPvBusyOwner !== 0) return;
  const st0 = pushSt();
  if (!st0.on || !sb) return;
  const syncEpoch = ++_notifSyncEpoch;
  const intentAtStart = _notifIntentEpoch;
  const pvEpochAtStart = _notifPvEpoch;
  const stillSyncValid = () => notifSyncIsCurrent(generation, syncEpoch, intentAtStart, pvEpochAtStart) && !!pushSt().on;
  if (notePerm() !== 'granted') {   // 在系统设置里把通知关掉了
    const latest = pushSt();
    LS.set(pushKey(), Object.assign({}, latest, { on: 0 }));
    if (latest.ep && S.v8 !== false) sb.rpc('push_remove', { p_endpoint: latest.ep }).then(() => {}, () => {});
    paintPush(); return;
  }
  if (S.v8 === false) return;
  try {
    const reg = await swActive(15000);
    if (!stillSyncValid()) return;
    let sub = await reg.pushManager.getSubscription();
    if (!stillSyncValid()) return;
    if (!sub) {
      const pub = LS.get('ch2pushpub', null) || await pushPub();
      if (!stillSyncValid()) return;
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: u8(pub) });
      if (!stillSyncValid()) {
        try { await sub.unsubscribe(); } catch (e) {}
        return;
      }
    }
    const preSave = pushSt();
    if (!stillSyncValid()) return;
    if (preSave.pvDirty || sub.endpoint !== preSave.ep || now() - (preSave.at || 0) > 3 * 86400000) {
      const writeRes = await enqueuePushWrite(async () => {
        if (!stillSyncValid()) return { skipped: true, sentPv: preSave.pv !== false };
        const curSt = pushSt();
        const sentPv = curSt.pv !== false;
        await pushSave(sub, sentPv);
        return { skipped: false, sentPv };
      });
      if (writeRes && writeRes.skipped) return;
      if (!stillSyncValid()) {
        // MOB-R9-01: Only compensate push_remove when user explicitly disabled on the same account; never delete when superseded by a newer sync!
        if (shouldCompensatePushRemove(generation, sub && sub.endpoint)) {
          try { if (sb && S.v8 !== false) await sb.rpc('push_remove', { p_endpoint: sub.endpoint }); } catch (e) {}
        } else if (generation === accountGeneration && pushSt().on && (pushSt().pv !== false) !== writeRes.sentPv && _notifPvBusyOwner === 0) {
          // PRIV-R10-01: If privacy state diverged while passive sync was in flight and no active toggle is already queued, compensate server to latest pv.
          const desiredPv = pushSt().pv !== false;
          try {
            await enqueuePushWrite(async () => {
              if (generation === accountGeneration && pushSt().on) await pushSave(sub, desiredPv);
            });
          } catch (e) {
            if (generation === accountGeneration) LS.set(pushKey(), Object.assign({}, pushSt(), { pvDirty: true }));
          }
        }
        return;
      }
      const postSave = pushSt();
      const pvMatches = (postSave.pv !== false) === writeRes.sentPv;
      LS.set(pushKey(), Object.assign({}, postSave, { pvDirty: pvMatches ? false : true, ep: sub.endpoint, at: now() }));
    }
  } catch (e) { if (notifSyncIsCurrent(generation, syncEpoch, intentAtStart, pvEpochAtStart)) logErr('push-sync', e.message || e); }
}
async function pushLogout() {   // 退出登录：这台手机不再收这个账号的通知
  const st = pushSt(); if (!st.on && !st.ep) return;
  await Promise.race([pushDisable(true), new Promise(r => setTimeout(r, 2500))]);
}
function paintPush() {
  const btn = $('btn-notify'); if (!btn) return;
  const on = pushOn();
  setBtnVal('btn-notify', '消息通知', on ? '开' : '关');
  const box = $('notify-box'); if (!box || box.style.display !== 'block') return;
  const st = pushSt();
  if (isNativeNotifShell()) {
    const allowed = isNativeNotifAllowed();
    let nt = '';
    if (PUSH.busy) nt = '正在申请安卓系统通知权限…';
    else if (on) nt = '已开启安卓原生本地提醒（App 活跃期有效；远程离线推送尚未开通）' + (st.pv === false ? '（隐藏消息内容）' : '');
    else if (NATIVE_NOTIF.checked && !allowed) nt = '系统通知权限未开启，请点下方开启或在系统设置中允许 Chatter 通知（当前仅支持本地提醒，远程离线推送尚未开通）';
    else nt = '未开启。开启后可在安卓系统通知栏显示本地提醒（远程离线推送尚未开通）';
    $('nt-state').textContent = nt;
    $('nt-on').style.display = !on ? '' : 'none'; $('nt-on').disabled = PUSH.busy;
    ['nt-test', 'nt-pv', 'nt-off'].forEach(id => { $(id).style.display = on ? '' : 'none'; });
    $('nt-pv').textContent = '通知显示内容：' + (st.pv === false ? '关' : '开');
    $('nt-tip').textContent = '说明：当前安卓原生壳支持系统通知权限、通知渠道与本地提醒；App 被系统彻底结束后的远程离线推送尚未接入。';
    return;
  }
  const why = pushWhy(), perm = notePerm();
  let t;
  if (PUSH.busy) t = '正在开启…';
  else if (why) t = '' + why;
  else if (perm === 'denied') t = '之前点了“不允许”。' + (isIOS() ? '打开 iPhone 的“设置 → 通知 → Chatter”，打开“允许通知”' : '在浏览器的“网站设置 → 通知”里找到这个网址，改成“允许”') + '，再回来点“开启通知”';
  else if (S.v8 === false) t = '' + NEED_V8;
  else if (on && PUSH.srv === false) t = '' + NO_FN;
  else if (on) t = '已开启：App 关掉以后，新消息、来电和好友请求也会弹通知' + (st.pv === false ? '（通知里不显示消息内容）' : '');
  else t = '还没开启。开启后，App 关掉也能收到新消息、来电和好友请求的提醒';
  $('nt-state').textContent = t;
  const can = !why && perm !== 'denied';
  $('nt-on').style.display = !on && can ? '' : 'none'; $('nt-on').disabled = PUSH.busy;
  ['nt-test', 'nt-pv', 'nt-off'].forEach(id => { $(id).style.display = on ? '' : 'none'; });
  $('nt-pv').textContent = '通知显示内容：' + (st.pv === false ? '关' : '开');
  const tips = [];
  if (isIOS()) tips.push('iPhone：需要 iOS 16.4 以上，并且要从主屏幕的图标打开 Chatter。');
  else if (isAndroid()) tips.push('安卓：有的安卓手机收不到网页通知；App 开着时仍然会有顶部横幅提醒。');
  tips.push('App 开着的时候，别的聊天来了消息会在屏幕顶部弹横幅，不开通知也有。');
  $('nt-tip').textContent = tips.join('\n');
}
function pushDiag() {
  const why = pushWhy();
  if (S.v8 === false) return '[备用] App 关掉后的消息 / 来电通知：' + NEED_V8;
  if (PUSH.srv === false) return '' + NO_FN;
  if (pushOn()) return '通知已开启（这台手机）' + (PUSH.last ? '；最近一次请求推送：' + PUSH.last : '');
  if (why) return '[备用] 通知：' + why;
  return '[说明] 通知还没开启（我 → 消息通知）' + (PUSH.last ? '；最近一次请求推送：' + PUSH.last : '');
}

/* ---- App 开着：顶部横幅；App 在后台但还没被系统关掉：系统通知（没开推送时才弹，免得一条弹两次） ---- */
async function localNote(title, body, tag, url, call, force) {
  const _me = ME();
  if (isNativeNotifShell() && _me) {
    if (!force && !call && !pushSt().on) return false;
    try {
      const res = await window.__chatterNativeApi.notifyLocal({
        accountHash: String(_me),
        convId: String(tag || ''),
        title: String(title || 'Chatter'),
        body: String(body || ''),
        hidePreview: typeof hideMsgPreview === 'function' ? !!hideMsgPreview() : false
      });
      if (res && res.posted === true) return true;
    } catch (e) {}
    return false;
  }
  if (notePerm() !== 'granted') return;
  if (!force && tag && window.__chRecentPushed && (now() - (window.__chRecentPushed[tag] || 0) < 4000)) return;
  try {
    const opt = { body, tag, renotify: true, icon: 'icon-192.png', badge: 'badge-96.png', data: { url }, requireInteraction: !!call };
    const r = await swReg();
    if (r && r.showNotification) await r.showNotification(title, opt); else new Notification(title, opt);
  } catch (e) { logErr('note', e); }
}
async function closeNotes(pred) {
  try { const r = await swReg(); if (!r || !r.getNotifications) return; (await r.getNotifications()).forEach(n => { if (pred(n.tag || '')) n.close(); }); } catch (e) {}
}
let nbT = 0, nbCur = null;
function showNBar(o) {   // o: { key, acc, title, body, go }
  const el = $('nbar'); if (!el) return;
  if (nbCur && nbCur.key === o.key && el.classList.contains('show')) { o.n = (nbCur.n || 1) + 1; } else o.n = 1;
  nbCur = o;
  el.querySelector('.nb-av').innerHTML = avatarHTML(o.av || o.title, avatarOf(o.acc), false, o.acc);
  el.querySelector('.nb-name').textContent = o.title;
  const hideTxt = hideMsgPreview() && o.key && (/^(?:m:|g:)/.test(o.key));
  el.querySelector('.nb-body').textContent = (o.n > 1 ? '[' + o.n + '条] ' : '') + (hideTxt ? '发来一条新消息' : o.body);
  el.classList.add('show'); el.setAttribute('aria-hidden', 'false');
  clearTimeout(nbT); nbT = setTimeout(hideNBar, 4500);
}
function hideNBar() { clearTimeout(nbT); const el = $('nbar'); if (el) { el.classList.remove('show'); el.setAttribute('aria-hidden', 'true'); } nbCur = null; }
function clearChatNotes(key) {
  if (!readingChat(key)) return;
  const peer = S.peer;
  closeNotes(tag => readingChat(key) && (tag === 'm:' + peer || tag === 'c:' + peer || tag === peer || tag === key));
  if (nbCur && nbCur.acc === peer) hideNBar();
}
function openChatWith(acc) {
  if (!S.me || !S.friends.includes(acc)) return;
  const key = convKeyOf(ME(), acc);
  if (S.conv === key) return;
  if (S.conv) { recAbort(); stopAudio(); saveMsgsNow(); draftSave(S.conv, $('chat-input').value); closeSearch(); closeMediaGallery(); closeActs(); closeMenu(); }   // 正在别的聊天里：直接切过去（不多留一层“返回”）
  openConv(key, acc);
}
function goRequests() {   // 好友请求、群邀请：在通讯录顶上的“新的朋友”
  goTab('contacts'); grpInvitesLoad(true);
  setTimeout(function () { const s = $('req-sec'); if (s && !s.hidden) try { s.scrollIntoView({ block: 'start' }); } catch (e) {} }, 60);
}
function goTab(name) {
  closeNavigation(false);
  try { if (window.ChatterSearch && window.ChatterSearch.isOpen()) window.ChatterSearch.closeNow(); } catch (e) {}
  try { if (window.ChatterMusic && window.ChatterMusic.isOpen()) window.ChatterMusic.closeNow(); } catch (e) {}
  if (name === 'requests') name = 'contacts';   // 以前的“请求”页并进了通讯录
  if (window.__chOpenTab) {
    if (S.conv) {
      const curActive = document.querySelector('.tab-panel.active');
      const curTab = curActive && curActive.id ? curActive.id.replace(/^tab-/, '') : '';
      if (curTab === name) { backFromChat(); return; }
      window.__chOpenTab(name, { closeChatFirst: true });
      return;
    }
    window.__chOpenTab(name);
    return;
  }
  if (S.conv) backFromChat();
  const b = document.querySelector('.app-nav button[data-tab="' + name + '"]'); if (b) b.click();
}
function noteIncoming(m) {   // 别的聊天来了新消息（开着这个聊天、免打扰的不会走到这里）
  const gp = isGroupKey(m.conv);
  const title = gp ? peerName(m.conv) : peerName(m.from_acc);
  const body = (gp ? (m.from_acc === ME() ? '我' : peerName(m.from_acc)) + '：' : '') + previewOf(m);
  if (document.hidden) {
    const nb = hideMsgPreview() ? '发来一条新消息' : body;
    if (gp) { localNote(title, nb, m.conv, './#g=' + gidOf(m.conv)); return; }
    localNote(title, nb, 'm:' + m.from_acc, './#c=' + m.from_acc); return;
  }
  if (!S.conv && $('tab-convs').classList.contains('active')) { inAppBanner(m); return; }
  showNBar({ key: gp ? m.conv : 'm:' + m.from_acc, acc: gp ? m.conv : m.from_acc, title, body, go: () => gp ? openConv(m.conv, m.conv) : openChatWith(m.from_acc) });
}
function noteRequest(r) {
  const name = r.from_name || r.from_acc, body = name + '（' + r.from_acc + '）请求加你为好友';
  if (document.hidden) { localNote('新的好友请求', body, 'r:' + r.from_acc, './#req', false, true); return; }
  if (!S.conv && $('tab-contacts').classList.contains('active') && !$('req-sec').hidden) return;   // 正看着“新的朋友”：不用再弹横幅
  showNBar({ key: 'r:' + r.from_acc, acc: r.from_acc, av: name, title: '新的好友请求', body, go: () => goRequests() });
}

/* ---- 点通知打开 App：#c=账号 打开和他的聊天；#call=账号 打开聊天并马上取来电信号；#req 打开好友请求 ---- */
let linkWait = '';
function goLink(u) {
  let h = ''; try { h = new URL(u, location.href).hash; } catch (e) { h = String(u || ''); }
  verLink = { h: /^#[\w=&:-]{1,120}$/.test(h) ? h : '', at: now() };
  const gm = /^#g=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:&k=([0-9a-f]{18}))?$/i.exec(h);
  if (gm) {
    if (!S.started || !S.me) { linkWait = h; return; }
    linkWait = '';
    const k = 'g:' + gm[1].toLowerCase();
    const gid = gm[1].toLowerCase(), kTok = gm[2] || null, gen = accountGeneration;
    (async function () {
      try { await grpLoad(true); } catch (e) {}
      if (gen !== accountGeneration) return;
      const known = (GRP.list || []).some(function (g) { return g.id === gid; });
      if (known) { openConv(k, k); return; }
      let member = false;
      try {
        const r = await sb.from('chat_group_members').select('account_id').eq('group_id', gid).eq('account_id', ME()).maybeSingle();
        if (gen !== accountGeneration) return;
        member = !!(r && r.data);
      } catch (e) {}
      if (gen !== accountGeneration) return;
      if (member) { openConv(k, k); return; }
      openActs('加入这个群聊？', [
        { label: '加入', fn: function () {
          sb.rpc('join_group_by_link', { p_gid: gid, p_token: kTok }).then(function (r) {
            if (gen !== accountGeneration) return;
            const d = r && r.data;
            if (d === 'ok' || d === 'member') { grpLoad(true).then(function () { if (gen === accountGeneration) openConv(k, k); }); toast(d === 'member' ? '已经在群里了' : '已加入群聊'); }
            else toast(d === 'full' ? '群人数已满' : d === 'nogroup' ? '群不存在或已解散' : d === 'approval' ? '这个群开启了入群审批，请让群成员邀请你' : d === 'badlink' ? '链接已失效，请让群成员重新发' : d === 'kicked' ? '你已被移出这个群，不能再加入' : '无法加入');
          }, function () { toast('加入失败，检查网络'); });
        } },
        { label: '取消', fn: null }
      ]);
    })();
    return;
  }
  if (/^#inv$/.test(h)) {
    if (!S.started || !S.me) { linkWait = h; return; }
    linkWait = '';
    goRequests();
    return;
  }
  const m = /^#(c|call)=([a-z0-9_-]{1,40})$/.exec(h) || /^#(req)$/.exec(h);
  if (!m) return;
  if (!S.started || !S.me) { linkWait = h; return; }
  linkWait = '';
  if (m[1] === 'req') { goRequests(); return; }
  const _glGen = accountGeneration, _glChatGen = chatGeneration;
  openChatWith(m[2]);
  // 推送点进来时数据库/网络可能刚醒：1.5 秒后如果还是空的，自动重开一次，不用用户退出重进
  setTimeout(function () {
    try {
      if (_glGen === accountGeneration && S.me && S.conv === convKeyOf(m[2], ME()) && !document.querySelector('#chat-messages .msg')) openConv(S.conv, m[2]);
    } catch (e) {}
  }, 1500);
  if (m[1] === 'call' && sb && !S.noSigDb) pollSignals().catch(() => {});
}
// 图库名称只在本机传递。同一次登录的多个窗口和离线重开复用它，退出再登录会换新名称。
let imageSession = null;
const imageClock = () => performance.timeOrigin + performance.now();
function savedImageSession() {
  const s = LS.get('ch2imgSession', null);
  return s && typeof s.uid === 'string' && /^chatter-img-v2-[0-9a-f-]{36}$/.test(s.name) ? s : null;
}
async function deleteImageCache(name) {
  if (!('caches' in window)) return;
  const key = 'ch2imgDrop:' + name;
  // 如果退出时设备暂时拒绝磁盘操作，下次启动仍知道要删除哪个图库。
  if (name !== 'chatter-img-v1') LS.set(key, true);
  try { await caches.delete(name); LS.del(key); }
  catch (e) { logErr('image-cache-clear', e); }
}
function retryImageCleanup() {
  deleteImageCache('chatter-img-v1');
  try {
    for (const key of Object.keys(localStorage)) {
      if (/^ch2imgDrop:chatter-img-v2-[0-9a-f-]{36}$/.test(key)) deleteImageCache(key.slice('ch2imgDrop:'.length));
    }
  } catch (e) {}
}
function beginImageSession(uid) {
  if (imageSession && imageSession.uid === uid) return;
  const previous = savedImageSession();
  const name = previous && previous.uid === uid ? previous.name : 'chatter-img-v2-' + uuid();
  if (previous && previous.uid !== uid) deleteImageCache(previous.name);
  LS.set('ch2imgSession', { uid, name });
  imageSession = { uid, name, since: imageClock(), ready: null };
}
function currentImageSession(s) {
  return !!s && imageSession === s && s.uid === S.uid && !logoutPending && !kickedOut && savedImageSession()?.name === s.name;
}
async function imageCacheForRequest(at) {
  const s = imageSession;
  if (!currentImageSession(s) || !(at >= s.since)) return '';
  try {
    if (!window.caches) return '';
    // 仅页面能建立有效图库。退出时删除整个图库，下载中的请求只持有已经脱离的旧缓存对象。
    if (!s.ready) s.ready = caches.open(s.name).then(c => c.put(new URL('.chatter-media-ready', document.baseURI), new Response('1')));
    await s.ready;
    return currentImageSession(s) ? s.name : '';
  } catch (e) { s.ready = null; return ''; }
}
function endImageSession() {
  const previous = savedImageSession();
  const s = imageSession || (!peekUid() && previous);
  imageSession = null;
  if (s && previous && previous.name === s.name) LS.del('ch2imgSession');
  return Promise.all([deleteImageCache('chatter-img-v1'), s && deleteImageCache(s.name)]);
}
function bindSW() {
  const h = location.hash;
  if (/^#(c=|call=|req$|inv$|g=)/.test(h)) { linkWait = h; try { history.replaceState(history.state, '', location.pathname + location.search); } catch (e) {} }
  if (!('serviceWorker' in navigator)) return;
  try {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      try { if (APP_V && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ t: 'client-version', v: APP_V }); } catch (e) {}
    });
    navigator.serviceWorker.addEventListener('message', e => {
      const d = e.data || {};
      if (d.t === 'who-version' && e.ports && e.ports[0]) {
        try { e.ports[0].postMessage({ v: APP_V || '' }); e.ports[0].close(); } catch (x) {}
        return;
      }
      if (d.t === 'update-ready' && d.v && APP_V && verNewer(d.v, APP_V)) {
        verPend = d.v;
        if (typeof showUpdBar === 'function') showUpdBar(d.v, true);
        if (typeof verScheduleResume === 'function') verScheduleResume();
        return;
      }
      if (d.t === 'image-cache' && e.ports[0] && e.source === navigator.serviceWorker.controller) {
        const port = e.ports[0];
        imageCacheForRequest(d.at).then(name => { port.postMessage(name); port.close(); });
      } else if (d.t === 'open') goLink(d.url);
      else if (d.t === 'resub') pushSync();
      else if (d.t === 'pushed') { if (d.tag) { window.__chRecentPushed = window.__chRecentPushed || {}; window.__chRecentPushed[d.tag] = now(); } if (!document.hidden && d.from && S.me && S.conv === convKeyOf(ME(), d.from)) closeNotes(t => t === d.tag); else if (!document.hidden && d.kind === 'gmsg' && d.tag && S.conv === d.tag) closeNotes(t => t === d.tag); }
    });
  } catch (e) {}
}

/* ================= 事件绑定 ================= */
let viewportApply = null;
function bindViewport() {
  const vv = window.visualViewport; if (!vv) return;
  const desktop = window.matchMedia('(min-width: 768px) and (hover: hover) and (pointer: fine)');
  const root = document.documentElement;
  const editing = el => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  let suspendedField = null;
  const apply = () => {
    const typing = !desktop.matches && editing(document.activeElement) && vv.height > 0;
    if (typing) {
      root.style.setProperty('--vvh', vv.height + 'px');
      root.style.setProperty('--vvt', Math.max(0, vv.offsetTop || 0) + 'px');
    } else {
      // WebKit 恢复时两个 JS 高度可能都暂时停在键盘尺寸。由 CSS 动态视口重新布局。
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vvt');
    }
    const kbOn = !!typing && (innerHeight - vv.height > 100 || vv.height < screen.height * 0.68);
    document.body.classList.toggle('kb', kbOn);
    document.body.classList.toggle('kb-shifted', kbOn && (vv.offsetTop || 0) > 12);
    if (S.conv && S.stick) requestAnimationFrame(() => {
      const box = $('chat-messages'); if (box && S.stick) box.scrollTop = box.scrollHeight;
    });
  };
  viewportApply = apply; window.__vvApply = apply;
  let timers = [];
  const measureAfterTransition = () => {
    timers.forEach(clearTimeout);
    apply();
    timers = [140, 420, 1000].map(ms => setTimeout(apply, ms));
  };
  function rememberFocus() {
    suspendedField = editing(document.activeElement) ? document.activeElement : null;
  }
  function resume() {
    if (suspendedField && document.activeElement === suspendedField) suspendedField.blur();
    suspendedField = null;
    measureAfterTransition();
    try { applyChatFor(S.conv || '', S.peer || ''); } catch (e) {}
  }
  vv.addEventListener('resize', apply); vv.addEventListener('scroll', apply);
  window.addEventListener('resize', apply); window.addEventListener('orientationchange', measureAfterTransition);
  window.addEventListener('pagehide', rememberFocus); window.addEventListener('pageshow', resume);
  document.addEventListener('focusin', () => {
    if (!document.hidden) suspendedField = null;
    apply();
  });
  document.addEventListener('focusout', () => {
    measureAfterTransition();
    setTimeout(() => {
      if (!editing(document.activeElement) && (window.scrollY > 0 || (vv.offsetTop || 0) > 0)) {
        try { window.scrollTo(0, 0); } catch (e) {}
      }
    }, 180);
  });
  document.addEventListener('focusout', () => requestAnimationFrame(apply));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { rememberFocus(); return; }
    resume();
    if (S.typingUntil && S.typingUntil <= now()) S.typingUntil = 0;
    renderChatTitle();
  });
  window.addEventListener('focus', measureAfterTransition);
  apply();
}
/* 请求根本没发出去（网络拦截、不稳定、没联网）：不能说成“密码错误”或“没运行 SQL” */
const isNetErr = e => { if (!e) return false; if (e.status === 0 || e.name === 'AuthRetryableFetchError' || e.name === 'AbortError') return true; return /Failed to fetch|Load failed|NetworkError|fetch failed|Network request failed/i.test(String(e.message || e)); };
const NET_MSG = '连不上服务器：这台手机现在访问不到 Supabase（网络拦截或不稳定），不是账号密码的问题。请再试一次，或换个网络（Wi-Fi / 流量）、换个浏览器';
function authErrText(err, what) {   // 把网络/服务器错误翻成中文，带上是哪一步出的错，方便截图排查
  const m = String((err && (err.message || err.error_description || err.msg)) || err || '');
  const st = err && err.status;
  if (isNetErr(err)) return NET_MSG + '（' + what + '这一步没连上）';
  if (st === 429 || /rate[_ ]limit|too many|only request this after/i.test(m)) return '' + what + '太频繁：同一个网络几分钟内试了太多次，请过几分钟再试，或换个网络';
  if (st === 502 || st === 503 || st === 504 || /gateway|timeout|timed out/i.test(m)) return '服务器暂时繁忙，请稍后再试';
  if (/invalid login credentials|invalid_credentials|invalid grant|invalid email or password/i.test(m)) return '账号或密码不对';
  if (/user not found|user_not_found/i.test(m)) return '账号不存在';
  if (/user is banned|user_banned/i.test(m)) return '该账号已被限制使用，请联系管理员';
  if (/signups? not allowed|signup_disabled/i.test(m)) return '当前暂停新账号注册，请联系管理员';
  if (/email.*invalid|email_address_invalid/i.test(m)) return '账号格式不正确，请只用字母、数字、下划线或短横线';
  if (/same_password|different from the old password/i.test(m)) return '新密码不能和当前密码相同';
  if (/auth session missing|refresh token|jwt expired/i.test(m)) return '登录状态已失效，请退出后重新登录';
  if (/email not confirmed/i.test(m)) return '账号尚未确认，请联系管理员';
  if (/already|registered|exists/i.test(m)) return '账号已存在';
  if (/database error/i.test(m)) return '服务器' + what + '时出错（数据库），请把这句截图发给管理员';
  if (/password/i.test(m) && /short|weak|least|characters/i.test(m)) return '密码太简单，换一个长一点的';
  return '' + what + '失败：' + (m || '未知错误') + (st ? '（' + st + '）' : '');
}
async function authTry(fn) {   // 登录/注册遇到网络问题自动再试两次（0.8 秒、2 秒后）；账号密码不对之类的不重试
  const t0 = now();
  let r = null, tries = 0;
  for (let i = 0; i < 3; i++) {
    tries = i + 1;
    try { r = await fn(); } catch (e) { r = { error: e }; }
    if (!r || !r.error || !isNetErr(r.error)) break;
    if (i < 2) { msgAuth('网络不稳定，正在重试（' + (i + 2) + '/3）…'); await new Promise(function (res) { setTimeout(res, i ? 2000 : 800); }); }
  }
  try {
    const err = r && r.error;
    const cat = !err ? '成功' : isNetErr(err) ? '网络超时或拦截' : (err.status === 429 ? '请求限流(429)' : (err.status >= 500 ? '服务端异常(' + err.status + ')' : '账号或凭据拒绝'));
    window.__chAuthDiag = { tries, cat, ms: Math.max(0, now() - t0) };
  } catch (e) {}
  return r;
}
// 同源导航面板只取得当前聊天的同行接口；目的地链接可单独打开。
const NAV_INVITE_TEXT = '邀请你一起导航，点此查看会合地图。';
const NAV_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function navInviteButton(id) { return '<button type="button" data-nav-invite="' + esc(id) + '">查看同行邀请</button>'; }
const navTrips = new Map(); // 可以返回的同行：好友、行程编号、到期时间（不存位置）。也记在手机里：iPhone 在后台把 App 关掉以后，重开还能从应用页回到同行地图
function navTripsSave() { try { const a = []; for (const [peer, x] of navTrips) if (x.uid === S.uid) a.push([peer, x.id, x.until]); if (S.uid) LS.set('ch2navTrips:' + S.uid, a); } catch (e) {} }
function navTripsLoad() {
  if (navTrips.size || !S.uid) return;
  try { (LS.get('ch2navTrips:' + S.uid, []) || []).forEach(function (x) { if (Array.isArray(x) && x[2] > Date.now()) navTrips.set(String(x[0]), { uid: S.uid, id: String(x[1]), until: +x[2] }); }); } catch (e) {}
}
const navEnds = new Map();
async function retryNavEnd(peer) {
  const attempt = navEnds.get(peer);
  if (!attempt || attempt.uid !== S.uid) return;
  if (!attempt.request) {
    attempt.request = Promise.resolve(sb.rpc('chatter_navigation',{p_peer:peer,p_action:'end',p_id:attempt.id})).then(result => {
      if (result.error) throw result.error;
      if (navEnds.get(peer) === attempt) {
        navEnds.delete(peer);
        if (navTrips.get(peer)?.id === attempt.id) { navTrips.delete(peer); navTripsSave(); }
        if ($('tab-apps')?.classList.contains('active')) renderApps();
      }
    }).finally(() => { attempt.request = null; });
  }
  await attempt.request;
}
window.addEventListener('online', () => {
  for (const peer of navEnds.keys()) retryNavEnd(peer).catch(error => logErr('待联网结束同行',error));
});
let navPanel = null;
function closeNavigation(pop = true) {
  const n = navPanel;
  if (!n) return;
  if (pop && history.state?.navigation) {
    if (!n.closing) { n.closing=true; history.back(); }
    return;
  }
  n.frame.contentWindow?.stopChatterNavigation?.();
  navPanel = null; n.dialog.remove();
  if ($('tab-apps')?.classList.contains('active')) renderApps();
  if (n.opener?.isConnected) n.opener.focus();
}
function openNavigation(peer, invitation, fromApps = false, placeHash = '', groupPlace = false) {
  if (navPanel) { if (placeHash && !navPanel.peer) navPanel.frame.contentWindow.location.hash = placeHash; return; }
  const dialog = document.createElement('div'), frame = document.createElement('iframe');
  dialog.setAttribute('role','dialog');
  dialog.className = 'navigation-dialog'; dialog.setAttribute('aria-label','导航');
  frame.title='导航'; frame.allow='geolocation'; dialog.append(frame);
  navPanel = {dialog,frame,peer,invitation,uid:S.uid,chat:S.conv,fromApps,groupPlace:!!groupPlace,id:null,opener:document.activeElement,notified:null};
  frame.src='navigation.html?v=' + (APP_V || '0') + (placeHash || '');   // 和 app.js 同一个版本号：发新版时导航页一起更新
  document.body.append(dialog); frame.focus();
  history.pushState({navigation:true},'');
}
window.getChatterNavigation = function (sender) {
  const n = navPanel;
  if (!n || n.frame.contentWindow!==sender) return null;
  const current = () => navPanel===n && n.uid===S.uid && (!n.peer || n.fromApps || (n.chat===S.conv && n.peer===S.peer));
  const style = getComputedStyle(document.body);
  return {peer:n.peer, fromApps:n.fromApps, canSendPlace:!n.fromApps && (!!n.peer || !!n.groupPlace), peerLabel:n.peer ? peerName(n.peer) : (n.groupPlace ? '群聊' : ''), me:ME(), uid:S.uid, invitation:n.invitation, font:style.fontFamily, appearance:document.documentElement.dataset.theme,
    theme:Object.fromEntries(Object.entries({'--paper':'--bg','--surface':'--surface','--ink':'--ink','--muted':'--muted','--line':'--line','--accent':'--accent','--btn-pri-bg':'--btn-pri-bg','--btn-pri-ink':'--btn-pri-ink'}).map(([key,src])=>[key,style.getPropertyValue(src)])),
    beforeSound:() => !(!current() || S.incoming || S.call || GC.on || rec.state !== 'idle'),   // 打电话、录语音时导航不出声；音乐不停（以前每次转弯提示都把歌停了，不会再接着放）
    close:() => { if (current()) closeNavigation(); },
    async getServices(signal) {
      if (!current()) return null;
      const result = await sb.from('app_config').select('value').eq('key','navigation').abortSignal(signal).maybeSingle();
      return current() && !result.error ? result.data?.value : null;
    },
    remember(value) {
      if (!current() || !n.peer) return;
      if (value) {
        const remaining = Date.parse(value.expires) - (value.serverTime || Date.now());
        navTrips.set(n.peer, {uid:n.uid, id:value.id, until:Date.now()+remaining}); navTripsSave();
      } else if (!n.invitation || navTrips.get(n.peer)?.id === n.invitation) { navTrips.delete(n.peer); navTripsSave(); }
    },
    async rpc(action,id,value) {
      if (!current() || !n.peer || !S.friends.includes(n.peer)) throw new Error('好友或登录状态已变化');
      if (action === 'end' && n.id === id) {
        if (!navEnds.has(n.peer)) navEnds.set(n.peer, {uid:n.uid,id});
        await retryNavEnd(n.peer);
        return null;
      }
      if (navEnds.has(n.peer)) await retryNavEnd(n.peer);
      if (!current()) throw new Error('已离开原聊天');
      const result = await sb.rpc('chatter_navigation',{p_peer:n.peer,p_action:action,p_id:id||null,p_value:value||null});
      if (!current()) throw new Error('已离开原聊天');
      if (result.error) throw result.error;
      n.id=result.data?.id||null;
      return result.data;
    },
    notify(id) {
      if (!current() || n.fromApps || n.id!==id || n.notified===id || !canSendHere()) return;
      n.notified=id; addLocal(newMsg('text',NAV_INVITE_TEXT,null,{ id }));
    },
    sendPlace(p) {   // 把地点发到这个私聊：一行字 + 链接，对方点了直接在 Chatter 的导航里打开
      if (!current() || (!n.peer && !n.groupPlace)) throw new Error('已离开原聊天');
      if (n.fromApps || S.conv !== n.chat || !canSendHere()) throw new Error('从聊天里打开导航才能发');
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) throw new Error('地点不对');
      const u = new URL('navigation.html', location.href);
      u.hash = new URLSearchParams({ lat: (+p.lat).toFixed(6), lon: (+p.lon).toFixed(6), name: String(p.name || '').slice(0, 60), addr: String(p.addr || '').slice(0, 80) }).toString();
      addLocal(newMsg('text', '位置：' + String(p.name || '地图上的点').slice(0, 60) + (p.addr ? '（' + String(p.addr).slice(0, 80) + '）' : '') + '\n' + u.href));
    }
  };
};

let _groupMsgsFn = null;
function syncSendReady() { const b = $('btn-send'), i = $('chat-input'); if (b && i) b.classList.toggle('ready', !!i.value.trim()); }
const msgTransCache = new Map();
async function translateMsg(m, consented) {
  if (!m || m.type !== 'text') return;
  const raw = parseQ(m.body).text.trim();
  if (!raw) { toast('没有可翻译的文字'); return; }
  if (!consented && !LS.get('ch2transConsent', false)) {
    openActs('首次使用消息翻译：仅会将你当前选中的这一条消息发送至第三方免费翻译服务，绝不会自动翻译其他私人聊天。', [
      { label: '同意并翻译本条', fn: () => { LS.set('ch2transConsent', true); translateMsg(m, true); } },
      { label: '取消', fn: null }
    ]);
    return;
  }
  const el = msgElOf(m.id); const bd = el && el.querySelector('.msg-body');
  const renderBox = (txt, label) => {
    if (!bd) return;
    let box = bd.querySelector('.msg-trans');
    if (!box) { box = document.createElement('div'); box.className = 'msg-trans'; bd.appendChild(box); }
    box.innerHTML = '<div class="msg-trans-hd"><span>' + esc(label) + '</span><button type="button" class="msg-trans-x" data-tx-close="1">收起</button></div><div>' + esc(txt) + '</div>';
  };
  const cached = msgTransCache.get(m.id);
  if (cached) { renderBox(cached.text, cached.label); return; }
  const hasZh = /[\u4e00-\u9fff]/.test(raw), tl = hasZh ? 'en' : 'zh-CN', label = hasZh ? '译文（英文）' : '译文（中文）';
  renderBox('正在翻译…', label);
  const gen = accountGeneration, conv = S.conv;
  const ctl = window.AbortController ? new AbortController() : null;
  const tmr = setTimeout(() => { if (ctl) try { ctl.abort(); } catch (e) {} }, 6500);
  try {
    const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + encodeURIComponent(tl) + '&dt=t&q=' + encodeURIComponent(raw.slice(0, 1000));
    const r = await fetch(url, ctl ? { signal: ctl.signal } : {});
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    const out = Array.isArray(data && data[0]) ? data[0].map(x => (x && x[0]) || '').join('').trim() : '';
    if (gen !== accountGeneration || S.conv !== conv) return;
    if (!out) throw new Error('empty');
    msgTransCache.set(m.id, { text: out, label: label });
    renderBox(out, label);
  } catch (e) {
    if (gen !== accountGeneration || S.conv !== conv) return;
    const box = bd && bd.querySelector('.msg-trans'); if (box) box.remove();
    toast('翻译暂时不可用，可长按点「搜一下」查词');
  } finally { clearTimeout(tmr); }
}
function openTextZoom(txt) {
  const z = $('text-zoom'), t = $('tz-text'); if (!z || !t) return;
  t.textContent = txt || ''; z.classList.add('active'); z.setAttribute('aria-hidden', 'false');
}
function closeTextZoom() {
  const z = $('text-zoom'); if (!z) return;
  z.classList.remove('active'); z.setAttribute('aria-hidden', 'true');
}
let _acctSvcOk = false, _acctProbeAt = 0;
function probeAccountService(force) {
  if (_acctSvcOk) return;
  if (!force && now() - _acctProbeAt < 8000) return;
  _acctProbeAt = now();
  fetch(API_URL + '/functions/v1/chatter-account', {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: SUPABASE_KEY },
    body: JSON.stringify({ op: 'ping' })
  }).then(r => r.ok ? r.json() : null).then(j => {
    if (j && j.ok) {
      _acctSvcOk = true;
      ['btn-forgot', 'btn-recovery', 'btn-delete-acc'].forEach(id => { const el = $(id); if (el) el.style.display = ''; });
    }
  }).catch(() => {});
}
window.addEventListener('online', () => probeAccountService(false));
const WHERE_SPOTS = [
  { cat: '日落水岸', tag: '冷门看日落', name: '江边防洪堤长廊', desc: '视野开阔没商业街吵闹，带两杯冰美式就能吹风坐一下午。', kw: '江边 公园' },
  { cat: '日落水岸', tag: '水面倒影', name: '郊区水库大坝草坡', desc: '人少风大，傍晚晚霞倒映在水面上特别出片，走时顺手带走垃圾。', kw: '水库 湿地公园' },
  { cat: '日落水岸', tag: '渡轮吹风', name: '老码头轮渡航线', desc: '花几块钱坐一趟跨江轮渡，看两岸灯火慢慢亮起来，比观光船舒服。', kw: '轮渡 码头' },
  { cat: '日落水岸', tag: '安静垂钓', name: '湿地公园木栈道', desc: '芦苇荡和水鸟离得很近，沿着木栈道慢走半小时特别解压。', kw: '湿地公园' },
  { cat: '日落水岸', tag: '桥下光影', name: '跨江大桥桥底绿道', desc: '晴天下午桥洞切出的光影很好看，骑车或散步都很凉快。', kw: '滨江绿道' },
  { cat: '日落水岸', tag: '湖畔发呆', name: '城郊冷门小湖环线', desc: '避开市中心热门湖泊，找个能看水波的长椅聊天听歌。', kw: '湖泊 公园' },

  { cat: '城市老街', tag: '慢走扫街', name: '老城区菜市场周边小巷', desc: '早上去最有烟火气，刚出锅的早点和几十年老店都在巷子深处。', kw: '老街 菜市场' },
  { cat: '城市老街', tag: '复古质感', name: '老邮局与旧书报亭街区', desc: '挑一张明信片顺手寄给朋友，顺路逛逛藏在居民楼下的旧货铺。', kw: '老街 书店' },
  { cat: '城市老街', tag: '雨天好去处', name: '老式骑楼或连廊老街', desc: '下小雨也不用打伞，边走边看老建筑细节，累了就钻进糖水铺。', kw: '历史街区' },
  { cat: '城市老街', tag: '校园散步', name: '大学城梧桐大道', desc: '树荫浓密、节奏慢，傍晚去操场边坐一会儿像回到学生时代。', kw: '大学 公园' },
  { cat: '城市老街', tag: '居民区宝藏', name: '老小区底商咖啡馆', desc: '没有连锁店的嘈杂，老板往往健谈，适合跟好友慢慢聊一下午。', kw: '社区 咖啡馆' },
  { cat: '城市老街', tag: '古建静坐', name: '城市角落冷门古寺或祠堂', desc: '红墙树影间特别安静，手机调成静音坐十分钟心就静下来了。', kw: '古寺 文化公园' },

  { cat: '深夜放空', tag: '俯瞰全城', name: '山顶免费观景台', desc: '晚上吹风看城市车流像星河一样铺开，远离商圈人潮。', kw: '观景台 山顶公园' },
  { cat: '深夜放空', tag: '深夜阅读', name: '24 小时独立书店', desc: '灯光柔和不吵闹，随手翻两本平时不会买的书，很适合深夜充电。', kw: '24小时 书店' },
  { cat: '深夜放空', tag: '夜跑漫步', name: '体育中心外圈夜跑道', desc: '灯光亮堂安全，不跑步也可以戴着耳机慢走两圈把烦恼走掉。', kw: '体育中心 公园' },
  { cat: '深夜放空', tag: '看飞机起降', name: '机场外围观机草坪', desc: '看大飞机低空掠过头顶，轰鸣声过后特别释放压力，注意合法安全区域。', kw: '机场 观景' },
  { cat: '深夜放空', tag: '桥头夜景', name: '人行天桥看车流延时', desc: '找一座视野开阔的人行天桥，吹着晚风看晚高峰灯带流动。', kw: '夜景 广场' },
  { cat: '深夜放空', tag: '安静听歌', name: '夜间开放的滨水广场', desc: '晚上人散了以后空旷又凉爽，跟朋友一人一只耳机坐台阶上聊天。', kw: '滨水广场' },

  { cat: '工业文艺', tag: '工业风拍照', name: '旧棉纺厂或老铁路遗址公园', desc: '红砖厂房和废弃铁轨很有电影感，傍晚拍逆光剪影特别出片。', kw: '遗址公园 文创园' },
  { cat: '工业文艺', tag: '免费看展', name: '市级美术馆或小众画廊', desc: '很多常设展免费免预约，空调足又安静，逛完心情会变轻盈。', kw: '美术馆 艺术中心' },
  { cat: '工业文艺', tag: '城市肌理', name: '老水塔与老植物温室', desc: '保留着二三十年前的城市模样，走进去像跨进另一个慢速时空。', kw: '植物园 遗址' },
  { cat: '工业文艺', tag: '黑胶与胶片', name: '独立唱片店或二手书屋', desc: '挑一张老专辑或翻翻绝版画册，经常能撞见意想不到的惊喜。', kw: '独立书店 唱片店' },
  { cat: '工业文艺', tag: '免费涨知识', name: '地质馆或城市规划馆', desc: '冷门但展品很硬核，巨型城市沙盘和矿石展厅比想象中有趣得多。', kw: '博物馆 规划馆' },
  { cat: '工业文艺', tag: '手作放松', name: '陶艺或木工体验小店', desc: '放下手机专注做两小时手工，成品还能带回家留作纪念。', kw: '手作 陶艺' },

  { cat: '山野公园', tag: '轻徒步', name: '近郊森林步道', desc: '不用专业装备，穿双运动鞋走一个小时吸满负氧离子。', kw: '森林公园 步道' },
  { cat: '山野公园', tag: '草坪躺平', name: '城市大草坪野餐区', desc: '带块野餐垫和水果零食，晒着太阳发呆或者打两把桌游。', kw: '草坪 公园' },
  { cat: '山野公园', tag: '环线骑行', name: '绿道共享单车慢骑', desc: '挑一条有树荫的绿道骑五公里，风吹在脸上比刷手机爽太多。', kw: '绿道 骑行' },
  { cat: '山野公园', tag: '花季打卡', name: '植物园冷门专类园', desc: '避开正门主路，往竹林、蕨类园或药草园深处走，清静又好看。', kw: '植物园' },
  { cat: '山野公园', tag: '登高望远', name: '半小时能登顶的小山包', desc: '爬起来不累，山顶凉亭吹风喝口水，刚好把一周疲惫清零。', kw: '山体公园 登山步道' },
  { cat: '山野公园', tag: '听水声', name: '郊区溪谷亲水步道', desc: '夏天特别凉快，沿着溪水慢走听水声，整个人都会松弛下来。', kw: '溪谷 森林公园' },

  { cat: '夜市小店', tag: '烟火夜宵', name: '居民区夜间大排档一条街', desc: '避开游客扎堆的网红街，找本地人排队的烧烤、炒粉和冰粉摊。', kw: '夜市 美食街' },
  { cat: '夜市小店', tag: '寻味早茶', name: '老字号早点铺或茶楼', desc: '早起半小时去吃顿热腾腾的现做早点，一天开头就很有满足感。', kw: '老字号 早餐' },
  { cat: '夜市小店', tag: '甜品治愈', name: '巷子里的手工糖水铺', desc: '一碗冰镇双皮奶或绿豆沙，花钱不多但幸福感拉满。', kw: '糖水铺 甜品' },
  { cat: '夜市小店', tag: '周末淘货', name: '花鸟鱼虫市场或文玩早市', desc: '花十几块钱买一束鲜花或一盆小绿植，顺便看看热闹的市井日常。', kw: '花卉市场 花鸟市场' },
  { cat: '夜市小店', tag: '微醺小聚', name: '安静的社区精酿小酒馆', desc: '不吵闹没有震耳音乐，点一杯低度果酒跟朋友聊近况刚刚好。', kw: '精酿 小酒馆' },
  { cat: '夜市小店', tag: '热气腾腾', name: '社区老火锅或砂锅小馆', desc: '降温天或者下雨天最适合，围坐一起吃顿热乎饭什么烦心事都淡了。', kw: '老火锅 砂锅' }
];
const WHERE_LIVE_KW_EN = {
  '全部': ['park', 'cafe', 'coffee', 'bookstore', 'museum', 'viewpoint', 'bakery', 'garden', 'lake', 'gallery', 'trail', 'market', 'library', 'plaza', 'waterfront', 'botanical', 'dessert', 'tea', 'restaurant', 'beach', 'hill', 'square'],
  '吃喝小店': ['cafe', 'coffee', 'bakery', 'dessert', 'tea', 'restaurant', 'market', 'bistro', 'ramen', 'brunch', 'bar', 'ice cream'],
  '公园自然': ['park', 'garden', 'botanical', 'trail', 'lake', 'beach', 'hill', 'forest', 'nature', 'river'],
  '文艺看展': ['museum', 'gallery', 'bookstore', 'library', 'art', 'theater', 'culture', 'historic'],
  '夜景水岸': ['viewpoint', 'waterfront', 'plaza', 'square', 'bridge', 'pier', 'harbor', 'promenade', 'marina']
};
const _whereOutCN = (lat, lon) => lon < 72 || lon > 138 || lat < 17 || lat > 55;
const WHERE_LIVE_KW = {
  '全部': ['公园', '咖啡馆', '独立书店', '观景台', '湿地公园', '老街', '美术馆', '文创园', '夜市', '博物馆', '植物园', '糖水', '茶馆', '滨江', '古镇', '森林公园', '小吃街', '小酒馆', '图书馆', '艺术中心', '水库', '花鸟市场', '游船码头', '山顶公园'],
  '吃喝小店': ['咖啡馆', '夜市', '小吃街', '糖水', '老字号', '甜品', '茶馆', '小酒馆', '火锅', '烧烤', '烘焙', '私房菜'],
  '公园自然': ['公园', '湿地公园', '植物园', '森林公园', '山顶公园', '绿道', '水库', '湖', '溪谷', '草坪'],
  '文艺看展': ['独立书店', '美术馆', '博物馆', '文创园', '艺术中心', '图书馆', '画廊', '遗址公园', '手作', '唱片店'],
  '夜景水岸': ['观景台', '滨江', '老街', '古镇', '广场', '码头', '轮渡', '夜游', '大桥', '湖畔']
};
let _whereCat = '全部', _whereBag = [], _whereLastKey = '';
let _wherePos = null, _wherePosAt = 0, _whereTdt = null, _whereLiveQ = [], _whereLiveCursor = { cat: '', kwIdx: 0, radIdx: 0, start: 0 }, _whereFetchP = null, _whereFetchCat = '', _whereFetchSeq = 0;
function _whereSeenKey() { return 'ch2whereSeen:' + (S.uid || 'guest'); }
function _whereSeenSet() { try { return new Set(LS.get(_whereSeenKey(), []) || []); } catch (e) { return new Set(); } }
function _whereMarkSeen(name) {
  try {
    const arr = (LS.get(_whereSeenKey(), []) || []).filter(x => x !== name);
    arr.push(name);
    LS.set(_whereSeenKey(), arr.slice(-500));
  } catch (e) {}
}
function _whereDistM(a, b) {
  const rad = d => d * Math.PI / 180, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 6371008.8 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
async function _whereGetPos() {
  if (_wherePos && Date.now() - _wherePosAt < 600000) return _wherePos;
  if (!navigator.geolocation) return null;
  return new Promise(res => {
    let done = false;
    const fin = v => { if (done) return; done = true; if (v) { _wherePos = v; _wherePosAt = Date.now(); } res(v); };
    const tm = setTimeout(() => fin(null), 5000);
    try {
      navigator.geolocation.getCurrentPosition(
        p => { clearTimeout(tm); fin({ lat: p.coords.latitude, lon: p.coords.longitude }); },
        () => { clearTimeout(tm); fin(null); },
        { enableHighAccuracy: false, maximumAge: 300000, timeout: 4500 }
      );
    } catch (e) { clearTimeout(tm); fin(null); }
  });
}
async function _whereGetTdt() {
  if (_whereTdt !== null) return _whereTdt;
  try {
    if (sb) {
      const r = await sb.from('app_config').select('value').eq('key', 'navigation').maybeSingle();
      const v = r && !r.error && r.data && r.data.value;
      if (v && typeof v.tdt === 'string' && /^[0-9a-f]{32}$/i.test(v.tdt)) { _whereTdt = v.tdt; return _whereTdt; }
    }
  } catch (e) {}
  _whereTdt = '';
  return '';
}
function _whereFetchMore(cat) {
  if (_whereFetchP && _whereFetchCat === cat) return _whereFetchP;
  const mySeq = ++_whereFetchSeq;
  _whereFetchCat = cat;
  const p = (async () => {
  try {
    const pos = await _whereGetPos();
    if (!pos) return;
    if (_whereLiveCursor.cat !== cat) _whereLiveCursor = { cat, kwIdx: 0, radIdx: 0, start: 0 };
    const abroad = _whereOutCN(pos.lat, pos.lon);
    const kws = (abroad ? WHERE_LIVE_KW_EN[cat] : WHERE_LIVE_KW[cat]) || (abroad ? WHERE_LIVE_KW_EN['全部'] : WHERE_LIVE_KW['全部']);
    const rads = [4000, 12000, 30000, 80000];
    const tdt = abroad ? '' : await _whereGetTdt();
    const seen = _whereSeenSet();
    const queued = new Set(_whereLiveQ.map(x => x.name));
    for (let tries = 0; tries < 4 && _whereLiveQ.length < 8; tries++) {
      const kw = kws[_whereLiveCursor.kwIdx % kws.length];
      const radius = rads[Math.min(_whereLiveCursor.radIdx, rads.length - 1)];
      let items = [];
      if (tdt && !abroad) {
        try {
          const post = { keyWord: kw, level: 14, queryRadius: radius, pointLonlat: pos.lon.toFixed(6) + ',' + pos.lat.toFixed(6), queryType: 3, start: _whereLiveCursor.start, count: 20, show: 2 };
          const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 5000);
          const r = await fetch('https://api.tianditu.gov.cn/v2/search?postStr=' + encodeURIComponent(JSON.stringify(post)) + '&type=query&tk=' + tdt, { signal: ac.signal });
          clearTimeout(tm);
          if (r.ok) {
            const d = await r.json();
            items = (d && d.pois || []).map(p => {
              const m = /(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)/.exec(String(p.lonlat || ''));
              if (!m || !p.name) return null;
              const lat = +m[2], lon = +m[1], dm = _whereDistM(pos, { lat, lon });
              return { live: true, cat, tag: kw, name: String(p.name).trim(), addr: String(p.address || p.typeName || '').trim(), lat, lon, distM: dm, desc: (dm < 1000 ? Math.round(dm) + ' 米' : (dm / 1000).toFixed(1) + ' 公里') + (p.address ? ' · ' + p.address : ''), kw: String(p.name).trim() };
            }).filter(Boolean);
          }
        } catch (e) {}
      }
      if (!items.length) {
        try {
          const shifts = [[0,0],[1,0],[-1,0],[0,1],[0,-1],[0.7,0.7],[-0.7,0.7],[0.7,-0.7],[-0.7,-0.7]];
          const sh = shifts[_whereLiveCursor.radIdx === 0 ? 0 : ((_whereLiveCursor.kwIdx + _whereLiveCursor.start) % (shifts.length - 1)) + 1];
          const deg = _whereLiveCursor.radIdx === 0 ? 0 : (_whereLiveCursor.radIdx === 1 ? 0.045 : _whereLiveCursor.radIdx === 2 ? 0.11 : 0.22);
          const qLat = Math.max(-85, Math.min(85, pos.lat + sh[0] * deg));
          const qLon = pos.lon + sh[1] * deg;
          const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 5000);
          const r = await fetch('https://photon.komoot.io/api/?q=' + encodeURIComponent(kw) + '&lat=' + qLat.toFixed(5) + '&lon=' + qLon.toFixed(5) + '&limit=25', { signal: ac.signal });
          clearTimeout(tm);
          if (r.ok) {
            const d = await r.json();
            items = (d && d.features || []).map(f => {
              const c = f && f.geometry && f.geometry.coordinates, pr = f && f.properties || {};
              if (!c || !pr.name) return null;
              const lon = +c[0], lat = +c[1], dm = _whereDistM(pos, { lat, lon });
              if (dm > radius * 1.5) return null;
              const addr = [pr.city, pr.district, pr.street].filter(Boolean).join('');
              return { live: true, cat, tag: kw, name: String(pr.name).trim(), addr, lat, lon, distM: dm, desc: (dm < 1000 ? Math.round(dm) + ' 米' : (dm / 1000).toFixed(1) + ' 公里') + (addr ? ' · ' + addr : ''), kw: String(pr.name).trim() };
            }).filter(Boolean);
          }
        } catch (e) {}
      }
      const fresh = items.filter(x => x.name && !seen.has(x.name) && !queued.has(x.name));
      for (let i = fresh.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = fresh[i]; fresh[i] = fresh[j]; fresh[j] = t; }
      if (mySeq !== _whereFetchSeq || cat !== _whereCat) return;
      fresh.forEach(x => { queued.add(x.name); _whereLiveQ.push(x); });
      _whereLiveCursor.kwIdx++;
      if (_whereLiveCursor.kwIdx % kws.length === 0) {
        if (_whereLiveCursor.radIdx < rads.length - 1) _whereLiveCursor.radIdx++;
        else _whereLiveCursor.start = (_whereLiveCursor.start + 20) % 100;
      }
    }
  } finally { if (_whereFetchP === p) { _whereFetchP = null; _whereFetchCat = ''; } }
  })();
  _whereFetchP = p;
  return p;
}

/* ================= 20261206r 聊天媒体与文件相册 + 轻量投票 ================= */
let cmState = { conv: '', tab: 'image', items: [], cursor: null, hasMore: false, loading: false, gen: 0 };
let cmVideoMsg = null;
function closeCmVideo() {
  const vm = $('cm-video-modal');
  if (vm) { vm.classList.remove('active'); vm.setAttribute('aria-hidden', 'true'); }
  const vb = $('cm-video-box');
  if (vb) { const v = vb.querySelector('video'); if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} } vb.innerHTML = ''; }
  cmVideoMsg = null;
}
function openCmVideo(m) {
  if (!m || !m.body || !isStoreUrl(m.body)) return;
  stopAudio(); musicPause();
  cmVideoMsg = m;
  const vb = $('cm-video-box');
  if (vb) vb.innerHTML = '<video src="' + esc(disp(m.body)) + '" controls autoplay playsinline webkit-playsinline></video>';
  const vm = $('cm-video-modal');
  if (vm) { vm.classList.add('active'); vm.setAttribute('aria-hidden', 'false'); }
}
function closeMediaGallery() {
  closeCmVideo();
  const el = $('chat-media');
  if (el) { el.classList.remove('active'); el.setAttribute('aria-hidden', 'true'); }
  const b = $('cm-body'); if (b) b.innerHTML = '';
  cmState = { conv: '', tab: 'image', items: [], cursor: null, hasMore: false, loading: false, gen: cmState.gen + 1 };
}
function renderMediaGallery() {
  const box = $('cm-body'); if (!box) return;
  const tabs = $('cm-tabs');
  if (tabs) tabs.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.tab === cmState.tab));
  const list = cmState.items.filter(m => m.type === cmState.tab);
  if (!list.length && cmState.loading) { box.innerHTML = '<div class="cm-empty">正在加载…</div>'; return; }
  if (!list.length) {
    const label = cmState.tab === 'image' ? '图片' : cmState.tab === 'video' ? '视频' : '文件';
    box.innerHTML = cmState.err ? '<div class="cm-empty">加载失败，请检查网络</div><button type="button" class="cm-more" data-cm-more="1">点击重试</button>' : '<div class="cm-empty">这里还没有' + label + '记录</div>' + (cmState.hasMore ? '<button type="button" class="cm-more" data-cm-more="1">继续往更早翻找</button>' : '');
    return;
  }
  let h = '';
  if (cmState.tab === 'image') {
    h = '<div class="cm-grid">' + list.map(m => {
      const full = disp(m.body), src = /[#&]t=1(?:&|$)/.test(full) ? full.split('#')[0] + '.t' : full;
      return '<div class="cm-cell" data-cm-img="' + esc(m.id) + '"><img src="' + esc(src) + '" data-full="' + esc(full) + '" alt="" loading="lazy" onerror="this.onerror=null;if(this.dataset.full&&!this.dataset.tf){this.dataset.tf=\'1\';this.src=this.dataset.full;}"><button type="button" class="cm-loc" data-cm-go="' + esc(m.id) + '">定位</button></div>';
    }).join('') + '</div>';
  } else if (cmState.tab === 'video') {
    h = '<div class="cm-grid">' + list.map(m => {
      const cov = (typeof m.cover === 'string' && isStoreUrl(m.cover)) ? disp(m.cover) : disp(String(m.body).split(/[?#]/)[0] + '.jpg');
      return '<div class="cm-cell" data-cm-vid="' + esc(m.id) + '"><img src="' + esc(cov) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'"><span class="cm-play"><svg class="ic" viewBox="0 0 24 24" style="width:28px;height:28px;fill:currentColor;stroke:none"><polygon points="8,5 19,12 8,19"/></svg></span>' + (m.dur > 0 ? '<span class="cm-dur">' + esc(fmtDur(m.dur)) + '</span>' : '') + '<button type="button" class="cm-loc" data-cm-go="' + esc(m.id) + '">定位</button></div>';
    }).join('') + '</div>';
  } else {
    h = '<div class="cm-files">' + list.map(m => {
      const f = parseFile(m.body) || { u: '', n: '文件', s: 0 };
      const ext = (extOfName(f.n) || '文件').slice(0, 4).toUpperCase();
      const dt = m.created_at ? new Date(m.created_at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';
      return '<div class="cm-file" data-cm-file="' + esc(m.id) + '"><span class="cm-ext">' + esc(ext) + '</span><div class="cm-fm"><div class="cm-fn">' + esc(f.n) + '</div><div class="cm-fs">' + esc([f.s ? fmtSize(f.s) : '', dt].filter(Boolean).join(' · ')) + '</div></div><button type="button" class="cm-go" data-cm-go="' + esc(m.id) + '">定位</button></div>';
    }).join('') + '</div>';
  }
  if (cmState.hasMore) h += '<button type="button" class="cm-more" data-cm-more="1"' + (cmState.loading ? ' disabled' : '') + '>' + (cmState.loading ? '正在加载…' : '加载更早的记录') + '</button>';
  box.innerHTML = h;
}
async function loadMediaGalleryMore() {
  if (!sb || !cmState.conv || cmState.loading) return;
  const gen = cmState.gen, cGen = chatGeneration;
  cmState.loading = true; renderMediaGallery();
  try {
    let q = sb.from('messages').select('id,conv_key,from_acc,to_acc,type,body,dur,cover,created_at')
      .eq('conv_key', cmState.conv).in('type', ['image', 'video', 'file'])
      .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(60);
    const clrAt = clrOf(cmState.conv);
    if (clrAt > 0) q = q.gt('created_at', new Date(clrAt).toISOString());
    q = beforeMessage(q, cmState.cursor);
    const { data, error } = await q;
    if (error) throw error;
    if (gen !== cmState.gen || cGen !== chatGeneration) return;
    const raw = data || [];
    const seen = new Set(cmState.items.map(x => x.id));
    cmState.err = false;
    raw.map(rowToMsg).filter(m => m && !isHidden(m) && m.body && !seen.has(m.id) && (m.type === 'file' || isStoreUrl(m.body))).forEach(m => cmState.items.push(m));
    cmState.cursor = raw.length ? raw[raw.length - 1] : cmState.cursor;
    cmState.hasMore = raw.length >= 60;
  } catch (e) { cmState.err = true; logErr('media-gallery', e); toast('加载相册失败，请稍后重试'); }
  if (gen !== cmState.gen || cGen !== chatGeneration) return;
  cmState.loading = false; renderMediaGallery();
}
function openMediaGallery(convKey) {
  const conv = convKey || S.conv; if (!conv) return;
  closeCmVideo(); closeSearch();
  cmState = { conv, tab: 'image', items: [], cursor: null, hasMore: true, loading: false, err: false, gen: cmState.gen + 1 };
  const el = $('chat-media');
  if (el) { el.classList.add('active'); el.setAttribute('aria-hidden', 'false'); }
  loadMediaGalleryMore();
}
function sendPollToConv(conv, peer, poll) {
  const body = SEP + 'P' + SEP + JSON.stringify(poll);
  if (conv === S.conv) {
    if (!canSendHere()) { toast('当前会话已禁言或拉黑，无法发起投票'); return; }
    const m = newMsg('text', body);
    addLocal(m);
    toast('投票已发出');
    return;
  }
  const gp = isGroupKey(conv);
  if (!gp && isBlocked(peer)) { toast('你已拉黑对方，无法发起投票'); return; }
  if (gp && groupMuteState(gidOf(conv)).muted) { toast('该群已禁言，无法发起投票'); return; }
  const m = { id: uuid(), conv, from_acc: ME(), to_acc: gp ? conv : peer, type: 'text', body, dur: 0, created_at: stampAfterClr(conv), _st: 'sending' };
  S.out.set(m.id, m); saveOutQueue();
  touchConv(conv, previewOf(m), m.created_at, false);
  deliver(m);
  toast('已发起投票');
  openConv(conv, gp ? conv : peer);
}
function openPollComposer(preset) {
  const p = preset || {};
  openForm('发起投票', [
    { label: '投票标题', ph: '比如：今晚吃什么？', val: p.q || '', max: 60 },
    { label: '选项（用逗号或顿号隔开，2 至 8 项）', ph: '比如：火锅，烧烤，日料', val: Array.isArray(p.opts) ? p.opts.join('，') : '', max: 240 },
    { label: '多选设置（留空为单选，填“多选”可多选）', ph: '留空单选 / 填 多选', val: p.multi ? '多选' : '', max: 10 }
  ], (vals) => {
    const q = String((vals && vals[0]) || '').trim();
    if (!q) return '请先填投票标题';
    const rawOpts = String((vals && vals[1]) || '').split(/[,，、\n]+/).map(x => x.replace(/\u2063+/g, '').trim()).filter(Boolean);
    const opts = Array.from(new Set(rawOpts)).slice(0, 8);
    if (opts.length < 2) return '请至少填写 2 个不同的选项（用逗号隔开）';
    const multi = /多|1|yes|true/i.test(String((vals && vals[2]) || '').trim()) ? 1 : 0;
    const poll = { q: q.replace(/\u2063+/g, '').slice(0, 80), o: opts.map(x => x.slice(0, 40)), m: multi };
    if (p.pickTarget) {
      setTimeout(() => {
        const items = [];
        if (S.conv) items.push({ label: '发到当前聊天', fn: () => sendPollToConv(S.conv, S.peer, poll) });
        (GRP.list || []).forEach(g => { const ck = 'g:' + g.id; if (ck !== S.conv) items.push({ label: '群聊：' + g.name, fn: () => sendPollToConv(ck, ck, poll) }); });
        (S.friends || []).forEach(a => { const ck = convKeyOf(ME(), a); if (ck !== S.conv) items.push({ label: '好友：' + peerName(a), fn: () => sendPollToConv(ck, a, poll) }); });
        items.push({ label: '取消', fn: null });
        if (items.length <= 1) { toast('先加个好友或建个群聊再来发起投票'); return; }
        openActs('选择要发起投票的聊天', items);
      }, 60);
      return null;
    }
    if (!S.conv) return '请先进入一个聊天';
    sendPollToConv(S.conv, S.peer, poll);
    return null;
  }, '发起投票');
}
function castVote(pid, idx) {
  if (!S.conv || !pid) return;
  if (!canSendHere()) { toast('当前会话已禁言或拉黑，无法投票'); return; }
  const target = S.msgs.find(x => x.id === pid);
  if (!target) return;
  if (target._st) { toast('投票正在发送，请稍候'); return; }
  const poll = parsePollMsg(target.body);
  if (!poll || idx < 0 || idx >= poll.o.length) return;
  const nowMs = Date.now(); S._voteAt = S._voteAt || {};
  if (nowMs - (S._voteAt[pid] || 0) < 400) return;
  S._voteAt[pid] = nowMs;
  const byUser = (S._polls && S._polls.get(pid)) || new Map();
  const prev = byUser.get(ME()) || [];
  let next;
  if (poll.m) {
    next = prev.indexOf(idx) >= 0 ? prev.filter(x => x !== idx) : prev.concat([idx]).sort((a, b) => a - b);
  } else {
    next = prev.length === 1 && prev[0] === idx ? [] : [idx];
  }
  const vm = newMsg('text', SEP + 'V' + pid + SEP + next.join(','));
  S.out.set(vm.id, vm); S.msgs.push(vm); saveOutQueue();
  chatRender(S.stick);
  deliver(vm, true);
  try { SFX.tap(); } catch (e) {}
}

function nextWhereSpot(pool) {
  const keys = pool.map(x => x.name);
  _whereBag = _whereBag.filter(k => keys.indexOf(k) >= 0);
  if (!_whereBag.length) {
    _whereBag = keys.slice();
    for (let i = _whereBag.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = _whereBag[i]; _whereBag[i] = _whereBag[j]; _whereBag[j] = tmp;
    }
    if (_whereBag.length > 1 && _whereBag[0] === _whereLastKey) {
      const first = _whereBag.shift(); _whereBag.push(first);
    }
  }
  const pickedKey = _whereBag.shift();
  _whereLastKey = pickedKey;
  return pool.find(x => x.name === pickedKey) || pool[0];
}
async function openWhereToday() {
  const uid = S.uid || 'guest';
  const savedKey = 'ch2whereFav:' + uid;
  const favs = (LS.get(savedKey, []) || []).map(f => Object.assign({ cat: '我的私藏' }, f));
  const allPool = WHERE_SPOTS.concat(favs);
  const cats = ['全部', '吃喝小店', '公园自然', '文艺看展', '夜景水岸'].concat(favs.length ? ['我的私藏'] : []);
  let pick = null;
  if (_whereCat !== '我的私藏') {
    if (!_whereLiveQ.length && navigator.onLine !== false) {
      toast('正在为你找附近不重复的真实去处…');
      await _whereFetchMore(_whereCat);
    }
    if (_whereLiveQ.length) {
      pick = _whereLiveQ.shift();
      _whereMarkSeen(pick.name);
      if (_whereLiveQ.length < 3) _whereFetchMore(_whereCat);
    }
  }
  if (!pick) {
    const mapCat = { '吃喝小店': ['夜市小店', '城市老街'], '公园自然': ['山野公园', '日落水岸'], '文艺看展': ['工业文艺', '城市老街'], '夜景水岸': ['深夜放空', '日落水岸'], '我的私藏': ['我的私藏'] };
    const allow = mapCat[_whereCat];
    const filtered = (_whereCat === '全部' || !allow) ? allPool : allPool.filter(x => allow.indexOf(x.cat) >= 0);
    const pool = filtered.length ? filtered : allPool;
    pick = nextWhereSpot(pool);
  }
  const seenCount = _whereSeenSet().size;
  const acts = [
    { label: pick.live ? '换一个附近真实地点（已避开 ' + seenCount + ' 个）' : '换一个灵感（允许定位可推荐无限附近真实去处）', fn: () => setTimeout(openWhereToday, 30) },
    { label: '按分类筛选（当前：' + _whereCat + '）', fn: () => {
      setTimeout(() => {
        openActs('选择想去的分类', cats.map(c => ({
          label: (c === _whereCat ? '当前：' : '') + c,
          fn: () => { _whereCat = c; _whereLiveQ = []; _whereBag = []; setTimeout(openWhereToday, 30); }
        })).concat([{ label: '重置已看过记录（' + seenCount + ' 条）', fn: () => { try { localStorage.removeItem(_whereSeenKey()); } catch (e) {} _whereLiveQ = []; _whereLiveCursor = { cat: _whereCat, kwIdx: 0, radIdx: 0, start: 0 }; toast('已清空看过记录，重新开始推荐'); setTimeout(openWhereToday, 30); } }, { label: '返回', fn: () => setTimeout(openWhereToday, 30) }]));
      }, 30);
    }},
    { label: pick.live ? '直接地图定位去这里' : '去地图搜我附近的真实地点', fn: () => {
      if (pick.live && Number.isFinite(pick.lat) && Number.isFinite(pick.lon)) {
        const h = '#lat=' + pick.lat.toFixed(6) + '&lon=' + pick.lon.toFixed(6) + '&name=' + encodeURIComponent(pick.name) + '&addr=' + encodeURIComponent(pick.addr || '');
        openNavigation(null, null, true, h);
      } else {
        openNavigation(null, null, true, '#q=' + encodeURIComponent(pick.kw || pick.name));
      }
    }},
    { label: '发到聊天发起投票', fn: () => {
      const cleanNm = s => String(s || '').replace(/[,，、\n]+/g, ' ').trim();
      const liveOthers = _whereLiveQ.slice(0, 2).map(x => cleanNm(x.name));
      const others = liveOthers.length >= 2 ? liveOthers : allPool.filter(x => x.name !== pick.name).sort(() => Math.random() - 0.5).slice(0, 2).map(x => cleanNm(x.name));
      setTimeout(() => openPollComposer({ q: '今天去哪玩？', opts: [cleanNm(pick.name)].concat(others), pickTarget: true }), 40);
    }},
    { label: '添加我的私藏地点', fn: () => {
      openForm('记一个我的私藏小众地点', [
        { label: '地点名字', ph: '比如：西郊旧水塔', max: 30 },
        { label: '标签', ph: '比如：看日落 / 安静', max: 16 },
        { label: '为什么推荐', ph: '写一句你的私藏理由', max: 80 }
      ], (vals) => {
        const nm = String((vals && vals[0]) || '').trim();
        if (!nm) return '请先填地点名字';
        const cur = LS.get(savedKey, []) || [];
        cur.unshift({ tag: String((vals && vals[1]) || '我的私藏').trim() || '我的私藏', name: nm, desc: String((vals && vals[2]) || '朋友私藏小众去处').trim(), kw: nm });
        LS.set(savedKey, cur.slice(0, 50));
        toast('已存进你的私藏探点库');
        return null;
      });
    }}
  ];
  if (favs.length) {
    acts.push({
      label: '管理我的私藏（' + favs.length + ' 个）',
      fn: () => {
        const items = favs.map((f, i) => ({
          label: '删除：' + f.name + '（' + f.tag + '）',
          danger: true,
          fn: () => { const c = LS.get(savedKey, []) || []; c.splice(i, 1); if (savedKey) LS.set(savedKey, c); toast('已删除私藏地点'); }
        }));
        items.push({ label: '关闭', fn: null });
        openActs('管理我的私藏探点', items);
      }
    });
  }
  acts.push({ label: '关闭', fn: null });
  openActs('今天去哪 · 随机小众灵感\n\n【' + pick.tag + '】' + pick.name + '\n' + pick.desc, acts);
}
function maybeShowOnboarding() {
  if (!S.uid || !S.me || S.conv || S.convs.length || S.friends.length || (GRP.list && GRP.list.length) || document.querySelector('.sheet.active')) return;
  const k = 'ch2onboard:' + S.uid;
  if (LS.get(k, 0)) return;
  LS.set(k, 1);
  openActs('欢迎来到 Chatter！新号 3 步快速上手：\n1. 去「联系人」搜账号或昵称加第一个好友\n2. 点顶部「动态」看朋友圈，或在聊天里发图、语音和位置\n3. 去「我」调深浅主题、气泡颜色和消息通知', [
    { label: '去联系人加好友', fn: () => { goTab('contacts'); setTimeout(() => { const i = $('search-input'); if (i) i.focus(); }, 120); } },
    { label: '跳过，先随便看看', fn: null }
  ]);
}

function bindUI() {
  /* 登录 / 注册 */
  $('tab-login').onclick = () => { $('tab-login').classList.add('active'); $('tab-register').classList.remove('active'); $('login-form').style.display = ''; $('register-form').style.display = 'none'; msgAuth(''); };
  $('tab-register').onclick = () => { $('tab-register').classList.add('active'); $('tab-login').classList.remove('active'); $('login-form').style.display = 'none'; $('register-form').style.display = ''; msgAuth(''); };
  ['login-acc', 'login-pass', 'reg-acc', 'reg-pass', 'reg-name'].forEach(id => { const el = $(id); if (el) el.addEventListener('input', () => { if ($('auth-msg') && $('auth-msg').textContent) msgAuth(''); }); });
  $('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]'), acc = $('login-acc').value.trim().toLowerCase(), pass = $('login-pass').value;
    if (!acc) { msgAuth('请输入账号'); $('login-acc').focus(); return; }
    if (!pass) { msgAuth('请输入密码'); $('login-pass').focus(); return; }
    btn.disabled = true; msgAuth('登录中…');
    try {
      await ready;
      let { error } = await authTry(() => sb.auth.signInWithPassword({ email: acc + '@chatter.local', password: pass }));
      if (error && isNetErr(error)) { msgAuth(NET_MSG); return; }
      if (error && isInvalidCredErr(error)) { const r2 = await authTry(() => sb.auth.signInWithPassword({ email: acc + '@gmail.com', password: pass })); error = r2.error; if (error && isNetErr(error)) { msgAuth(NET_MSG); return; } }
      if (!error) LS.set('ch2loginAt', Date.now());
    msgAuth(error ? authErrText(error, '登录') : '');
    } catch (err) { msgAuth(isNetErr(err) ? NET_MSG : '登录失败：' + (err.message || '网络异常')); } finally { btn.disabled = false; }
  });
  $('register-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]'), acc = $('reg-acc').value.trim().toLowerCase(), pass = $('reg-pass').value, name = $('reg-name').value.trim();
    if (!/^[a-z0-9_-]{3,20}$/.test(acc)) { msgAuth('账号只能用英文/数字/_/-，3-20 位'); return; }
    if (pass.length < 6) { msgAuth('密码至少 6 位'); return; }
    if (!name) { msgAuth('请输入昵称'); return; }
    btn.disabled = true; msgAuth('注册中…');
    try {
      if (!sb) msgAuth('正在下载程序组件（第一次打开要等一会儿）…');
      await ready;
      msgAuth('注册中…');
      // 以前先单独问一次“账号存不存在”，网络差时多一次失败机会；现在直接注册，重名由服务器回“已注册”
      let { data: up, error } = await authTry(() => sb.auth.signUp({ email: acc + '@chatter.local', password: pass, options: { data: { account_id: acc, nickname: name } } }));
      if (error && /already|registered|exists/i.test(String(error.message || ''))) {   // 重名，或者上一次其实注册成功了、只是回应丢了：用这组账号密码试着登录
        const li = await authTry(() => sb.auth.signInWithPassword({ email: acc + '@chatter.local', password: pass }));
        if (!li.error) { LS.set('ch2loginAt', Date.now()); msgAuth(''); toast('该账号已存在，已为你直接登录'); return; }
        msgAuth(isNetErr(li.error) ? authErrText(li.error, '登录') : '账号已存在'); return;
      }
      if (error) { msgAuth(authErrText(error, '注册')); return; }
      if (!up || !up.user) { msgAuth('注册失败：服务器没有返回账号信息'); return; }
      if (up.session) LS.set('ch2loginAt', Date.now());
      msgAuth(up.session ? '' : '请到邮箱确认后再登录（或在 Supabase 关闭邮箱确认）');
    } catch (err) { msgAuth(!sb ? '程序组件没下载下来（网络不好），请刷新页面再试' : isNetErr(err) ? authErrText(err, '注册') : '注册失败：' + (err.message || '网络异常')); } finally { btn.disabled = false; }
  });

  /* 顶部导航（统一 history.state 状态机：可信 sessionStorage 代际、无损根哨兵/遮罩回弹、刷新滚动持久化、唯一ID防撞） */
  const NAV_HIST = [];
  const NAV_SCROLL = new Map();
  const NAV_AUTH_KEY = 'ch2navAuth';
  let navBootId = 'nb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
  let navSessionGen = 1;
  let navSeqId = 1;
  let navCurrentId = 1;
  let navCurrentIdx = 0;
  let navMinBackIdx = 0;
  let navRevertPending = 0;
  let navReconciledFromHistory = false;
  let currentTabName = 'convs';
  function navCurrentUid() {
    try { return String((S && S.uid) || (typeof peekUid === 'function' ? peekUid() : '') || ''); } catch (e) { return ''; }
  }
  function navReadAuth() {
    try {
      if (typeof sessionStorage === 'undefined') return null;
      const raw = sessionStorage.getItem(NAV_AUTH_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (e) { return null; }
  }
  function navWriteAuth() {
    try {
      if (typeof sessionStorage === 'undefined') return;
      sessionStorage.setItem(NAV_AUTH_KEY, JSON.stringify({
        bootId: navBootId,
        gen: navSessionGen,
        maxId: navSeqId,
        minBackIdx: navMinBackIdx,
        uid: navCurrentUid()
      }));
    } catch (e) {}
  }
  function navMakeState(tab, id, idx, scrollTop, armedGuard) {
    const s = { chNav: 1, bootId: navBootId, gen: navSessionGen, id: id, idx: idx, tab: tab, scrollTop: scrollTop || 0 };
    if (armedGuard) s.chNavGuard = 1;
    return s;
  }
  function navPersistCurrentScroll() {
    try {
      const sc = document.querySelector('main');
      const top = sc ? sc.scrollTop : 0;
      NAV_SCROLL.set(navCurrentId, top);
      if (typeof history !== 'undefined' && history.replaceState && history.state && history.state.chNav === 1 && history.state.bootId === navBootId && history.state.gen === navSessionGen) {
        const keepGuard = !!history.state.chNavGuard;
        history.replaceState(navMakeState(currentTabName, navCurrentId, navCurrentIdx, top, keepGuard), '');
      }
    } catch (e) {}
  }
  function navSyncDomTab(name, restoreScroll) {
    const target = $('tab-' + name);
    if (!target) return;
    currentTabName = name;
    document.querySelectorAll('.app-nav button').forEach(b => b.classList.toggle('active', b.dataset.tab === name || (name === 'moments' && b.dataset.tab === 'convs') || (name === 'apps' && b.dataset.tab === 'me')));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    target.classList.add('active');
    if ($('btn-top-moments')) $('btn-top-moments').classList.toggle('on', name === 'moments');
    const sc = document.querySelector('main');
    if (sc && typeof restoreScroll === 'number') { try { sc.scrollTop = restoreScroll; } catch (e) {} }
  }
  // NAV-R7-02 & NAV-R6-03: Only reconcile existing history.state when it matches trusted sessionStorage authority (never self-attest stale account state).
  (function initNavFromHistory() {
    try {
      const existing = typeof history !== 'undefined' ? history.state : null;
      const auth = navReadAuth();
      const curUid = navCurrentUid();
      const authValid = !!(auth && auth.bootId && Number(auth.gen) > 0 && (!curUid || !auth.uid || auth.uid === curUid));
      if (authValid && existing && existing.chNav === 1 && existing.bootId === auth.bootId && Number(existing.gen) === Number(auth.gen) && existing.tab && $('tab-' + existing.tab)) {
        navBootId = String(auth.bootId);
        navSessionGen = Number(auth.gen);
        navCurrentId = Number(existing.id) > 0 ? Number(existing.id) : 1;
        navSeqId = Math.max(1, Number(auth.maxId) || 1, navCurrentId);
        navCurrentIdx = Number.isFinite(Number(existing.idx)) ? Number(existing.idx) : 0;
        navMinBackIdx = Number.isFinite(Number(auth.minBackIdx)) ? Number(auth.minBackIdx) : navCurrentIdx;
        navReconciledFromHistory = true;
        const scTop = typeof existing.scrollTop === 'number' ? existing.scrollTop : 0;
        NAV_SCROLL.set(navCurrentId, scTop);
        navSyncDomTab(existing.tab, scTop);
        navWriteAuth();
      } else {
        if (auth && Number(auth.gen) > 0) navSessionGen = Number(auth.gen) + 1;
        if (auth && Number(auth.maxId) > 0) navSeqId = Number(auth.maxId) + 1;
        navCurrentId = navSeqId;
        const stalePhysIdx = (existing && existing.chNav === 1 && typeof existing.idx === 'number' && Number.isFinite(existing.idx)) ? existing.idx : 0;
        navCurrentIdx = stalePhysIdx;
        navMinBackIdx = stalePhysIdx;
        navReconciledFromHistory = false;
        navSyncDomTab('convs', 0);
        navWriteAuth();
        if (typeof history !== 'undefined' && history.replaceState) {
          history.replaceState(navMakeState('convs', navCurrentId, navCurrentIdx, 0, false), '');
        }
      }
    } catch (e) {}
  })();
  try {
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('pagehide', navPersistCurrentScroll);
      window.addEventListener('beforeunload', navPersistCurrentScroll);
    }
  } catch (e) {}
  window.__chatterClearNavHistory = function () {
    NAV_HIST.length = 0;
    NAV_SCROLL.clear();
    navBootId = 'nb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    navSessionGen++;
    navSeqId++;
    navCurrentId = navSeqId;
    // NAV-R9-01: Keep navCurrentIdx at its TRUE physical history slot position so both physical back (< idx) and forward (> idx) stay strictly monotonic!
    const curStateIdx = (typeof history !== 'undefined' && history.state && typeof history.state.idx === 'number') ? history.state.idx : navCurrentIdx;
    navCurrentIdx = Number.isFinite(curStateIdx) ? curStateIdx : 0;
    navMinBackIdx = navCurrentIdx;
    navRevertPending = 0;
    navReconciledFromHistory = false;
    navSyncDomTab('convs', 0);
    navWriteAuth();
    try {
      if (typeof history !== 'undefined' && history.replaceState) {
        history.replaceState(navMakeState('convs', navCurrentId, navCurrentIdx, 0, false), '');
      }
    } catch (e) {}
  };
  window.__chatterNavBack = function () {
    if (navCurrentIdx > navMinBackIdx && typeof history !== 'undefined' && typeof history.back === 'function') {
      navPersistCurrentScroll();
      history.back();
      return true;
    }
    if (NAV_HIST.length === 0) return false;
    const prev = NAV_HIST.pop();
    if (!prev || !prev.tab) return false;
    navCurrentIdx = Math.max(0, navCurrentIdx - 1);
    navCurrentId = prev.id || navCurrentId;
    activateTab(prev.tab, { fromPopstate: true, navId: navCurrentId, navIdx: navCurrentIdx, restoreScroll: prev.scrollTop });
    return true;
  };
  function navRevertPopWithoutTruncating(e, fallbackKeep) {
    const st = (e && e.state) || (typeof history !== 'undefined' ? history.state : null);
    if (st && typeof history !== 'undefined') {
      // NAV-R7-01 & NAV-R10-01: Separate physical slot direction from account data validity.
      // Stale-account entries (st.gen !== navSessionGen) are untrusted for tab/scroll data,
      // but still occupy real physical slots in this tab's history stack and must revert cleanly.
      if (st.chNavRoot === 1 && typeof history.forward === 'function') {
        navRevertPending++;
        history.forward();
        return;
      }
      if (st.chNav === 1 && typeof st.idx === 'number' && Number.isFinite(st.idx)) {
        if (st.idx < navCurrentIdx && typeof history.forward === 'function') {
          navRevertPending++;
          history.forward();
          return;
        }
        if (st.idx > navCurrentIdx && typeof history.back === 'function') {
          navRevertPending++;
          history.back();
          return;
        }
      }
    }
    if (typeof fallbackKeep === 'function') fallbackKeep();
  }
  function activateTab(name, opts) {
    const target = $('tab-' + name);
    if (!target) return;
    const sc = document.querySelector('main');
    const fromPop = !!(opts && (opts.fromPopstate || opts.fromBack));
    if (fromPop) {
      if (sc && navCurrentId && !(opts && opts.skipSaveLeaving)) NAV_SCROLL.set(navCurrentId, sc.scrollTop);
      if (opts && typeof opts.navId === 'number') {
        navCurrentId = opts.navId;
        if (navCurrentId > navSeqId) { navSeqId = navCurrentId; navWriteAuth(); }
      }
      if (opts && typeof opts.navIdx === 'number') navCurrentIdx = opts.navIdx;
    } else if (currentTabName && currentTabName !== name) {
      const shouldCloseChat = !!(S.conv && ((opts && opts.closeChatFirst) || (name !== 'convs' && window.innerWidth >= 980)));
      const hadChatHist = !!(shouldCloseChat && S.hist && typeof history !== 'undefined' && history.state && history.state.chat);
      if (shouldCloseChat) closeChat();
      lastChatClosedAt = 0;
      const leavingScroll = sc ? sc.scrollTop : 0;
      NAV_SCROLL.set(navCurrentId, leavingScroll);
      if (!hadChatHist) {
        try {
          if (typeof history !== 'undefined' && history.replaceState) {
            const keepGuard = !!(history.state && history.state.chNavGuard);
            history.replaceState(navMakeState(currentTabName, navCurrentId, navCurrentIdx, leavingScroll, keepGuard), '');
          }
        } catch (e) {}
      }
      NAV_HIST.splice(navCurrentIdx);
      NAV_HIST.push({ tab: currentTabName, scrollTop: leavingScroll, id: navCurrentId });
      if (NAV_HIST.length > 40) NAV_HIST.shift();
      navCurrentIdx = navCurrentIdx + 1;
      navCurrentId = ++navSeqId;
      navWriteAuth();
      try {
        if (typeof history !== 'undefined') {
          if (hadChatHist && history.replaceState) {
            history.replaceState(navMakeState(name, navCurrentId, navCurrentIdx, 0, false), '');
          } else if (history.pushState) {
            history.pushState(navMakeState(name, navCurrentId, navCurrentIdx, 0, false), '');
          }
        }
      } catch (e) {}
    }
    const targetScroll = fromPop
      ? ((opts && opts.skipSaveLeaving) ? (typeof opts.restoreScroll === 'number' ? opts.restoreScroll : 0)
        : (NAV_SCROLL.has(navCurrentId) ? NAV_SCROLL.get(navCurrentId) : (opts && typeof opts.restoreScroll === 'number' ? opts.restoreScroll : 0)))
      : 0;
    navSyncDomTab(name, targetScroll);
    if (name === 'me') { probeAccountService(false); renderEnv(); }
    if (name === 'contacts') grpInvitesLoad(true);
    if (name === 'apps') renderApps();
    clearTimeout(_moSeenT);
    if (name === 'moments') { momentNotifyCheck(); paintMomentsHead(); applyMomentCover(); loadMyCover(); momentsLoad(true); _moSeenT = setTimeout(markMomentsSeen, 1500); }
  }
  window.__chOpenTab = activateTab;
  document.querySelectorAll('.app-nav button').forEach(btn => {
    btn.onclick = () => activateTab(btn.dataset.tab);
  });
  if ($('btn-top-moments')) $('btn-top-moments').onclick = () => {
    if ($('tab-moments').classList.contains('active')) {
      if (!window.__chatterNavBack || !window.__chatterNavBack()) activateTab('convs');
    } else {
      activateTab('moments');
    }
  };
  if ($('mo-back-convs')) $('mo-back-convs').onclick = () => { if (!window.__chatterNavBack || !window.__chatterNavBack()) activateTab('convs'); };
  if ($('btn-me-tools')) $('btn-me-tools').onclick = () => {};
  if ($('ap-back-me')) $('ap-back-me').onclick = () => { if (!window.__chatterNavBack || !window.__chatterNavBack()) activateTab('me'); };
  setInterval(() => { try { if (!document.hidden && $('tab-me').classList.contains('active')) renderEnv(); } catch (e) {} }, 1500);   // 诊断页自动刷新：实时通道连上后会自己变绿
  let lpT = 0, lpFired = 0;
  const cl = $('conv-list');
  cl.addEventListener('click', e => { if (now() - lpFired < 700) return; const it = e.target.closest('.conv-item'); if (it) openConv(it.dataset.key, it.dataset.peer); });
  const lpOpen = it => { lpFired = now(); try { if (navigator.vibrate) navigator.vibrate(30); } catch (x) {} convActs(it); };
  cl.addEventListener('contextmenu', e => { const it = e.target.closest('.conv-item'); if (!it) return; e.preventDefault(); lpOpen(it); });
  cl.addEventListener('touchstart', e => { const it = e.target.closest('.conv-item'); if (!it) return; clearTimeout(lpT); lpT = setTimeout(() => lpOpen(it), 600); }, { passive: true });
  // 电脑上按住鼠标左键也能弹出会话菜单（以前只有右键/长按，鼠标按住没反应）
  cl.addEventListener('mousedown', e => { if (e.button !== 0) return; const it = e.target.closest('.conv-item'); if (!it) return; clearTimeout(lpT); lpT = setTimeout(() => lpOpen(it), 600); });
  ['mouseup', 'mouseleave', 'mousemove'].forEach(ev => cl.addEventListener(ev, () => clearTimeout(lpT)));
  ['touchend', 'touchmove', 'touchcancel'].forEach(ev => cl.addEventListener(ev, () => clearTimeout(lpT), { passive: true }));
  $('friend-list').addEventListener('click', e => {
    const it = e.target.closest('.friend-item'); if (!it) return; const acc = it.dataset.acc;
    if (e.target.closest('.act-chat')) openConv(convKeyOf(ME(), acc), acc); else openProfile(acc);
  });
  $('request-list').addEventListener('click', e => {
    const it = e.target.closest('.req-item'); if (!it) return;
    if (it.dataset.gi) {
      if (e.target.closest('.act-gi-ok')) grpInviteAccept(it.dataset.id);
      else if (e.target.closest('.act-gi-no')) grpInviteDecline(it.dataset.id);
      return;
    }
    if (e.target.closest('.act-accept')) acceptRequest(it.dataset.id); else if (e.target.closest('.act-decline')) declineRequest(it.dataset.id);
  });
  $('search-results').addEventListener('click', e => {
    const c = e.target.closest('.act-chat'), a = e.target.closest('.act-add');
    if (c) openConv(convKeyOf(ME(), c.dataset.acc), c.dataset.acc); else if (a) addFriend(a);
  });
  const si = $('search-input');
  si.addEventListener('input', () => { ++friendSearchSequence; clearTimeout(searchT); searchT = setTimeout(() => runSearch(si.value).catch(e => logErr('search', e)), 280); });
  si.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchT); if (!si.value.trim()) { toast('请输入账号或昵称'); si.focus(); return; } runSearch(si.value).catch(x => logErr('search', x)); } });
  $('search-btn').onclick = () => { clearTimeout(searchT); if (!si.value.trim()) { toast('请输入账号或昵称'); si.focus(); return; } runSearch(si.value).catch(x => logErr('search', x)); };

  /* 聊天窗口 */
  $('chat-back').onclick = backFromChat;
  // 仅在已安装的独立窗口且确实存在旧页面时保护根页面。浏览器自己的“返回”仍可离开站点。
  const needGuard = isStandaloneApp() ? true : !document.referrer;
  function armGuard() {
    try {
      history.replaceState({ chNavRoot: 1, bootId: navBootId, gen: navSessionGen }, '', location.href);
      history.pushState(navMakeState(currentTabName, navCurrentId, navCurrentIdx, 0, true), '', location.href);
    } catch (e) {}
  }
  // Never fire armGuard when reloading a reconciled mid-history / already-guarded session (preserves forward stack!).
  if (needGuard && !navReconciledFromHistory && !(history.state && (history.state.chNavGuard || history.state.chat))) armGuard();
  // WebKit 能交给网页处理的左侧手势只在聊天层消费。地图、弹层和浏览器保留自己的手势。
  let edgeSwipe = null;
  const chatView = $('chat-view');
  chatView.addEventListener('touchstart', e => {
    const t = e.touches[0];
    edgeSwipe = S.conv && !spaceState.open && !(window.ChatterListen && window.ChatterListen.isOpen()) && e.touches.length === 1 && t.clientX <= 18
      ? { x: t.clientX, y: t.clientY, chat: S.conv, taken: false } : null;
  }, { passive: true });
  chatView.addEventListener('touchmove', e => {
    if (!edgeSwipe) return;
    if (e.touches.length !== 1 || !e.cancelable) { edgeSwipe = null; return; }
    const t = e.touches[0], dx = t.clientX - edgeSwipe.x, dy = Math.abs(t.clientY - edgeSwipe.y);
    if (!edgeSwipe.taken && dy > 10 && dy >= dx) { edgeSwipe = null; return; }
    if (dx > 14 && dx > dy * 2) edgeSwipe.taken = true;
    if (edgeSwipe.taken) e.preventDefault();
  }, { passive: false });
  chatView.addEventListener('touchend', e => {
    const swipe = edgeSwipe, t = e.changedTouches[0]; edgeSwipe = null;
    if (!swipe || !swipe.taken || !t || swipe.chat !== S.conv) return;
    if (t.clientX - swipe.x >= 64 && t.clientX - swipe.x > Math.abs(t.clientY - swipe.y) * 2) { try { if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur(); } catch (err) {} backFromChat(); }
  }, { passive: true });
  chatView.addEventListener('touchcancel', () => { edgeSwipe = null; }, { passive: true });
  window.addEventListener('popstate', (e) => {
    if (navRevertPending > 0) { navRevertPending--; return; }
    const keepGuard = () => { if (S.conv) history.pushState({ chat: 1 }, ''); else if (needGuard) armGuard(); };
    if ($('priv-veil')?.classList.contains('on')) { navRevertPopWithoutTruncating(e, keepGuard); return; }
    if (navPanel) { if (!navPanel.closing) { try { if (navPanel.frame && navPanel.frame.contentWindow && navPanel.frame.contentWindow.handleChatterBack && navPanel.frame.contentWindow.handleChatterBack()) { history.pushState({ navigation: true }, ''); return; } } catch (err) {} } closeNavigation(false); return; }
    if (S.call || GC.on) { navRevertPopWithoutTruncating(e, keepGuard); return; }   // 通话或群语音界面不让滑走，且不截断前进历史
    if (window.ChatterSearch && window.ChatterSearch.onPop(e)) return;   // 搜索里：退一层（结果页 → 首页 → 关掉）
    if (window.ChatterMusic && window.ChatterMusic.onPop(e)) return;     // 音乐里：退一层（正在播放 → 列表 → 首页 → 关掉）
    const keepState = () => { if (S.conv) history.pushState({ chat: 1 }, ''); else if (needGuard) armGuard(); };
    if ($('lightbox')?.classList.contains('open') || $('lightbox')?.classList.contains('active')) { closeLightbox(); keepState(); return; }
    if ($('cm-video-modal')?.classList.contains('active')) { closeCmVideo(); keepState(); return; }
    if ($('text-zoom')?.classList.contains('active')) { closeTextZoom(); keepState(); return; }
    if ($('chat-media')?.classList.contains('active')) { closeMediaGallery(); keepState(); return; }
    if ($('chat-search')?.classList.contains('active')) { closeSearch(); keepState(); return; }
    if ($('msg-menu')?.classList.contains('active')) { closeMenu(); keepState(); return; }
    if ($('emoji-panel')?.classList.contains('active')) { $('emoji-panel').classList.remove('active'); keepState(); return; }
    if ($('act-sheet')?.classList.contains('active')) { closeActs(); keepState(); return; }
    if ($('form-sheet')?.classList.contains('active')) { if ($('form-sheet').dataset.locked === '1') { navRevertPopWithoutTruncating(e, keepState); return; } closeForm(); keepState(); return; }
    if ($('vis-sheet')?.classList.contains('active')) { closeVis(); keepState(); return; }
    if ($('moment-sheet')?.classList.contains('active')) { closeMomentCompose(); keepState(); return; }
    if ($('profile-card')?.classList.contains('active')) { closeProfile(); keepState(); return; }
    if ($('gi-sheet')?.classList.contains('active')) { closeGrpInfo(); keepState(); return; }
    if ($('bub-sheet')?.classList.contains('active')) { $('bub-sheet').classList.remove('active'); $('bub-backdrop').classList.remove('active'); keepState(); return; }
    if ($('pick-sheet')?.classList.contains('active')) { closePick(); keepState(); return; }
    if ($('imgedit-sheet')?.classList.contains('active')) { ieClose(); keepState(); return; }
    if ($('ipv-sheet')?.classList.contains('active')) { closeImgPreview(false); keepState(); return; }
    if ($('vpv-sheet')?.classList.contains('active')) { if (!VPV.busy) closeVideoPreview(null); keepState(); return; }
    if ($('listen-view')?.classList.contains('active')) { P3Listen.minimize(); keepState(); return; }
    if ($('space-view')?.classList.contains('active')) { closeSharedSpace(); keepState(); return; }
    if (S.conv) { S.hist = false; closeChat(); return; }
    if (lastChatClosedAt && (now() - lastChatClosedAt < 650)) { navRevertPopWithoutTruncating(e, keepGuard); return; }
    const st = (e && e.state) || history.state;
    if (st && st.chNavRoot === 1 && needGuard) {
      if (typeof history !== 'undefined' && typeof history.forward === 'function') {
        navRevertPending++;
        history.forward();
      } else {
        armGuard();
      }
      return;
    }
    if (st && st.chNav === 1) {
      if (st.gen !== navSessionGen || st.bootId !== navBootId) {
        // NAV-R9-01: Preserve the slot's TRUE physical history idx while assigning a strictly unique scrubbedId & zeroed scrollTop!
        const scrubbedId = ++navSeqId;
        const scrubbedIdx = (typeof st.idx === 'number' && Number.isFinite(st.idx)) ? st.idx : navCurrentIdx;
        navWriteAuth();
        activateTab('convs', { fromPopstate: true, skipSaveLeaving: true, navId: scrubbedId, navIdx: scrubbedIdx, restoreScroll: 0 });
        try {
          if (typeof history !== 'undefined' && history.replaceState) {
            history.replaceState(navMakeState('convs', scrubbedId, scrubbedIdx, 0, false), '');
          }
        } catch (err) {}
        return;
      }
      activateTab(st.tab || 'convs', { fromPopstate: true, navId: st.id, navIdx: st.idx || 0, restoreScroll: typeof st.scrollTop === 'number' ? st.scrollTop : 0 });
      return;
    }
    // 关掉聊天后浏览器会留一条“前进”记录：从右边缘往左滑（前进）时，真的把刚才那个聊天打开，
    // 不再显示一张点不动的截图、过一秒多又弹回来
    if (st && st.chat && lastChat && lastChat.key) { S.hist = true; openConv(lastChat.key, lastChat.peer).catch(function (x) { logErr('fwd', x); }); return; }
    if (needGuard && !(st && (st.chNav === 1 || st.chNavGuard || st.app))) armGuard();   // 仅根页面守卫被吃掉时补一条，绝不截断正常前进历史
  });
  const box = $('chat-messages');
  box.addEventListener('click', function (e) {
    const nav = e.target.closest('[data-nav-invite]');
    if (nav && S.peer && !isGroupKey(S.conv)) { openNavigation(S.peer,nav.dataset.navInvite); return; }
    const rt = e.target.closest('.gl-retry');
    if (rt) {   // 点“重试”：只把这个群的卡片改回加载中再取一次，不整页重绘（以前会把翻历史的人拽回底部）
      const gid = rt.dataset.gid; delete GL.fail[gid]; delete GL.busy[gid];
      box.querySelectorAll('.gl-card[data-gid="' + gid + '"]').forEach(function (c) { c.dataset.done = ''; c.innerHTML = glCardInner(gid); });
      fillGlCards(box); return;
    }
    const b = e.target.closest('.gl-go'); if (!b) return;
    const gid = b.dataset.gid; if (!gid) return;
    const info = GL.info[gid];
    const bub = b.closest('[data-links]'), km = bub ? /&k=([0-9a-f]{18})/i.exec(bub.getAttribute('data-links') || '') : null;
    const tok = km ? km[1] : null;
    if (info && info.member) { openConv('g:' + gid, 'g:' + gid); return; }
    sb.rpc('join_group_by_link', { p_gid: gid, p_token: tok }).then(function (r) {
      const d = r && r.data;
      if (d === 'ok' || d === 'member') { GL.info[gid] = Object.assign({}, info || {}, { member: true }); grpLoad(true).then(function () { openConv('g:' + gid, 'g:' + gid); }); toast(d === 'member' ? '已经在群里了' : '已加入群聊'); }
      else toast(d === 'full' ? '群人数已满' : d === 'nogroup' ? '群不存在或已解散' : d === 'approval' ? '这个群开启了入群审批，请让群成员邀请你' : d === 'badlink' ? '链接已失效，请让群成员重新发' : d === 'kicked' ? '你已被移出这个群，不能再加入' : '无法加入');
    }, function () { toast('加入失败，检查网络'); });
  });
  let _chatScrollRaf = 0;
  box.addEventListener('scroll', () => {
    if (_chatScrollRaf) return;
    _chatScrollRaf = (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16))(() => {
      _chatScrollRaf = 0;
      S.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      if (S.stick && S.conv && readingChat(S.conv)) {
        const _c = convOf(S.conv);
        if ((S._newBelow || 0) > 0 || (_c && _c.unread > 0)) { setAtMe(S.conv, false); markReadSoon(S.conv); }
      }
      updateJumpBottomUI();
    });
    if (box.scrollTop < 60) {
      const total = S.msgs.filter(m => !isHidden(m) && !isCtrlMsg(m)).length;
      if (total > (S.rendered || 0)) {   // 本地还有更早的，先扩渲染窗口，不请求
        const h = box.scrollHeight, t = box.scrollTop;
        S.renderLimit = (S.renderLimit || 200) + 80;
        chatRender(false);
        box.scrollTop = box.scrollHeight - h + t;
      } else loadOlder();
    }
  }, { passive: true });
  box.addEventListener('error', e => {
    const el = e.target; if (!el || !el.closest) return;
    if (el.tagName === 'VIDEO' && el.closest('.bubble.video')) { const u = el.getAttribute('src') || ''; if (/^blob:/.test(u)) return; el.closest('.bubble.video').innerHTML = '<div class="vfail">视频无法在这里播放<small>可能已被清理，或这个浏览器不支持这种格式；可以长按“保存到手机”再看</small></div>'; return; }
    if (el.tagName === 'IMG' && el.closest('.bubble.sticker')) { el.outerHTML = '<span class="stk-bad">表情已失效</span>'; return; }
    if (el.tagName === 'IMG' && el.classList.contains('vposter')) { const vb = el.closest('.bubble.video'), u = vb && vb.dataset.v; if (u) el.outerHTML = '<video src="' + esc(u) + '#t=0.1" preload="metadata" playsinline webkit-playsinline muted></video>'; return; }
    const im = el; if (im.tagName !== 'IMG' || !im.closest('.bubble.img')) return;
    const u = im.getAttribute('src') || ''; if (/^blob:/.test(u)) return;
    const full = im.dataset.full || '';
    const preview = full && /\.t(\?|$)/.test(u);
    const n = +(im.dataset.rty || 0);
    if (n < 3) {   // 国内网络时好时坏：隔 1.2 秒、3.5 秒、8 秒各再试一次，别一次失败就说“已被清理”
      im.dataset.rty = String(n + 1);
      const b0 = u.replace(/[?&]r=\d+$/, '');
      setTimeout(function () { if (im.isConnected) im.src = b0 + (b0.indexOf('?') < 0 ? '?' : '&') + 'r=' + now(); }, [1200, 3500, 8000][n]);
      return;
    }
    if (preview) {
      if (im.dataset.checking) return;
      im.dataset.checking = '1';
      const previewUrl = u.replace(/[?&]r=\d+$/, '');
      fetch(previewUrl, { method: 'HEAD', cache: 'no-store' }).then(function (r) {
        if (!im.isConnected) return;
        if (r.status === 400 || r.status === 404 || r.status === 410) { im.dataset.rty = '0'; im.src = full; }
        else imgFailed(im, full);
      }, function () { if (im.isConnected) imgFailed(im, full); });
      return;
    }
    imgFailed(im, full || u.replace(/[?&]r=\d+$/, ''));
  }, true);
  box.addEventListener('load', e => { if (e.target && e.target.tagName === 'IMG' && S.stick) box.scrollTop = box.scrollHeight; }, true);
  box.addEventListener('loadedmetadata', e => { if (e.target && e.target.tagName === 'VIDEO' && S.stick) box.scrollTop = box.scrollHeight; }, true);
  box.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.isPrimary === false) return;
    suppressVoiceClick = null;
    const bubble = e.target.closest('.bubble.voice');
    voicePointer = bubble && audioEl && bubble.closest('.msg').dataset.id === playingId
      ? { id: e.pointerId, bubble, x: e.clientX, y: e.clientY, dragging: false } : null;
  });
  box.addEventListener('pointermove', e => {
    const p = voicePointer;
    if (!p || p.id !== e.pointerId) return;
    const dx = Math.abs(e.clientX - p.x), dy = Math.abs(e.clientY - p.y);
    if (!p.dragging) {
      if (dy >= 8 && dy >= dx) { voicePointer = null; suppressVoiceClick = p.bubble; return; }
      if (dx < 8) return;
      p.dragging = true;
      clearTimeout(pressT);
      try { p.bubble.setPointerCapture(e.pointerId); } catch (err) {}
    }
    voiceSeek(e, p.bubble);
  });
  window.addEventListener('pointerup', e => {
    const p = voicePointer;
    if (!p || p.id !== e.pointerId) return;
    if (p.dragging) { voiceSeek(e, p.bubble); suppressVoiceClick = p.bubble; }
    voicePointer = null;
  });
  window.addEventListener('pointercancel', e => {
    if (voicePointer && voicePointer.id === e.pointerId) { voicePointer = null; suppressVoiceClick = null; }
  });
  box.addEventListener('click', e => {
    const rw = e.target.closest('.react-who-btn'); if (rw && rw.dataset.rwho) { showReactWho(rw.dataset.rwho); return; }
    const rp = e.target.closest('.react-pill'); if (rp && rp.dataset.rmid && rp.dataset.rem) { sendReaction(rp.dataset.rmid, rp.dataset.rem); return; }
    const po = e.target.closest('.poll-opt'); if (po && po.dataset.pid) { castVote(po.dataset.pid, +po.dataset.idx); return; }
    const pp = e.target.closest('[data-poll-plan-p]'); if (pp) { openPlanComposerFromMsg({ id: pp.dataset.pollPlanMid || null, body: '' }, pp.dataset.pollPlanQ || '共同出行', pp.dataset.pollPlanP || ''); return; }
    const txc = e.target.closest('.msg-trans-x'); if (txc) { const tb = txc.closest('.msg-trans'); if (tb) tb.remove(); return; }
    const pcb = e.target.closest('.plan-c-btn'); if (pcb) {
      const card = pcb.closest('.bubble.plan-card');
      try {
        const d = JSON.parse(card.dataset.plan || '{}');
        if (!p2PlansOn()) { toast('请先在「我 -> 隐私与安全」开启体验共同空间，或等待管理员开启此功能'); return; }
        if (pcb.dataset.planAct === 'rsvp' && d.id) openPlanRsvpSheet(d.id);
        else openSharedSpace('plans', d.id || '');
      } catch (err) {}
      return;
    }
    const wcb = e.target.closest('.web-c-btn'); if (wcb) {
      const card = wcb.closest('.bubble.web-card');
      try {
        const d = JSON.parse(card.dataset.web || '{}');
        if (d.u && /^https?:\/\//i.test(d.u)) {
          if (wcb.dataset.webAct === 'read') openWS(() => { if (window.ChatterSearch && window.ChatterSearch._read) window.ChatterSearch._read(d.u, d.t || ''); });
          else openLink(d.u, d.t || '');
        }
      } catch (err) {}
      return;
    }
    const lcb = e.target.closest('.loc-c-btn'); if (lcb) {
      const card = lcb.closest('.bubble.loc-card');
      try {
        const d = JSON.parse(card.dataset.loc || '{}');
        const act = lcb.dataset.locAct;
        const urls = nativeMapUrls(d);
        if (act === 'inapp' && d.hash && urls) openNavigation(null, null, false, d.hash);
        else if ((act === 'amap' || act === 'apple') && urls) {
          const targetUrl = act === 'amap' ? urls.amap : urls.apple;
          if (navigator.standalone) { const a = document.createElement('a'); a.href = targetUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; document.body.appendChild(a); a.click(); a.remove(); }
          else window.open(targetUrl, '_blank', 'noopener');
        }
      } catch (err) {}
      return;
    }
    const mub = e.target.closest('.mu-c-btn'); if (mub) {
      const card = mub.closest('.bubble.mu-card');
      try {
        const d = JSON.parse(card.dataset.mu || '{}');
        if (mub.dataset.muAct === 'listen' && window.ChatterListen) { window.ChatterListen.startFromSong(S.conv, d); return; }
        if (d.src === 'bili' && d.bv) openMusic(() => {
          if (!window.ChatterMusic) return;
          const item = Object.assign({ pic: d.art || '' }, d);
          if (window.ChatterMusic._bili) window.ChatterMusic._bili([item], 0);
          if (window.ChatterMusic.open) window.ChatterMusic.open('bili');
        });
        else if (d.id) openMusic(() => {
          if (!window.ChatterMusic) return;
          const track = Object.assign({ s: d.art || '', m: d.art || '', l: d.art || '' }, d);
          if (mub.dataset.muAct === 'next' && window.ChatterMusic._next) window.ChatterMusic._next(track);
          else if (window.ChatterMusic._play) { window.ChatterMusic._play([track], 0); if (window.ChatterMusic.open) window.ChatterMusic.open('now'); }
        });
      } catch (err) {}
      return;
    }
    const av = e.target.closest('.msg .avatar-wrapper'); if (av && av.dataset.acc) { if (av.dataset.acc === ME()) showSelfCard(isGroupKey(S.conv) ? gidOf(S.conv) : ''); else openProfile(av.dataset.acc); return; }
    const retry = e.target.closest('.st.failed'); if (retry) { retryMsg(retry.closest('.msg').dataset.id); return; }
    const v = e.target.closest('.bubble.voice'); if (v) { if (suppressVoiceClick === v && e.detail !== 0) { suppressVoiceClick = null; return; } togglePlay(v.closest('.msg').dataset.id, v.dataset.url); return; }
    const q = e.target.closest('.quote'); if (q) { jumpTo(q.dataset.qid); return; }
    const bad = e.target.closest('.imgfail'); if (bad) { const u = bad.dataset.src || ''; delete IMGBAD[u]; const bm = bad.closest('.msg'), m = bm && S.msgs.find(x => x.id === bm.dataset.id);
      if (m) { bm._h = ''; chatReplace(m); } return; }
    const im = e.target.closest('.bubble.img img'); if (im) { openLightbox(im.closest('.msg').dataset.id); return; }
    const vb = e.target.closest('.bubble.video'); if (vb && !vb.classList.contains('playing')) { const u = vb.dataset.v || ''; if (!u || /^blob:/.test(u) || vb.querySelector('.vup') || vb.querySelector('.vfail')) return; vb.classList.add('playing'); vb.innerHTML = '<video src="' + esc(u) + '" controls autoplay playsinline webkit-playsinline></video>'; const pv = vb.querySelector('video'); try { const pp = pv.play(); if (pp && pp.catch) pp.catch(() => {}); } catch (x) {} return; }
    const fb = e.target.closest('.bubble.file'); if (fb) { const u = fb.dataset.u || ''; if (u && !/^blob:/.test(u)) { try { window.open(disp(u), '_blank', 'noopener'); } catch (x) {} } return; }
    const sk = e.target.closest('.bubble.sticker img'); if (sk) {
      const m = S.msgs.find(x => x.id === sk.closest('.msg').dataset.id); if (!m || m._st || !isStoreUrl(m.body)) return;
      const have = (S.stk || []).some(x => x.url === m.body);
      openActs('表情', [{ label: have ? '已在“我的表情”里' : '添加到我的表情', fn: have ? null : () => addToStickers(m) }, { label: '保存到手机', fn: () => saveMsg(m) }, { label: '取消', fn: null }]);
    }
  });
  let pressT = 0, pressX = 0, pressY = 0, kbSlideY = 0;
  const mineBubble = e => e.target.closest && e.target.closest('.msg .bubble');
  box.addEventListener('contextmenu', e => { const b = mineBubble(e); if (!b) return; e.preventDefault(); showMsgMenu(b.closest('.msg').dataset.id); });
  box.addEventListener('touchstart', e => {
    if (e.touches && e.touches.length === 1) kbSlideY = e.touches[0].clientY;
    const b = mineBubble(e); if (!b) return;
    pressX = e.touches && e.touches[0] ? e.touches[0].clientX : 0;
    pressY = e.touches && e.touches[0] ? e.touches[0].clientY : 0;
    clearTimeout(pressT);
    pressT = setTimeout(() => { showMsgMenu(b.closest('.msg').dataset.id); try { if (navigator.vibrate) navigator.vibrate(40); } catch (x) {} }, 550);
  }, { passive: true });
  box.addEventListener('touchmove', e => {
    if (e.touches && e.touches.length === 1) {
      const cy = e.touches[0].clientY, cx = e.touches[0].clientX;
      if (Math.abs(cy - kbSlideY) > 24 && document.activeElement === $('chat-input')) $('chat-input').blur();
      if (Math.hypot(cx - pressX, cy - pressY) > 10) clearTimeout(pressT);
    } else clearTimeout(pressT);
  }, { passive: true });
  ['touchend', 'touchcancel'].forEach(ev => box.addEventListener(ev, () => clearTimeout(pressT), { passive: true }));
  bindLightbox();
  const rsBtn = $('btn-relaysave');
  const paintRS = () => { setBtnVal('btn-relaysave', '中转省流量', relaySave() ? '开' : '关'); };
  paintRS();
  if (rsBtn) rsBtn.onclick = () => {
    LS.set('ch2relaysave2', !relaySave()); paintRS();
    toast(relaySave() ? '已开启：通话走中转时降低码率省流量（直连时不受影响）' : '已关闭：走中转时保持你选的画质');
    if (S.call && S.call.connected) applyCallParams(S.call);
  };
  $('btn-nick').onclick = editNick; $('btn-pass').onclick = editPass;
  $('btn-avatar').onclick = () => $('avatar-input').click();
  $('avatar-input').onchange = e => { const f = e.target.files && e.target.files[0]; e.target.value = ''; setAvatar(f).catch(x => { logErr('avatar', x); toast('头像上传失败：' + ((x && x.message) || '请重试')); }); };
  $('friend-bg-input').onchange = e => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) setFriendBg(f).catch(x => { logErr('fbg', x); toast('专属背景上传失败：' + ((x && x.message) || '请重试')); }); };
  $('cover-input').onchange = e => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) setPersonalCover(f).catch(x => { logErr('cover', x); toast('封面上传失败：' + ((x && x.message) || '请重试')); }); };
  $('fs-ok').onclick = () => { if (fsOk) fsOk(); }; $('fs-cancel').onclick = closeForm; $('form-backdrop').onclick = () => { if ($('form-sheet').dataset.locked !== '1') closeForm(); };
  $('form-sheet').addEventListener('keydown', e => { if (e.target && e.target.tagName === 'TEXTAREA' && !(e.ctrlKey || e.metaKey)) return; if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && fsOk && !$('fs-ok').disabled) { e.preventDefault(); fsOk(); } });
  $('as-items').onclick = e => { const b = e.target.closest('button[data-i]'); if (!b) return; const it = actItems[+b.dataset.i]; closeActs(); if (it && it.fn) it.fn(); };
  $('act-backdrop').onclick = () => { if (now() - actOpenAt > 350) closeActs(); };
  $('btn-more').onclick = () => {
    if (!S.conv) return; const key = S.conv;
    if (isGroupKey(key)) {
      const grpActs = [
        { label: '群信息与群设置', fn: () => setTimeout(() => grpInfo(key), 50) }
      ];
      grpActs.push(
        { label: '图片、视频与文件', fn: () => openMediaGallery(key) },
        { label: '导出聊天记录', fn: () => exportChat(key) },
        { label: isPinned(key) ? '取消置顶' : '置顶聊天', fn: () => togglePin(key) },
        { label: isMuted(key) ? '关闭消息免打扰' : '消息免打扰', fn: () => toggleMute(key) },
        { label: '取消', fn: null }
      );
      openActs('群聊管理', grpActs);
      return;
    }
    const selfChat = key === SELF_KEY();
    const dmActs = [];
    dmActs.push(
      { label: '图片、视频与文件', fn: () => openMediaGallery(key) },
      { label: '导出聊天记录', fn: () => exportChat(key) }
    );
    if (!selfChat) dmActs.push({ label: '查看资料 / 设置备注', fn: () => setTimeout(() => openProfile(S.peer), 50) });
    dmActs.push(
      { label: '专属聊天背景', fn: openFriendBgMenu },
      { label: isPinned(key) ? '取消置顶' : '置顶聊天', fn: () => togglePin(key) },
      { label: isMuted(key) ? '关闭消息免打扰' : '消息免打扰', fn: () => toggleMute(key) },
      { label: '清空聊天记录', danger: true, fn: () => setTimeout(() => confirmClear(key, false), 50) },
      { label: '取消', fn: null }
    );
    openActs('聊天管理', dmActs);
  };
  $('cs-close').onclick = closeSearch;
  if ($('cm-close')) $('cm-close').onclick = closeMediaGallery;
  if ($('cm-v-close')) $('cm-v-close').onclick = closeCmVideo;
  if ($('cm-v-save')) $('cm-v-save').onclick = () => { if (cmVideoMsg) saveMsg(cmVideoMsg); };
  if ($('cm-tabs')) $('cm-tabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-tab]'); if (!b) return;
    cmState.tab = b.dataset.tab; renderMediaGallery();
  });
  if ($('cm-body')) $('cm-body').addEventListener('click', e => {
    const goBtn = e.target.closest('[data-cm-go]');
    if (goBtn) { e.stopPropagation(); closeMediaGallery(); gotoMsg(goBtn.dataset.cmGo); return; }
    if (e.target.closest('[data-cm-more]')) { loadMediaGalleryMore(); return; }
    const im = e.target.closest('[data-cm-img]');
    if (im) {
      const imgs = cmState.items.filter(x => x.type === 'image').map(m => {
        const url = disp(m.body);
        return { id: m.id, url, thumb: /[#&]t=1(?:&|$)/.test(url) ? url.split('#')[0] + '.t' : '', msg: m };
      });
      openLightbox(im.dataset.cmImg, imgs); return;
    }
    const vd = e.target.closest('[data-cm-vid]');
    if (vd) { const m = cmState.items.find(x => x.id === vd.dataset.cmVid); if (m) openCmVideo(m); return; }
    const fl = e.target.closest('[data-cm-file]');
    if (fl) { const m = cmState.items.find(x => x.id === fl.dataset.cmFile); if (m) { const f = parseFile(m.body); if (f && f.u && isStoreUrl(f.u)) window.open(disp(f.u), '_blank', 'noopener'); } }
  });
  $('cs-input').addEventListener('input', () => { clearTimeout(csT); csT = setTimeout(() => runChatSearch($('cs-input').value), 300); });
  $('cs-input').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); clearTimeout(csT); runChatSearch($('cs-input').value); } });
  $('cs-list').addEventListener('click', e => { const it = e.target.closest('.cs-item'); if (it) gotoMsg(it.dataset.id); });
  $('btn-store').onclick = () => {
    const sbEl = $('store-box'), trigger = $('btn-store');
    if (sbEl.style.display !== 'block') {
      trigger.setAttribute('aria-expanded', 'true');
      loadStore();
      requestAnimationFrame(() => { if (sbEl.style.display === 'block') trigger.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' }); });
      return;
    }
    trigger.setAttribute('aria-expanded', 'false');
    if (storeView?.deleting) sbEl.style.display = 'none';
    else resetStore();
  };
  ST_RANGES.forEach(([id, days]) => { $(id).onclick = () => stClean(days); });
  $('msg-menu-backdrop').onclick = () => { if (now() - menuOpenAt > 350) closeMenu(); };
  $('msg-menu-recall').onclick = doRecall;
  $('msg-menu-reply').onclick = () => menuAction('reply'); $('msg-menu-copy').onclick = () => menuAction('copy'); $('msg-menu-del').onclick = () => menuAction('del');
  $('msg-menu-cancel').onclick = closeMenu;
  $('msg-menu-fwd').onclick = () => menuAction('fwd'); $('msg-menu-stk').onclick = () => menuAction('stk'); $('msg-menu-save').onclick = () => menuAction('save');
  $('msg-menu-edit').onclick = () => menuAction('edit');
  if ($('msg-menu-zoom')) $('msg-menu-zoom').onclick = () => menuAction('zoom');
  if ($('msg-menu-search')) if ($('msg-menu-search')) $('msg-menu-search').onclick = () => {};
  if ($('msg-menu-trans')) $('msg-menu-trans').onclick = () => menuAction('trans');
  if ($('msg-menu-space')) $('msg-menu-space').onclick = () => menuAction('space');
  if ($('msg-menu-plan')) $('msg-menu-plan').onclick = () => menuAction('plan');
  if ($('msg-menu-pin')) $('msg-menu-pin').onclick = () => menuAction('pin');
  if ($('msg-menu-reacts')) $('msg-menu-reacts').onclick = e => {
    const b = e.target.closest('.mm-rbtn'); if (!b || !menuId) return;
    const id = menuId; closeMenu(); sendReaction(id, b.dataset.em);
  };
  if ($('chat-pin-bar')) $('chat-pin-bar').onclick = e => {
    if (e.target.closest('#chat-pin-x')) {
      const m = S.msgs.find(x => x.id === S._pinId); if (m) togglePinMsg(m);
      return;
    }
    if (S._pinId) jumpTo(S._pinId);
  };
  if ($('chat-fail-retry')) $('chat-fail-retry').onclick = () => { if (navigator.onLine === false) { toast('当前离线，恢复网络后再试'); return; } let retryable = 0; S.out.forEach(m => { if (m && m.conv === S.conv && m._st === 'failed' && !m._fatal && !isCtrlMsg(m)) retryable++; }); if (!retryable) { toast('这些消息无法自动重发，请点气泡旁的感叹号查看或删除重发'); return; } retryFailed(true); updateChatFailBar(); toast('正在重发失败消息…'); };
  if ($('chat-jump-bottom')) $('chat-jump-bottom').onclick = () => {
    const b = $('chat-messages'); if (b) b.scrollTo({ top: b.scrollHeight, behavior: 'smooth' });
    S.stick = true; S._newBelow = 0; $('chat-jump-bottom').classList.remove('show');
    if (S.conv && readingChat(S.conv)) { setAtMe(S.conv, false); markReadSoon(S.conv); }
    if (!S._unreadSnap && (S.renderLimit || 200) > 320) {
      setTimeout(() => { if (S.conv && S.stick && !S._unreadSnap && (S.renderLimit || 200) > 320) { S.renderLimit = 200; chatRender(true); } }, 380);
    }
  };
  if ($('chat-jump-unread')) $('chat-jump-unread').onclick = () => {
    const sep = $('unread-sep'); if (sep) sep.scrollIntoView({ block: 'center', behavior: 'smooth' });
    $('chat-jump-unread').classList.remove('show');
  };
  if ($('tz-close')) $('tz-close').onclick = closeTextZoom;
  if ($('tz-copy')) $('tz-copy').onclick = () => copyText(($('tz-text') && $('tz-text').textContent) || '');
  if ($('tz-body')) $('tz-body').onclick = e => { if (e.target === $('tz-body')) closeTextZoom(); };
  if ($('chat-foot') && $('chat-view')) {
    const syncFootH = () => { const h = $('chat-foot').offsetHeight; if (h > 0) $('chat-view').style.setProperty('--chat-foot-h', h + 'px'); };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(syncFootH).observe($('chat-foot'));
    syncFootH();
  }
  $('reply-x').onclick = clearReply;

  /* 输入栏 */
  const input = $('chat-input'), sendBtn = $('btn-send');
  sendBtn.addEventListener('mousedown', e => e.preventDefault());                   // 点发送不收起键盘
  sendBtn.addEventListener('touchstart', e => { e.preventDefault(); }, { passive: false });
  sendBtn.addEventListener('touchend', e => { e.preventDefault(); const t = e.changedTouches && e.changedTouches[0]; const hit = t ? document.elementFromPoint(t.clientX, t.clientY) : sendBtn; if (hit && hit.closest && hit.closest('#btn-send')) sendText(); }, { passive: false });
  sendBtn.addEventListener('click', e => { e.preventDefault(); sendText(); });
  input.addEventListener('input', chatGrow);
  // 输入法收起/弹出后重新贴合可视区，避免聊天页停在半屏、下面留白
  input.addEventListener('focus', function () { [0, 150, 400, 800].forEach(function (ms) { setTimeout(function () { try { if (window.__vvApply) window.__vvApply(); } catch (e) {} }, ms); }); });
  input.addEventListener('blur', function () { [0, 150, 400, 800].forEach(function (ms) { setTimeout(function () { try { if (window.__vvApply) window.__vvApply(); } catch (e) {} }, ms); }); });
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendText(); } });
  input.addEventListener('focus', () => $('emoji-panel').classList.remove('active'));
  input.addEventListener('input', () => { syncSendReady(); if (input.value) sendTyping(); draftSave(S.conv, input.value, true); stkSuggest(input.value); mentionInput(); });
  $('mention-pop').onclick = function (e) { const b = e.target.closest('.mp-item'); if (!b) return; pickMention(b.dataset.acc, b.dataset.name); };
  input.addEventListener('blur', function () { setTimeout(closeMention, 150); });
  let audioMode = false;
  $('btn-audio-toggle').onclick = () => {
    audioMode = !audioMode; input.style.display = audioMode ? 'none' : 'block'; $('btn-audio').style.display = audioMode ? 'block' : 'none';
    $('btn-audio-toggle').classList.toggle('audio-mode', audioMode);
  };
  $('btn-emoji').onclick = openEp;
  epTabNow = ['emoji', 'lib', 'mine'].indexOf(LS.get('ch2eptab', 'emoji')) >= 0 ? LS.get('ch2eptab', 'emoji') : 'emoji';
  const ep = $('emoji-panel'); let stkLpT = 0, stkLpAt = 0;
  ep.addEventListener('click', e => {
    if (now() - stkLpAt < 700) return;
    const tab = e.target.closest('.ep-tabs button'); if (tab) { epTab(tab.dataset.ep); return; }
    const em = e.target.closest('#ep-emoji span[data-e]'); if (em) { input.value += em.dataset.e; syncSendReady(); chatGrow(); draftSave(S.conv, input.value, true); return; }
    if (e.target.closest('#stk-mg')) { stkManage = true; stkSel.clear(); renderEp(); return; }
    if (e.target.closest('#stk-done')) { stkManage = false; stkSel.clear(); renderEp(); return; }
    if (e.target.closest('#stk-all')) { if (stkSel.size >= (S.stk || []).length) stkSel.clear(); else (S.stk || []).forEach(s => stkSel.add(s.id)); renderEp(); return; }
    if (e.target.closest('#stk-del-sel')) { stkDelSel(); return; }
    const mgIt = e.target.closest('#ep-mine .stk-m');
    if (stkManage && mgIt) { const id = mgIt.dataset.sid; if (stkSel.has(id)) stkSel.delete(id); else stkSel.add(id); renderEp(); return; }
    if (e.target.closest('.stk-add')) { if (S.v6 === false) { toast(NEED_V6); return; } if ((S.stk || []).length >= STK_LIMIT) { toast('“我的表情”最多 ' + STK_LIMIT + ' 个，先删掉一些再加'); return; } $('stk-input').click(); return; }
    const it = e.target.closest('[data-b]'); if (it) sendSticker(it.dataset.b);
  });
  const stkLp = it => { if (stkManage) return; stkLpAt = now(); try { if (navigator.vibrate) navigator.vibrate(30); } catch (x) {} stkActs(it.dataset.sid); };
  ep.addEventListener('contextmenu', e => { const it = e.target.closest('.stk-m'); if (!it) return; e.preventDefault(); stkLp(it); });
  ep.addEventListener('touchstart', e => { const it = e.target.closest('.stk-m'); if (!it) return; clearTimeout(stkLpT); stkLpT = setTimeout(() => stkLp(it), 550); }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach(ev => ep.addEventListener(ev, () => clearTimeout(stkLpT), { passive: true }));
  let epT = 0; const es = $('ep-search');
  es.addEventListener('input', () => { clearTimeout(epT); epT = setTimeout(renderEp, 150); });
  es.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); clearTimeout(epT); renderEp(); es.blur(); } });
  $('stk-input').onchange = e => { const fs = Array.from(e.target.files || []); e.target.value = ''; addStickerFiles(fs).catch(x => { logErr('stk-add', x); toast('添加失败'); }); };
  /* 联想表情：点一下发送；按下时不让输入框失去焦点（键盘不收起） */
  const sg = $('stk-suggest'); let sgEl = null;
  sg.addEventListener('touchstart', e => { sgEl = e.target.closest('[data-b]'); e.preventDefault(); }, { passive: false });
  sg.addEventListener('touchend', e => { e.preventDefault(); const t = e.changedTouches[0], el = t && document.elementFromPoint(t.clientX, t.clientY); const it = el && el.closest && el.closest('#stk-suggest [data-b]'); if (it && it === sgEl) sendSuggest(it.dataset.b); sgEl = null; }, { passive: false });
  sg.addEventListener('mousedown', e => e.preventDefault());
  sg.addEventListener('click', e => { const it = e.target.closest('[data-b]'); if (it) sendSuggest(it.dataset.b); });
  $('chat-title').addEventListener('click', () => { if (!S.peer) return; if (isGroupKey(S.peer)) grpInfo(S.peer); else openProfile(S.peer); });
  $('pf-backdrop').onclick = () => { if (now() - pfOpenAt > 350) closeProfile(); };
  $('pf-close').onclick = closeProfile;
  $('pf-chat').onclick = () => { const a = pfAcc; closeProfile(); if (a && S.peer !== a) openConv(convKeyOf(ME(), a), a); };
  if ($('pf-add')) $('pf-add').onclick = function () { if (this.dataset.acc) addFriend(this); };
  $('pf-voice').onclick = () => pfCall(false); $('pf-video').onclick = () => pfCall(true);
  $('pf-remark').onclick = () => { const a = pfAcc; if (a) editRemark(a); };
  if ($('pf-mperm')) $('pf-mperm').onclick = () => { const a = pfAcc; if (a) openMomentPerm(a); };
  if ($('pf-block')) $('pf-block').onclick = () => { const a = pfAcc; closeProfile(); if (a) setTimeout(() => confirmBlockToggle(a), 50); };
  $('pf-del').onclick = () => { const a = pfAcc; closeProfile(); if (a) setTimeout(() => confirmRemoveFriend(a), 50); };
  $('btn-img').onclick = () => { if (!canSendHere()) return; const fi = $('file-input'); if (fi) { fi.value = ''; fi.click(); } };
  $('voice-speed').onclick = cycleSpeed; paintSpeed();
  $('file-input').onchange = e => { const fs = Array.from(e.target.files || []); e.target.value = ''; sendFiles(fs).catch(x => { logErr('img', x); toast('发送失败'); }); };
  $('doc-input').onchange = e => { const fs = Array.from(e.target.files || []); e.target.value = ''; sendFiles(fs).catch(x => { logErr('doc', x); toast('发送失败'); }); };

  /* 按住说话 */
  const ab = $('btn-audio'); let down = false;
  const gy = e => (e.touches && e.touches[0]) ? e.touches[0].clientY : (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : e.clientY;
  const onMove = e => { if (!down) return; if (e.cancelable) e.preventDefault(); recMove(gy(e)); };
  const onUp = e => { if (!down) return; down = false; window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); if (e.cancelable) e.preventDefault(); recEnd(e.type === 'touchcancel'); };
  const onDown = e => { e.preventDefault(); if (down) return; down = true; if (!e.touches) { window.addEventListener('mousemove', onMove); window.addEventListener('mouseup', onUp); } recStart(gy(e)); };
  ab.addEventListener('touchstart', onDown, { passive: false }); ab.addEventListener('touchmove', onMove, { passive: false });
  ab.addEventListener('touchend', onUp, { passive: false }); ab.addEventListener('touchcancel', onUp, { passive: false });
  ab.addEventListener('mousedown', onDown); ab.addEventListener('contextmenu', e => e.preventDefault());

  /* 通话 */
  $('btn-voice-call').onclick = () => (isGroupKey(S.conv) ? gcStart() : startCall(false));
  $('btn-video-call').onclick = () => startCall(true);
  $('gc-mute').onclick = gcToggleMute;
  $('gc-leave').onclick = () => gcEnd('已退出群语音');
  $('gc-tip').onclick = () => (GC.on ? gcShow() : gcStart());
  $('btn-hangup').onclick = e => { e.stopPropagation(); endCall('', true); };
  $('btn-answer').onclick = () => acceptCall();
  $('btn-decline').onclick = () => declineCall();
  $('btn-mute').onclick = e => { e.stopPropagation(); const c = S.call; if (!c || !c.local) return; c.muted = !c.muted; c.local.getAudioTracks().forEach(t => { t.enabled = !c.muted; }); $('btn-mute').classList.toggle('off', c.muted); };
  $('btn-flip').onclick = e => { e.stopPropagation(); flipCam(S.call); };
  $('btn-q').onclick = e => { e.stopPropagation(); const c = S.call; if (!c) return; if (saving(c)) { toast('现在走中转服务器，已限制为省流量画质；可在“我 → 中转省流量”关闭'); return; } const order = ['hd', 'hd1080', 'sd']; setQuality(c, order[(order.indexOf(c.q) + 1) % 3]); toast('画质：' + QUAL[c.q].name + '（对方看到的画面）'); };
  $('btn-info').onclick = e => { e.stopPropagation(); const el = $('call-stats'); el.classList.toggle('show'); if (el.classList.contains('show') && S.call) renderStats(S.call); };
  $('local-video').onclick = () => { const u = $('call-ui'); if (!u.classList.contains('swap')) u.classList.add('swap'); };
  $('remote-video').onclick = () => { const u = $('call-ui'); if (u.classList.contains('swap')) u.classList.remove('swap'); };
  $('btn-cam').onclick = e => { e.stopPropagation(); const c = S.call; if (!c || !c.local) return; c.camOff = !c.camOff; c.local.getVideoTracks().forEach(t => { t.enabled = !c.camOff; }); $('btn-cam').classList.toggle('off', c.camOff); };
  $('call-ui').onclick = () => { $('call-tip').style.display = 'none'; playEl($('remote-audio')); if (S.call && S.call.video) playEl($('remote-video')); };

  /* 我 */
  const sndBtn = $('btn-sound'), paintSnd = () => { setBtnVal('btn-sound', '消息音效', SFX.isOn() ? '开' : '关'); };
  paintSnd(); sndBtn.onclick = () => { SFX.setOn(!SFX.isOn()); paintSnd(); };
  const paintImgQ = () => { setBtnVal('btn-imgq', '图片画质', imgOrig() ? '原图' : '压缩'); };
  paintImgQ();
  const imgqBtn = $('btn-imgq');
  if (imgqBtn) imgqBtn.onclick = () => {
    LS.set('ch2imgq', imgOrig() ? 'auto' : 'orig'); paintImgQ();
    toast(imgOrig() ? '以后发图片用原图（聊天里先显示小图，点开看原图）' : '以后发图片压到长边 1600：省存储空间，画质会差一点');
  };
  const paintIe = () => { setBtnVal('btn-imgedit', '发送前编辑', imgEditOn() ? '开' : '关'); };
  paintIe();
  const ieBtn = $('btn-imgedit');
  if (ieBtn) ieBtn.onclick = () => {
    LS.set('ch2imgedit', !imgEditOn()); paintIe();
    toast(imgEditOn() ? '发图片前会先预览，你可以旋转、裁剪、画画或加字' : '发图片直接发送，不再弹出编辑');
  };
  const sfxDemo = $('btn-sfx-demo');
  if (sfxDemo) sfxDemo.onclick = function () {
    SFX.join(); setTimeout(function () { SFX.like(); }, 450);
    setTimeout(function () { SFX.approve(); }, 950); setTimeout(function () { SFX.hangup(); }, 1800);
    toast('这就是新加的进房 / 点赞 / 同意 / 结束音');
  };
  $('btn-theme').onclick = function () {
    const cur = LS.get('ch2theme', 'auto');
    const pick = (v) => () => { LS.set('ch2theme', v); applyTheme(); };
    openActs('选择外观主题', [
      { label: '跟随系统' + (cur === 'auto' ? '（当前）' : ''), fn: pick('auto') },
      { label: '浅色' + (cur === 'light' ? '（当前）' : ''), fn: pick('light') },
      { label: '深色' + (cur === 'dark' ? '（当前）' : ''), fn: pick('dark') }
    ]);
  };
(function () {
  const b = $('btn-bubble'); if (!b) return;
  const OPTS = [
    ['紫', 'violet', '#5248c2'],
    ['蓝', 'blue', 'linear-gradient(135deg,#2f6fed 0%,#4f8bff 60%,#38bdf8 100%)'],
    ['绿', 'green', 'linear-gradient(135deg,#12a150 0%,#2fbf71 60%,#84cc16 100%)'],
    ['橙', 'orange', 'linear-gradient(135deg,#f97316 0%,#fb923c 60%,#f43f5e 100%)'],
    ['粉', 'pink', 'linear-gradient(135deg,#ff9ecb 0%,#ff6fb5 55%,#ff4f9f 100%)'],
    ['黑', 'black', 'linear-gradient(135deg,#3a3a44 0%,#1c1c22 60%,#0a0a0d 100%)']
  ];
  let cur = LS.get('ch2bubble', 'violet') || 'violet';
  let lastSwatch = 0;   // 防止系统取色器延迟触发的 input 事件把刚选的颜色改回去
  const cssOf = function (v) {
    if (/^#[0-9a-f]{6}$/i.test(v)) return 'linear-gradient(135deg,' + v + ' 0%,' + v + ' 100%)';
    const o = OPTS.find(x => x[1] === v) || OPTS[0];
    return o[2];
  };
  const apply = function (v, remote) {
    cur = v;
    if (/^#[0-9a-f]{6}$/i.test(v)) { try { LS.set('ch2bubbleCustom', v); } catch (e) {} }
    try { if (v === 'violet') document.documentElement.style.removeProperty('--mine'); else document.documentElement.style.setProperty('--mine', cssOf(v)); } catch (e) {}
    try { const _im = bubInkMode(v); document.documentElement.toggleAttribute('data-bub-light', _im !== 'white'); document.documentElement.toggleAttribute('data-bub-black', _im === 'black'); } catch (e) {}
    if (remote !== 'reset') LS.set('ch2bubble', v);
    if (!remote) {
      try { LS.set('ch2bubbleAt', Date.now()); } catch (e) {}
      try { if (S.me) S.me.bubble_color = v; if (sb && S.uid) sb.from('profiles').update({ bubble_color: v }).eq('id', S.uid).select('id').then(function () {}, function () {}); } catch (e) {}
    }
    const o = OPTS.find(x => x[1] === v);
    setBtnVal('btn-bubble', '气泡颜色', o ? o[0] : '自定义');
    document.querySelectorAll('#bub-swatches .bub-sw').forEach(function (el) { el.classList.toggle('on', el.dataset.v === v); });
  };
  const box = $('bub-swatches');
  if (box) {
    OPTS.forEach(function (o) {
      const el = document.createElement('button');
      el.type = 'button'; el.className = 'bub-sw'; el.dataset.v = o[1]; el.title = o[0];
      el.style.background = o[2];
      el.onclick = function () { lastSwatch = Date.now(); apply(o[1]); };
      box.appendChild(el);
    });
  }
  const close = function () {
    try { $('bub-backdrop').classList.remove('active'); $('bub-sheet').classList.remove('active'); } catch (e) {}
  };
  b.onclick = function () {
    apply(cur, true);
    raiseSheet('bub-sheet', 'bub-backdrop');
    try { $('bub-backdrop').classList.add('active'); $('bub-sheet').classList.add('active'); } catch (e) {}
    const inp = $('bub-custom');
    if (inp) inp.value = /^#[0-9a-f]{6}$/i.test(cur) ? cur : (LS.get('ch2bubbleCustom', '#5248c2') || '#5248c2');
  };
  if ($('bub-backdrop')) $('bub-backdrop').onclick = close;
  if ($('bub-done')) $('bub-done').onclick = close;
  const onPick = function () { if (Date.now() - lastSwatch < 600) return; apply(this.value); };
  if ($('bub-custom')) {
    $('bub-custom').oninput = onPick;
    $('bub-custom').onchange = onPick;
    $('bub-custom').onclick = function () { if (Date.now() - lastSwatch < 600) return; apply(this.value); };   // 点开取色器就先应用当前自定义色，避免没改动时确定无效
  }
  apply(cur, true);
  window.__bubApply = apply;
})();
(function () {
  const b = document.getElementById('btn-font'); if (!b) return;
  const FONTS = {
    round: '"Yuanti SC","幼圆","YouYuan","PingFang SC","Microsoft YaHei",sans-serif',
    song: '"Songti SC","SimSun","STSong",serif',
    kai: '"Kaiti SC","KaiTi","STKaiti",serif',
    hei: '"Heiti SC","SimHei","Microsoft YaHei",sans-serif',
    serif: 'Georgia,"Times New Roman","Songti SC",serif',
    denxian: '"DengXian","等线","PingFang SC","Microsoft YaHei",sans-serif',
    lishu: '"LiSu","STLiti","Baoli SC",serif',
    xingkai: '"STXingkai","Xingkai SC","Kaiti SC",cursive',
    hand: '"Hannotate SC","HanziPen SC","STXingkai",cursive',
    weibei: '"Weibei SC","STKaiti",serif',
    wawa: '"Wawati SC","Yuanti SC",sans-serif',
    mono: '"SF Mono","Consolas","Menlo",monospace'
  };
  const LABEL = { system: '系统', round: '圆体', song: '宋体', kai: '楷体', hei: '黑体', serif: '衬线', denxian: '等线', lishu: '隶书', xingkai: '行楷', hand: '手写', weibei: '魏碑', wawa: '娃娃体', mono: '等宽' };
  let cur = LS.get('ch2font', 'system') || 'system';
  const apply = function (v) {
    cur = v; LS.set('ch2font', v);
    try {
      if (FONTS[v]) document.documentElement.style.setProperty('--font', FONTS[v]);
      else document.documentElement.style.removeProperty('--font');
    } catch (e) {}
    setBtnVal('btn-font', '字体', LABEL[v] || '系统');
  };
  apply(cur);
  b.onclick = function () {
    const items = Object.keys(LABEL).map(function (k) {
      return { label: LABEL[k] + (k === cur ? ' ✓' : ''), fn: function () { apply(k); } };
    });
    items.push({ label: '取消', fn: null });
    openActs('聊天字体', items);
  };
})();
(function () {
  const b = document.getElementById('btn-night'); if (!b) return;
  const paint = function () {
    const c = nightCfg();
    setBtnVal('btn-night', '夜间免打扰', c && c.on ? (c.from + '–' + c.to) : '关');
  };
  paint();
  window.__chatterPaintNight = paint;
  b.onclick = function () {
    const c = nightCfg();
    openActs('夜间免打扰（只静音提醒，消息照收）', [
      { label: (c && c.on ? '✓ 已开启（' + c.from + '–' + c.to + '）' : '开启（默认 23:00–07:00）'), fn: function () {
        openForm('夜间免打扰时段', [
          { ph: '开始，例如 23:00', val: (c && c.from) || '23:00', max: 5 },
          { ph: '结束，例如 07:00', val: (c && c.to) || '07:00', max: 5 }
        ], function (vals) {
          const from = String(vals[0] || '').trim(), to = String(vals[1] || '').trim();
          if (!/^\d{1,2}:\d{2}$/.test(from) || !/^\d{1,2}:\d{2}$/.test(to)) return '时间格式像 23:00';
          LS.set('ch2night', { on: true, from: from, to: to }); paint(); toast('夜间免打扰已开启');
          return '';
        }, '保存');
      } },
      { label: c && c.on ? '关闭' : '保持关闭', fn: function () { LS.set('ch2night', { on: false, from: (c && c.from) || '23:00', to: (c && c.to) || '07:00' }); paint(); toast('已关闭夜间免打扰'); } },
      { label: '取消', fn: null }
    ]);
  };
})();
  /* 朋友圈 */
  $('moment-new').onclick = openMomentCompose;
  $('mo-cover-btn').onclick = function () { const i = $('cover-input'); i.value = ''; i.click(); };
  $('moment-cancel').onclick = closeMomentCompose;
  $('moment-backdrop').onclick = closeMomentCompose;
  $('moment-post').onclick = postMoment;
  $('moment-more').onclick = function () { momentsLoad(false); };
  $('moment-add-img').onclick = function () { const i = $('moment-file'); i.value = ''; i.click(); };
  $('moment-add-video').onclick = function () { const i = $('moment-video-file'); i.value = ''; i.click(); };
  $('moment-video-file').onchange = function (e) { const f = (e.target.files || [])[0]; e.target.value = ''; addMomentVideo(f); };
  $('moment-cover-pick').onclick = function () { if (!MO.vid) { toast('先选一个视频'); return; } const i = $('moment-cover-file'); i.value = ''; i.click(); };
  $('moment-cover-file').onchange = async function (e) {
    const f = (e.target.files || [])[0]; e.target.value = '';
    if (!isImageFile(f) || !MO.vid) { if (f && !isImageFile(f)) toast('请选择图片作为封面'); return; }
    const gen = accountGeneration, comp = momentComposeGeneration, coverGen = ++momentCoverGeneration;
    const isCoverActive = () => gen === accountGeneration && comp === momentComposeGeneration && coverGen === momentCoverGeneration && !!MO.vid;
    const { contentType: mct, ext: mext } = prepareMediaUpload(f, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' });
    const path = ME() + '/mcover_' + now() + '_' + Math.random().toString(36).slice(2, 7) + '.' + mext;
    try {
      toast('正在上传封面…');
      const up = await storageUploadWithTimeout(path, f, { contentType: mct, cacheControl: '31536000' }, 45000, { isActive: isCoverActive });
      if (!isCoverActive()) { if (!up.error) removeStoragePathSilent(path); return; }
      if (up.error) throw up.error;
      const prevCover = MO.cover;
      MO.cover = canon(sb.storage.from('chat-media').getPublicUrl(path).data.publicUrl);
      paintMomentVideo();
      if (prevCover && prevCover !== MO.cover) {
        const pk = storageKeyFromUrl(prevCover);
        if (pk && pk.indexOf(ME() + '/mcover_') === 0) removeStoragePathSilent(pk);
      }
      toast('封面已设置');
    } catch (x) {
      if (!isCoverActive()) return;
      logErr('mcover', x); toast('封面上传失败');
    }
  };
  $('moment-vis').onclick = function () { openVisPicker(); };
  $('vis-backdrop').onclick = closeVis;
  $('vis-cancel').onclick = closeVis;
  $('vis-ok').onclick = applyVis;
  document.querySelectorAll('#imgedit-sheet .ie-tab').forEach(function (b) {
    b.onclick = function () { if (b.dataset.t === 'rot') { ieRotate(); return; } ieSetTool(b.dataset.t); };
  });
  document.querySelectorAll('#imgedit-sheet .ie-colors').forEach(function (box) {
    box.onclick = function (e) {
      const b = e.target.closest('.ie-sw'); if (!b) return;
      IE.color = b.dataset.c; paintIeColors();
    };
  });
  $('ie-sizes').onclick = function (e) {
    const b = e.target.closest('button[data-s]'); if (!b) return;
    IE.size = +b.dataset.s;
    document.querySelectorAll('#ie-sizes button').forEach(function (x) { x.classList.toggle('on', x === b); });
  };
  $('ie-wrap').addEventListener('pointerdown', ieDown);
  $('ie-wrap').addEventListener('pointermove', ieMove);
  window.addEventListener('pointerup', ieUp);
  window.addEventListener('resize', function () { if ($('imgedit-sheet').classList.contains('active')) ieLayout(); });
  $('ie-crop-apply').onclick = ieCropApply;
  $('ie-crop-reset').onclick = function () { IE.sel = null; ieDrawOverlay(); ieLayout(); };
  $('ie-undo').onclick = ieUndo;
  $('ie-cancel').onclick = ieClose;
  if ($('ie-zoom-in')) $('ie-zoom-in').onclick = function () { ieZoomBy(0.25); };
  if ($('ie-zoom-out')) $('ie-zoom-out').onclick = function () { ieZoomBy(-0.25); };
  (function () {
    const st = document.querySelector('.ie-stage');
    if (!st) return;
    st.addEventListener('wheel', function (e) {
      if (!document.getElementById('imgedit-sheet').classList.contains('active')) return;
      e.preventDefault(); ieZoomBy(e.deltaY < 0 ? 0.25 : -0.25);
    }, { passive: false });
  })();
$('vpv-cancel').onclick = function () { closeVideoPreview(null); };
$('vpv-backdrop').onclick = function () { if (!VPV.busy) closeVideoPreview(null); };
$('vpv-send').onclick = function () { vpvSendNow(); };
$('vpv-pcancel').onclick = function () { vpvCancelEncode(); };
$('vpv-compress').onclick = function () {
  VPV.compress = !VPV.compress;
  this.classList.toggle('on', VPV.compress);
  this.textContent = '压缩：' + (VPV.compress ? '开' : '关');
  vpvPaintRange();
};
$('vpv-cover').onclick = function () {
  const v = $('vpv-video'); const w = v.videoWidth, h = v.videoHeight;
  if (!w || !h) { toast('视频还没加载好'); return; }
  const k = Math.min(1, 720 / Math.max(w, h));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); } catch (e) { toast('这一帧取不到，换个时间再试'); return; }
  c.toBlob(function (b) { if (!b) { toast('取封面失败'); return; } VPV.cover = b; toast('封面已换成当前画面'); }, 'image/jpeg', 0.82);
};
const vpvSlide = function (which) {
  const d = VPV.dur || 0;
  if (d <= 0) return;
  if (which === 'start') {
    let v = Math.min(+$('vpv-start').value / 1000 * d, VPV.end - 0.3);
    VPV.start = Math.max(0, v);
    $('vpv-start').value = Math.round(VPV.start / d * 1000);
    try { $('vpv-video').currentTime = VPV.start; } catch (e) {}
  } else {
    let v = Math.max(+$('vpv-end').value / 1000 * d, VPV.start + 0.3);
    VPV.end = Math.min(d, v);
    $('vpv-end').value = Math.round(VPV.end / d * 1000);
    try { $('vpv-video').currentTime = Math.max(0, VPV.end - 0.05); } catch (e) {}
  }
  vpvPaintRange();
};
$('vpv-start').addEventListener('input', function () { vpvSlide('start'); });
$('vpv-end').addEventListener('input', function () { vpvSlide('end'); });
$('ie-panel-mosaic').addEventListener('click', function (e) {
  const b = e.target.closest('[data-s]'); if (!b) return;
  IE.mosaicSize = +b.dataset.s;
  Array.from(this.querySelectorAll('[data-s]')).forEach(function (x) { x.classList.toggle('on', x === b); });
});
$('ie-panel-stk').addEventListener('click', function (e) {
  const s = e.target.closest('#ie-stk-sizes [data-s]');
  if (s) { IE.stkSize = +s.dataset.s; Array.from($('ie-stk-sizes').children).forEach(function (x) { x.classList.toggle('on', x === s); }); return; }
  const em = e.target.closest('#ie-stks [data-e]');
  if (em) { IE.stk = em.dataset.e; Array.from($('ie-stks').children).forEach(function (x) { x.classList.toggle('on', x === em); }); }
});
  $('ipv-edit').onclick = async function () {
    const f = IPV.file, preview = IPV.resolve; if (!f || IE.resolve) return;
    const edited = await openImgEditor(f);
    if (!edited || IPV.resolve !== preview) return;
    IPV.file = edited;
    try { if (IPV.url) URL.revokeObjectURL(IPV.url); } catch (e) {}
    IPV.url = URL.createObjectURL(edited);
    $('ipv-img').src = IPV.url;
  };
  $('ipv-orig').onclick = function () { IPV.orig = !IPV.orig; this.classList.toggle('on', IPV.orig); };
  $('ipv-cancel').onclick = function () { closeImgPreview(false); };
  $('ipv-backdrop').onclick = function () { closeImgPreview(false); };
  $('ipv-send').onclick = function () { closeImgPreview(true); };
  $('imgedit-backdrop').onclick = ieClose;
  $('ie-ok').onclick = ieFinish;
  $('moment-file').onchange = function (e) { const fs = Array.from(e.target.files || []); e.target.value = ''; addMomentFiles(fs); };
  $('moment-imgs').onclick = function (e) {
    const b = e.target.closest('button[data-i]'); if (!b) return;
    const i = +b.dataset.i; if (!(i >= 0)) return;
    try { URL.revokeObjectURL(MO.urls[i]); } catch (x) {}
    MO.imgs.splice(i, 1); MO.urls.splice(i, 1); renderMomentEditor();
  };
  $('moment-list').addEventListener('error', function (e) {   // 朋友圈小图取不到：换原图
    const im = e.target; if (!im || im.tagName !== 'IMG' || !im.dataset.url || im.dataset.tf) return;
    if (/\.t(\?|$)/.test(im.getAttribute('src') || '')) { im.dataset.tf = '1'; im.src = im.dataset.url; }
  }, true);
  $('moment-list').onclick = function (e) {
    const card = e.target.closest('.moment'); if (!card) return;
    const lv = e.target.closest('.mo-video-lazy');
    if (lv && !lv.classList.contains('playing') && lv.dataset.vsrc) {
      const v = document.createElement('video');
      v.src = lv.dataset.vsrc;
      if (lv.dataset.vposter) v.poster = lv.dataset.vposter;
      v.controls = true; v.playsInline = true; v.setAttribute('webkit-playsinline', '');
      lv.classList.add('playing');
      lv.textContent = '';
      lv.appendChild(v);
      try { const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); } catch (x) {}
      return;
    }
    const id = card.dataset.id;
    const lk = e.target.closest('.mo-liker, .mo-cauthor'); if (lk && lk.dataset.acc) { openProfile(lk.dataset.acc); return; }
    if (e.target.closest('.mo-fwd')) {
      const mm = (MO.list || []).find(function (x) { return String(x.id) === String(id); });
      if (!mm) return;
      if (mm.author_acc !== ME() && (mm.visibility === 'private' || (Array.isArray(mm.visible_to) && mm.visible_to.length))) { toast('这条朋友圈设了可见范围，不能转发'); return; }
      const showFwd = function () {
        const list = [{ label: '发给自己（备忘）', fn: function () { forwardMomentTo(mm, ME()); } }];
        S.friends.forEach(function (a) { list.push({ label: peerName(a), fn: function () { forwardMomentTo(mm, a); } }); });
        (GRP.list || []).forEach(function (g) { list.push({ label: '群 · ' + g.name, fn: function () { forwardMomentToGroup(mm, g.id); } }); });
        list.push({ label: '取消', fn: null });
        openActs('转发朋友圈（连图片/视频）', list);
      };
      if (mm.author_acc === ME()) { showFwd(); return; }
      // 别人的：名单只有作者看得到，所以问服务器“这条是不是对全部好友公开”（只回答是或否）
      const generation = accountGeneration;
      sb.rpc('moment_is_open', { p_moment: mm.id }).then(function (r) {
        if (generation !== accountGeneration) return;
        if (r.error && !isMissingFn(r.error)) { toast('检查不了能不能转发，稍后再试'); return; }
        if (!r.error && r.data !== true) { toast('作者设了可见范围，不能转发'); return; }
        showFwd();
      }, function () { toast('网络不好，稍后再试'); });
      return;
    }
    if (e.target.closest('[data-visedit]')) { const mv = (MO.list || []).find(function (x) { return String(x.id) === String(id); }); if (mv && mv.author_acc === ME()) openVisPicker(mv); return; }
    if (e.target.closest('.mo-del')) { deleteMoment(id); return; }
    if (e.target.closest('[data-like]')) { toggleMomentLike(id); return; }
    if (e.target.closest('[data-comment]')) { commentMoment(id); return; }
    if (e.target.closest('[data-views]')) { openMomentViews(id); return; }
    const cm = e.target.closest('.mo-comment');
    if (cm && cm.dataset.cid) {
      const mm = (MO.list || []).find(x => String(x.id) === String(id));
      const canDelCm = cm.dataset.acc === ME() || (mm && mm.author_acc === ME());
      if (canDelCm) {
        const items = [];
        if (cm.dataset.acc !== ME()) items.push({ label: '回复', fn: () => commentMoment(id, { acc: cm.dataset.acc, cid: cm.dataset.cid }) });
        items.push({ label: '删除这条评论', danger: true, fn: async () => {
          try {
            const d = await sb.from('moment_comments').delete().eq('id', cm.dataset.cid).select('id');
            if (d.error) throw d.error;
            if (!d.data || !d.data.length) { toast('无法删除这条评论'); return; }
            if (MO.comments && Array.isArray(MO.comments[id])) MO.comments[id] = MO.comments[id].filter(c => String(c.id) !== String(cm.dataset.cid));
            refreshMomentReact(id); toast('已删除评论');
          } catch (err) { toast('删除失败，请重试'); }
        }});
        items.push({ label: '取消', fn: null });
        openActs('评论操作', items);
      } else {
        commentMoment(id, { acc: cm.dataset.acc, cid: cm.dataset.cid });
      }
      return;
    }
    const im = e.target.closest('.mo-imgs img'); if (im && im.dataset.url) openMomentImage(im.dataset.url);
  };
  $('moment-notify').onclick = function (e) {
    const n = e.target.closest('.mo-notice'); if (!n) return;
    const id = n.dataset.id, card = document.querySelector('.moment[data-id="' + id + '"]');
    if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    else { momentsLoad(true); setTimeout(function () { const c = document.querySelector('.moment[data-id="' + id + '"]'); if (c) c.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 800); }
  };

  bindPull(document.querySelector('main'), pullRefresh);
async function exportAll() {
  if (exporting || !sb || !S.uid || !S.me) return; exporting = true;
  const generation = accountGeneration, uid = S.uid, account = ME();
  toast('正在整理…');
  try {
    const rows = []; let cursor = null, truncated = false;
    while (rows.length < 20000) {
      let q = sb.from('messages').select('id,conv_key,from_acc,to_acc,type,body,dur,edited_at,cover,mentions,created_at').order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1000);
      q = beforeMessage(q, cursor);
      const r = await q;
      if (generation !== accountGeneration) return;
      if (r.error) throw r.error;
      const d = r.data || []; rows.push.apply(rows, d);
      if (d.length < 1000) break;
      cursor = d[d.length - 1];
      if (rows.length >= 20000) { truncated = true; break; }
    }
    rows.reverse();
    const messages = visibleExportRows(rows, uid);
    const out = { app: 'Chatter', account, exported_at: new Date().toISOString(), count: messages.length, truncated, messages };
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'chatter-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 5000);
    toast('已导出最近 ' + messages.length + ' 条' + (truncated ? '（已达 2 万条上限）' : '（含图片/语音链接）'));
  } catch (e) { if (generation === accountGeneration) toast('导出失败：' + ((e && e.message) || '请重试')); }
  finally { if (generation === accountGeneration) exporting = false; }
}
try { if (window.matchMedia('(hover:hover) and (pointer:fine)').matches) { const b = $('msg-menu-save'); if (b) b.textContent = '保存到电脑'; } } catch (e) {}
$('btn-export').onclick = () => {
  const list = [];
  if (S.conv) list.push({ label: '导出当前聊天', fn: () => exportChat(S.conv) });
  list.push({ label: '导出全部聊天（含图片/语音链接）', fn: () => exportAll() });
  S.convs.filter(c => !convGone(c) && c.convKey !== S.conv).slice(0, 12).forEach(c => list.push({ label: '导出：' + peerName(c.peer_acc), fn: () => exportChat(c.convKey) }));
  if (!list.length) { toast('还没有聊天记录'); return; }
  list.push({ label: '取消', fn: null });
  openActs('导出哪个聊天？', list);
};
if ($('msg-menu-fav')) $('msg-menu-fav').onclick = () => { const id = menuId; closeMenu(); const m = S.msgs.find(x => x.id === id); if (m) toggleMsgFav(m); };
if ($('btn-fav-msgs')) $('btn-fav-msgs').onclick = openMsgFavs;
if ($('btn-chat-plus')) $('btn-chat-plus').onclick = () => {
  if (!S.conv) return;
  const gp = isGroupKey(S.conv), curGid = gp ? gidOf(S.conv) : '';
  const items = [
    { label: '发送文件', fn: () => { if (!canSendHere()) return; const di = $('doc-input'); if (di) { di.value = ''; di.click(); } } }
  ];
  if (gp && curGid) items.push({ label: '分享群链接', fn: () => copyGroupInviteLink(curGid) });
  items.push({ label: '取消', fn: null });
  openActs('更多发送', items);
};

if ($('btn-web')) $('btn-web').onclick = function () {};
appsInit();
$('msg-menu-multi').onclick = function () { const id = menuId; closeMenu(); startMulti(id); };
$('multi-del').onclick = multiDel;
  $('multi-copy').onclick = multiCopy;
$('multi-fwd').onclick = multiFwd;
$('multi-cancel').onclick = exitMulti;
$('btn-groups').onclick = grpNew;
$('pick-list').onclick = function (e) { const it = e.target.closest ? e.target.closest('.pick-item') : null; if (it) pickToggle(it.getAttribute('data-acc')); };
$('pick-ok').onclick = function () { const cb = pickCb, sel = Array.from(pickSel); closePick(); if (cb) cb(sel); };
$('pick-cancel').onclick = closePick;
$('pick-backdrop').onclick = closePick;
$('gi-x').onclick = closeGrpInfo;
$('gi-backdrop').onclick = closeGrpInfo;
$('gi-invite').onclick = function () { const k = giKey; closeGrpInfo(); if (k) grpInvite(k); };
$('gi-clear').onclick = function () { const k = giKey; closeGrpInfo(); if (k) confirmClear(k, false); };
$('gi-leave').onclick = function () { const k = giKey; closeGrpInfo(); if (k) setTimeout(function () { confirmGrpLeave(k); }, 50); };
$('gi-settings').onclick = function () { if (giKey) openGroupSettings(gidOf(giKey)); };
$('gi-approve-toggle').onclick = async function () {
  const k = giKey; if (!k) return;
  const gid = gidOf(k), on = !$('gi-approve-toggle').classList.contains('on'), gen = accountGeneration, myGi = giGen;
  try {
    const r = await sb.rpc('set_group_join_approval', { p_gid: gid, p_on: on });
    if (gen !== accountGeneration) return;
    if (r.error) throw r.error;
    const g = grpOf(k); if (g) g.join_approval = on;
    if (myGi === giGen && giKey === k) $('gi-approve-toggle').classList.toggle('on', on);
    toast(on ? '已打开：新成员需要群主或管理员同意' : '已关闭：被邀请的人可以直接进群');
  } catch (e) { if (gen === accountGeneration) toast('设置失败：' + grpErr(e)); }
};
$('gi-notice').onclick = function (e) { const b = e.target.closest('#gi-note-edit'), h = e.target.closest('#gi-note-hist'); if (!giKey) return; if (b) { editGroupNotice(gidOf(giKey)); return; } if (h) { noticeHistory(gidOf(giKey)); } };
$('gi-search').addEventListener('input', function () { renderGiMembers(this.value); });
$('gi-file-up').onclick = function () { if (!giKey) return; const i = $('gi-file-input'); i.value = ''; i.click(); };
$('gi-file-input').onchange = function (e) {
  const f = (e.target.files || [])[0]; e.target.value = '';
  if (f && giKey) uploadGroupFile(gidOf(giKey), f);
};
$('gi-requests').onclick = async function (e) {
  const row = e.target.closest('.gi-req'); if (!row || !giKey) return;
  const ok = !!e.target.closest('[data-ok]'), no = !!e.target.closest('[data-no]');
  if (!ok && !no) return;
  const gen = accountGeneration, myGi = giGen, k = giKey;
  try {
    const r = await sb.rpc('group_invite_approve', { p_id: row.dataset.id, p_ok: ok });
    if (gen !== accountGeneration) return;
    if (r.error) throw r.error;
    toast(ok ? '已同意，对方已进群' : '已拒绝');
    if (ok) SFX.approve();
    if (myGi === giGen && giKey === k) await grpInfo(k);
  } catch (err) { if (gen === accountGeneration) toast('处理失败：' + grpErr(err)); }
};
$('gi-av').onclick = function () { if (!giKey) return; const gid = gidOf(giKey); if (grpCanManage(gid)) { groupIconGid = gid; $('group-icon-input').click(); } };
$('gi-name').onclick = function () { if (!giKey) return; const gid = gidOf(giKey); if (grpCanManage(gid)) editGroupName(gid); };
$('group-icon-input').onchange = function (e) { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (!groupIconGid || !f) return; uploadGroupIcon(groupIconGid, f).catch(function (x) { logErr('groupIcon', x); toast('群图标上传失败：' + ((x && x.message) || '请重试')); }); };
$('gi-members').onclick = function (e) {
  const it = e.target.closest('.gi-m'); if (!it || !giKey) return;
  const acc = it.getAttribute('data-acc'); if (!acc) return;
  const gid = gidOf(giKey);
  if (acc === ME()) { showSelfCard(gid); return; }
  const my = grpRoleOf(gid, ME()), target = grpRoleOf(gid, acc);
  const can = my === 'owner' || my === 'admin';
  if (!can) { openProfile(acc); return; }
  const items = [];
  if (S.friends.includes(acc)) items.push({ label: '发消息', fn: function () { closeGrpInfo(); openConv(convKeyOf(ME(), acc), acc); } });
  if (my === 'owner' && target !== 'owner') items.push({ label: target === 'admin' ? '取消管理员' : '设为管理员', fn: function () { setGroupAdmin(gid, acc, target !== 'admin'); } });
  if (target !== 'owner' && !(my === 'admin' && target === 'admin')) {
    items.push({ label: '设置头衔', fn: function () { editMemberTitle(gid, acc); } });
    items.push({ label: '禁言', fn: function () { muteMember(gid, acc); } });
  }
  if (target !== 'owner' && !(my === 'admin' && target === 'admin')) items.push({ label: '移出群聊', danger: true, fn: function () { setTimeout(function () { confirmGrpKick(gid, acc); }, 30); } });
  items.push({ label: '查看资料 / 加好友', fn: function () { closeGrpInfo(); setTimeout(function () { openProfile(acc); }, 60); } });
  items.push({ label: '取消', fn: null });
  openActs(peerName(acc), items);
};
if ($('me-avatar')) $('me-avatar').onclick = function (e) { e.stopPropagation(); showSelfCard(''); };
if (document.querySelector('.me-card')) document.querySelector('.me-card').addEventListener('click', function (e) { if (e.target.closest('button')) return; showSelfCard(''); });
if ($('btn-install')) $('btn-install').onclick = function () { showA2HS(false); };
if ($('auth-install')) { $('auth-install').onclick = function () { showA2HS(false); }; if (isStandaloneApp()) $('auth-install').style.display = 'none'; }
if ($('btn-exp')) $('btn-exp').onclick = exportSettingsCode;
if ($('btn-imp')) $('btn-imp').onclick = importSettingsCode;
if ($('btn-forgot')) $('btn-forgot').onclick = openForgotPassword;
probeAccountService(true);
try {
  if (sessionStorage.getItem('ch2deleted') === '1') {
    sessionStorage.removeItem('ch2deleted');
    setTimeout(() => toast('账号已永久注销'), 400);
  }
} catch (e) {}

/* ================= 20261206r 体验舒适度 + 隐私防窥 + 「今天去哪」 ================= */
(function initComfortAndWhere() {
  const iosWebOnly = () => isIOS() && !(window.__chatterNativeApi && typeof window.__chatterNativeApi.isIosNative === 'function' && window.__chatterNativeApi.isIosNative());
  const paintPriv = () => {
    setBtnVal('btn-hide-banner', '横幅藏正文', hideMsgPreview() ? '开' : '关');
    setBtnVal('btn-priv-blur', '离开自动毛玻璃', iosWebOnly() ? '仅手动锁屏' : (LS.get('ch2privBlur', false) ? '开' : '关'));
  };
  let pickerExemptUntil = 0, pickerLeft = false;
  document.addEventListener('click', e => {
    const t = e.target && e.target.closest && e.target.closest('#btn-img,#btn-avatar,#btn-bg,#doc-input,#file-input,#avatar-input,#friend-bg-input,#cover-input,#moment-add-img,#moment-add-video,#moment-file,#moment-video-file,#moment-cover-file,#stk-input,#group-icon-input,#gi-file-up,#mu-file-input,#bub-custom,#lb-save,#cm-v-save,#msg-menu-save,.gf-save,#btn-export,#btn-dl-android,[data-act="import-local"]');
    if (t) { pickerExemptUntil = Date.now() + 60000; pickerLeft = false; }
  }, true);
  let veilFadeT = 0;
  const setVeil = (on, manual) => {
    const v = $('priv-veil'), sub = $('priv-veil-sub');
    if (!v) return;
    clearTimeout(veilFadeT); veilFadeT = 0;
    if (manual) {
      if (on && !S.me) return;
      window.__chatterManualVeil = !!on;
      if (window.__chatterNativeApi) window.__chatterNativeApi.setManualVeil(!!on);
      v.classList.remove('fading');
      if (on) { try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {} }
      v.classList.toggle('on', !!on);
      v.setAttribute('aria-hidden', on ? 'false' : 'true');
      if (sub) sub.textContent = on ? '轻点任意处恢复' : '回到界面自动恢复';
      if (on) { try { v.focus({ preventScroll: true }); } catch (e) {} }
      return;
    }
    if (window.__chatterManualVeil) return;
    if (on && Date.now() < pickerExemptUntil) { pickerLeft = true; return; }
    if (!on && pickerLeft) { pickerExemptUntil = 0; pickerLeft = false; }
    const show = !!on && !iosWebOnly() && !!LS.get('ch2privBlur', false) && !!S.me;
    const wasOn = v.classList.contains('on');
    if (show) {
      v.classList.remove('fading');
      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
      v.classList.add('on');
      v.setAttribute('aria-hidden', 'false');
      if (sub) sub.textContent = '回到界面自动恢复';
      try { void v.offsetWidth; } catch (e) {}
      return;
    }
    v.classList.remove('on');
    v.setAttribute('aria-hidden', 'true');
    if (sub) sub.textContent = '回到界面自动恢复';
    if (wasOn) {
      v.classList.add('fading');
      veilFadeT = setTimeout(() => { veilFadeT = 0; v.classList.remove('fading'); }, 240);
    } else {
      v.classList.remove('fading');
    }
  };
  window.__chatterPaintPriv = paintPriv;
  window.__chatterUnlockVeil = () => setVeil(false, true);
  const bindPriv = () => {
    paintPriv();
    const v = $('priv-veil');
    if (v && !v._unlockBound) { v._unlockBound = true; v.onclick = () => setVeil(false, true); }
    if ($('btn-priv-lock')) $('btn-priv-lock').onclick = () => setVeil(true, true);
    const dlBtn = $('btn-dl-android');
    if (dlBtn) {
      if (isIOS() || isAndroidApk() || isAndroidPwa()) dlBtn.style.display = 'none';
      dlBtn.onclick = () => {
        if (isIOS()) { toast('该安装包仅支持安卓手机，苹果手机请点下方添加到桌面'); return; }
        if (isAndroidApk() || isAndroidPwa()) { toast('当前已在桌面应用内使用'); return; }
        window.open('https://github.com/3855285335-GIF/index.html/releases/latest/download/Chatter.apk', '_blank', 'noopener');
      };
    }
    let hideBannerSeq = 0;
    if ($('btn-hide-banner')) $('btn-hide-banner').onclick = async () => {
      const on = !hideMsgPreview();
      const seq = ++hideBannerSeq, gen = accountGeneration, pvEpoch = ++_notifPvEpoch;
      _notifSyncEpoch++;
      LS.set('ch2hideBanner', on);
      const st = pushSt();
      if (isNativeNotifShell()) {
        LS.set(pushKey(), Object.assign({}, st || {}, { pv: !on, pvDirty: false }));
        paintPriv(); paintPush();
        toast(on ? '已开启：应用内横幅与本地通知均隐藏正文' : '已关闭提醒藏正文');
        return;
      }
      if (!st || !st.on) {
        if (st && st.pv !== !on) LS.set(pushKey(), Object.assign({}, st, { pv: !on }));
        paintPriv();
        toast(on ? '已开启：应用内横幅隐藏正文' : '已关闭提醒藏正文');
        return;
      }
      LS.set(pushKey(), Object.assign({}, st, { pv: !on, pvDirty: true }));
      paintPriv();
      try {
        const reg = await swActive(), sub = await reg.pushManager.getSubscription();
        if (seq !== hideBannerSeq || pvEpoch !== _notifPvEpoch || gen !== accountGeneration || !pushSt().on) return;
        if (sub) {
          const wr = await enqueuePushWrite(async () => {
            if (seq !== hideBannerSeq || pvEpoch !== _notifPvEpoch || gen !== accountGeneration || !pushSt().on) return { skipped: true };
            await pushSave(sub, !on);
            return { skipped: false };
          });
          if ((wr && wr.skipped) || seq !== hideBannerSeq || pvEpoch !== _notifPvEpoch || gen !== accountGeneration || !pushSt().on) return;
          LS.set(pushKey(), Object.assign({}, pushSt(), { pv: !on, pvDirty: false, ep: sub.endpoint, at: now() }));
          paintPush();
        } else {
          LS.set(pushKey(), Object.assign({}, pushSt(), { pv: !on, pvDirty: true }));
        }
        paintPriv();
        toast(on ? '已开启：应用内横幅与推送通知均隐藏正文' : '已关闭提醒藏正文');
      } catch (e) {
        if (seq !== hideBannerSeq || gen !== accountGeneration) return;
        LS.set(pushKey(), Object.assign({}, pushSt(), { pv: !on, pvDirty: true }));
        paintPriv(); paintPush();
        toast('应用内横幅已更新，推送预览同步失败，联网后会自动重试');
      }
    };
    if ($('btn-priv-blur')) $('btn-priv-blur').onclick = () => {
      if (iosWebOnly()) { LS.set('ch2privBlur', false); setVeil(false, true); paintPriv(); toast('苹果网页版受系统限制不支持自动检测切后台，防偷看请点顶栏锁头一键遮罩'); return; }
      const on = !LS.get('ch2privBlur', false);
      LS.set('ch2privBlur', on);
      if (window.__chatterNativeApi) window.__chatterNativeApi.syncBlurToNative(on);
      if (!on) setVeil(false, true);
      paintPriv();
      toast(on ? '已开启：离开界面自动毛玻璃遮罩，切回自动解锁' : '已关闭离开自动毛玻璃');
    };
  };
  // 划走/失焦即刻尝试盖毛玻璃（选相册豁免），切回前台自动解锁不挡操作
  document.addEventListener('visibilitychange', () => setVeil(document.hidden));
  window.addEventListener('blur', () => { if (document.activeElement && document.activeElement.tagName === 'IFRAME') return; setVeil(true); });
  window.addEventListener('pagehide', () => setVeil(true));
  window.addEventListener('focus', () => setVeil(false));
  window.addEventListener('pageshow', () => setVeil(false));

  // 2. 同人连发消息视觉聚类（8.6.8：O(n) 单次扫描，同步维护 same-prev / same-next / has-meta，尊重跨日、系统/撤回/失败消息，不重建 DOM）
  const groupMsgs = () => {
    const box = $('chat-messages'); if (!box) return;
    const byId = new Map();
    if (S.msgs) { for (let i = 0; i < S.msgs.length; i++) byId.set(String(S.msgs[i].id), S.msgs[i]); }
    const kids = Array.from(box.children);
    let prevEl = null, prevSender = '', prevTs = 0, prevDay = '';
    for (let i = 0; i < kids.length; i++) {
      const el = kids[i];
      if (!el.classList || !el.classList.contains('msg')) {
        if (prevEl) prevEl.classList.remove('same-next');
        prevEl = null; prevSender = ''; prevTs = 0; prevDay = '';
        continue;
      }
      const m = byId.get(String(el.dataset.id));
      const isSpecial = !!(m && (m.type === 'recalled' || m.type === 'system' || m.type === 'call' || m._st === 'sending' || m._st === 'failed'));
      const hasMeta = !!(m && (isRead(m) || m._st === 'sending' || m._st === 'failed' || (S._reacts && S._reacts.get(m.id) && S._reacts.get(m.id).size)));
      el.classList.toggle('has-meta', hasMeta);
      if (isSpecial) {
        if (prevEl) prevEl.classList.remove('same-next');
        el.classList.remove('same-prev', 'same-next');
        prevEl = null; prevSender = ''; prevTs = 0; prevDay = '';
        continue;
      }
      const sender = (m && m.from_acc) || (el.classList.contains('mine') ? '__me__' : '');
      const t = m ? (Date.parse(m.created_at || 0) || 0) : 0;
      const day = t ? new Date(t).toDateString() : '';
      const same = !!sender && sender === prevSender && (!t || !prevTs || (Math.abs(t - prevTs) < 120000 && day === prevDay));
      el.classList.toggle('same-prev', same);
      el.classList.remove('same-next');
      if (prevEl) prevEl.classList.toggle('same-next', same);
      prevEl = el; prevSender = sender; prevTs = t; prevDay = day;
    }
    if (prevEl) prevEl.classList.remove('same-next');
    if (!box._timeTapBound) {
      box._timeTapBound = true;
      box.addEventListener('click', ev => {
        if (document.body.classList.contains('multi')) return;
        if (ev.target.closest('a,button,.quote,img,video,.voice,.react-pill,.gl-card,.mu-card,.poll-card,.loc-card,.web-card,.plan-card')) return;
        const msgEl = ev.target.closest('.msg.same-next');
        if (msgEl) msgEl.classList.toggle('show-time');
      });
    }
  };
  _groupMsgsFn = groupMsgs;

  // 3. 气泡左滑引用回复（彻底避开 iOS 左缘右滑返回与 edgeSwipe）+ 大图纵向垂直下拉关闭
  const bindGestures = () => {
    const box = $('chat-messages');
    if (box && !box._swpBound) {
      box._swpBound = true;
      let sx = 0, sy = 0, target = null, active = false;
      const resetSwp = () => {
        if (target) { target.classList.remove('swiping'); target.style.transform = ''; target = null; }
        active = false;
      };
      box.addEventListener('touchstart', e => {
        if (!e.touches || e.touches.length !== 1) return;
        if (document.body.classList.contains('multi')) return;
        const msgEl = e.target.closest('.msg');
        if (!msgEl || !msgEl.dataset.id) return;
        if (e.target.closest('.bubble.voice') && msgEl.dataset.id === playingId) return;
        const x = e.touches[0].clientX;
        if (x > window.innerWidth - 28 || x < 24) return;
        sx = x; sy = e.touches[0].clientY; target = msgEl; active = false;
      }, { passive: true });
      box.addEventListener('touchmove', e => {
        if (!target || !e.touches || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - sx, dy = Math.abs(e.touches[0].clientY - sy);
        if (!active && dy > 10 && dy > Math.abs(dx)) { resetSwp(); return; }
        if (!active && dx < -14 && -dx > dy * 1.5) active = true;
        if (active && dx < 0) {
          if (e.cancelable) e.preventDefault();
          target.classList.add('swiping');
          target.style.transform = 'translateX(' + Math.max(-56, dx * 0.55) + 'px)';
        }
      }, { passive: false });
      box.addEventListener('touchend', e => {
        if (!target) return;
        const el = target, wasActive = active;
        const dx = (e.changedTouches && e.changedTouches[0]) ? (e.changedTouches[0].clientX - sx) : 0;
        resetSwp();
        if (wasActive && dx < -46) {
          const m = S.msgs && S.msgs.find(x => String(x.id) === String(el.dataset.id));
          if (m && m.type !== 'recalled' && m.type !== 'call' && !m._st && typeof setReply === 'function') {
            setReply(m);
            if (navigator.vibrate) try { navigator.vibrate(12); } catch (x) {}
          }
        }
      }, { passive: true });
      box.addEventListener('touchcancel', resetSwp, { passive: true });

      groupMsgs();
    }
    const lb = $('lightbox');
    if (lb && !lb._pullBound) {
      lb._pullBound = true;
      let lx = 0, ly = 0;
      lb.addEventListener('touchstart', e => { if (e.touches && e.touches.length === 1) { lx = e.touches[0].clientX; ly = e.touches[0].clientY; } }, { passive: true });
      lb.addEventListener('touchend', e => {
        if (!ly || !e.changedTouches || !e.changedTouches[0]) { lx = ly = 0; return; }
        const dy = e.changedTouches[0].clientY - ly, dx = Math.abs(e.changedTouches[0].clientX - lx);
        if (dy > 85 && dy > dx * 1.6 && typeof closeLightbox === 'function') closeLightbox();
        lx = ly = 0;
      }, { passive: true });
      lb.addEventListener('touchcancel', () => { lx = ly = 0; }, { passive: true });
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { bindPriv(); bindGestures(); });
  else { bindPriv(); bindGestures(); }
})();

if ($('btn-recovery')) $('btn-recovery').onclick = generateRecoveryCode;
if ($('btn-delete-acc')) $('btn-delete-acc').onclick = confirmDeleteAccount;
if ($('btn-blocks')) $('btn-blocks').onclick = function () { openBlockList(); };
/* ================= 「我」页线性图标与左右排版美化 ================= */
(function initMeLinearIcons() {
  const ICONS = {
    'btn-pass-row': ['t-green', '<rect x="5" y="11" width="14" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'],
    'btn-recovery': ['t-amber', '<path d="M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3z"/>'],
    'btn-devices': ['t-blue', '<rect x="3" y="4" width="14" height="10" rx="2"/><path d="M7 18h6M10 14v4"/><rect x="15" y="10" width="6" height="10" rx="1.5"/>'],
    'btn-blocks': ['', '<circle cx="9.5" cy="8" r="3.5"/><path d="M3 19c.6-3 3-5 6.5-5 1.5 0 2.8.4 3.9 1.1"/><circle cx="17.5" cy="16.5" r="3.5"/><path d="M15.2 14.2l4.6 4.6"/>'],
    'btn-hide-banner': ['t-green', '<path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z"/><path d="M4 4l16 16"/>'],
    'btn-priv-blur': ['t-green', '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9h6v6H9z"/>'],
    'btn-dl-android': ['t-green', '<path d="M12 3v12m0 0l-4-4m4 4l4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'],
    'btn-theme': ['', '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16V4z"/>'],
    'btn-bubble': ['', '<path d="M4 12a8 8 0 1 1 3.3 6.5L4 20l1.2-3.4A7.9 7.9 0 0 1 4 12z"/>'],
    'btn-relaysave': ['t-blue', '<path d="M4 17a8 8 0 0 1 16 0"/><path d="M8 17a4 4 0 0 1 8 0"/><circle cx="12" cy="17" r="1"/>'],
    'btn-font': ['', '<path d="M4 7h16M7 12h10M10 17h4"/>'],
    'btn-night': ['', '<path d="M19 14.5A7.5 7.5 0 0 1 9.5 5a7.5 7.5 0 1 0 9.5 9.5z"/>'],
    'btn-bg': ['', '<rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="8.5" cy="10" r="1.5"/><path d="M4 17l4.5-4.5 3.5 3.5 3-3 5 4"/>'],
    'btn-bg-clear': ['', '<path d="M9 14L4 9l5-5"/><path d="M20 20v-5a6 6 0 0 0-6-6H4"/>'],
    'btn-sound': ['', '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M10.3 20a2 2 0 0 0 3.4 0"/>'],
    'btn-imgq': ['', '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M8 10h.01M16 14l-3-3-4 4"/>'],
    'btn-imgedit': ['', '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>'],
    'btn-notify': ['t-blue', '<path d="M6 8a6 6 0 1 1 12 0c0 5 2 7 2 7H4s2-2 2-7"/><path d="M10 19a2 2 0 0 0 4 0"/>'],
    'btn-store': ['t-amber', '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>'],
    'btn-cache': ['t-amber', '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'],
    'btn-export': ['t-blue', '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z"/><path d="M14 3v5h5M12 11v6M9.5 14.5L12 17l2.5-2.5"/>'],
    'btn-fav-msgs': ['t-amber', '<polygon points="12 2 15.1 8.3 22 9.3 17 14.1 18.2 21 12 17.7 5.8 21 7 14.1 2 9.3 8.9 8.3 12 2"/>'],
    'btn-install': ['t-blue', '<rect x="6" y="3" width="12" height="18" rx="2.5"/><path d="M12 8v6M9.5 11.5L12 14l2.5-2.5"/>'],
    'btn-exp': ['t-blue', '<path d="M12 15V4M8.5 7.5L12 4l3.5 3.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'],
    'btn-imp': ['t-blue', '<path d="M12 4v11M8.5 11.5L12 15l3.5-3.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'],
    'btn-copylog': ['', '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'],
    'btn-logout': ['t-red', '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>'],
    'btn-delete-acc': ['t-red', '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6"/>']
  };
  const stripEmoji = s => String(s || '').replace(/^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\s]+/u, '').trim();
  const formatBtn = (btn) => {
    if (!btn || !btn.id || !ICONS[btn.id] || btn.querySelector('.mi-ic')) return;
    const raw = stripEmoji(btn.textContent);
    if (!raw) return;
    const idx = raw.search(/[：:]/);
    const title = (idx >= 0 ? raw.slice(0, idx) : raw).trim();
    const val = idx >= 0 ? raw.slice(idx + 1).trim() : '';
    const [tone, svgPath] = ICONS[btn.id];
    btn.innerHTML = '<span class="mi-ic ' + tone + '" aria-hidden="true"><svg viewBox="0 0 24 24">' + svgPath + '</svg></span>'
      + '<span class="mi-t">' + esc(title) + '</span>'
      + (val ? '<span class="mi-v">' + esc(val) + '</span>' : '')
      + '<span class="mi-arr" aria-hidden="true">›</span>';
  };
  const bindAll = () => {
    if ($('btn-pass-row')) $('btn-pass-row').onclick = () => editPass();
    const root = $('tab-me');
    if (!root) return;
    root.querySelectorAll('.me-grid > button').forEach(formatBtn);
    if (typeof MutationObserver === 'function' && !root._miObs) {
      root._miObs = new MutationObserver((muts) => {
        muts.forEach(m => {
          const b = m.target && m.target.closest ? m.target.closest('.me-grid > button') : null;
          if (b) formatBtn(b);
        });
      });
      root._miObs.observe(root, { childList: true, subtree: true, characterData: true });
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindAll);
  else bindAll();
  setTimeout(bindAll, 400);
})();
/* ================= 恢复码找回密码 / 注销账号 ================= */
async function callAccountFn(body, needAuth) {
  const headers = { 'content-type': 'application/json', apikey: SUPABASE_KEY };
  if (needAuth) {
    let tok = '';
    if (sb) { try { const r = await sb.auth.getSession(); tok = r?.data?.session?.access_token || ''; } catch (e) {} }
    if (!tok) tok = S.token || '';
    if (!tok) throw new Error('登录状态已失效，请重新登录');
    headers.authorization = 'Bearer ' + tok;
  }
  let r;
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const at = ac ? setTimeout(() => ac.abort(), 15000) : 0;
  try { r = await fetch(API_URL + '/functions/v1/chatter-account', { method: 'POST', headers, body: JSON.stringify(body), signal: ac ? ac.signal : undefined }); }
  catch (e) { throw new Error(e && e.name === 'AbortError' ? '请求超时，请检查网络后重试' : '网络连接失败，请检查网络后重试'); }
  finally { clearTimeout(at); }
  if (r.status === 404) throw new Error('账号恢复与注销服务尚未部署到后台');
  let j = {}; try { j = await r.json(); } catch (e) {}
  if (!r.ok || !j.ok) throw new Error(j.msg || j.error || ('服务暂不可用（' + r.status + '）'));
  return j;
}
function openForgotPassword() {
  openForm('用 8 位恢复码重设密码', [
    { label: '账号', ph: '输入你的账号', max: 20, val: ($('login-acc') && $('login-acc').value.trim()) || '' },
    { label: '8 位恢复码', ph: '如 ABCD-EFGH', max: 16 },
    { label: '新密码（至少 6 位）', ph: '输入新密码', type: 'password', max: 64 }
  ], async function (vals) {
    const acc = String((vals && vals[0]) || '').trim().toLowerCase();
    const code = String((vals && vals[1]) || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const pw = String((vals && vals[2]) || '');
    if (!acc || code.length !== 8) return '请填写完整账号和准确的 8 位恢复码';
    if (pw.length < 6) return '新密码至少需要 6 位';
    try {
      await callAccountFn({ op: 'reset_password', account: acc, code, new_password: pw }, false);
      toast('密码已重设，请用新密码登录（原恢复码已作废）');
      if ($('login-acc')) $('login-acc').value = acc;
      if ($('login-pass')) { $('login-pass').value = ''; setTimeout(() => $('login-pass').focus(), 80); }
      return null;
    } catch (e) { return '重设失败：' + (e.message || e); }
  });
}
async function generateRecoveryCode() {
  openActs('生成新的 8 位恢复码后，旧恢复码将立即失效，且新恢复码只显示这一次。继续吗？', [
    {
      label: '立即生成恢复码',
      fn: async function () {
        toast('正在生成恢复码…');
        const gen = accountGeneration;
        criticalAsyncCount++;
        try {
          const j = await callAccountFn({ op: 'gen_recovery' }, true);
          if (gen !== accountGeneration) return;
          const code = String((j && j.code) || '').trim();
          if (!code) throw new Error('未返回有效恢复码，请重试');
          openForm('你的 8 位恢复码（只显示这一次）', [
            { label: '请立刻截图或点击下方按钮复制保存', ph: '8 位恢复码', val: code, max: 20, readonly: true, mono: true, hint: '关闭后将不再显示，忘记密码时可用它重设密码' }
          ], () => null, '我已保存', {
            lockBackdrop: true,
            hideCancel: true,
            noFocus: true,
            after: '<button type="button" id="fs-copy-rec" class="fs-copy-btn">一键复制恢复码</button>',
            mount: () => { const b = $('fs-copy-rec'); if (b) b.onclick = () => copyText(code); }
          });
        } catch (e) { toast('生成失败：' + (e.message || e)); }
        finally { criticalAsyncCount = Math.max(0, criticalAsyncCount - 1); }
      }
    },
    { label: '取消', fn: null }
  ]);
}
function confirmDeleteAccount() {
  const me = ME();
  if (!me) return;
  openActs('注销账号后，你的个人资料、好友关系、聊天记录、朋友圈和黑名单将被永久删除，且无法恢复。确定要继续吗？', [
    {
      label: '我明白风险，继续下一步',
      danger: true,
      fn: function () {
        openForm('二次确认：请输入你的账号名以永久注销', [
          { label: '请输入账号：' + me, ph: me, max: 30 }
        ], async function (vals) {
          const input = String((vals && vals[0]) || '').trim().toLowerCase();
          if (input !== me.toLowerCase()) return '输入的账号名不一致，请核对后再试';
          try {
            await callAccountFn({ op: 'delete_account', confirm_account: me }, true);
            await logout({ purged: true });
            return null;
          } catch (e) { return '注销失败：' + (e.message || e); }
        }, '永久注销', { lockBackdrop: true });
      }
    },
    { label: '取消', fn: null }
  ]);
}
if ($('btn-blocks-contacts')) $('btn-blocks-contacts').onclick = function () { openBlockList(); };
if ($('btn-devices')) $('btn-devices').onclick = async function () {
  const gen = accountGeneration, meAcc = ME(); if (!meAcc) return;
  try {
    const r = await sb.from('user_devices').select('device_id,ua,last_at').eq('account', meAcc).order('last_at', { ascending: false }).limit(20);
    if (gen !== accountGeneration) return;
    const rows = (r && r.data) || [];
    const items = rows.map(function (x) {
      return { label: (x.device_id === devId() ? '本机 · ' : '') + String(x.ua || '未知设备').slice(0, 28) + ' · ' + (x.last_at ? fmtTime(x.last_at) : ''), fn: null };
    });
    if (!items.length) items.push({ label: '还没有记录', fn: null });
    items.push({ label: '退出其他设备', danger: true, fn: function () { kickOthers(); } });
    items.push({ label: '关闭', fn: null });
    openActs('登录设备（' + rows.length + '）', items);
  } catch (e) { toast('读取设备失败'); }
};
try {
  const _sa = (window.matchMedia && (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: minimal-ui)').matches)) || navigator.standalone;
  if (_sa && $('btn-install')) $('btn-install').style.display = 'none';
} catch (e) {}
$('btn-edit-profile').onclick = function () {
  openActs('编辑个人信息', [
    { label: '修改头像', fn: function () { $('avatar-input').click(); } },
    { label: '修改个人页封面', fn: function () { const i = $('cover-input'); i.value = ''; i.click(); } },
    { label: '修改昵称', fn: function () { editNick(); } },
    { label: '修改个性签名', fn: function () { editSign(); } },
    { label: '修改密码', fn: function () { editPass(); } },
    { label: '取消', fn: null }
  ]);
};
$('btn-copy-id').onclick = function (e) { e.stopPropagation(); const id = ME(); if (id) copyText(id); };
$('btn-cache').onclick = function () {
  const uid = S.uid, generation = accountGeneration;
  if (!uid) return;
  openActs('清理本机消息缓存？\n这台设备下次打开聊天时会重新加载消息。服务器记录和待发送消息都会保留。', [
    { label: '取消', fn: null },
    { label: '清理本机消息缓存', danger: true, fn: () => { if (generation === accountGeneration) clearLocalMessageCache(uid); } }
  ]);
};
const gcl = $('grp-contacts');
if (gcl) {
  let gT = 0, gLpAt = 0;
  const gOpen = it => { gLpAt = now(); grpInfo('g:' + it.getAttribute('data-gid')); };
  gcl.addEventListener('click', e => { const it = e.target.closest('.grp-contact'); if (!it || now() - gLpAt < 700) return; const k = 'g:' + it.getAttribute('data-gid'); openConv(k, k); });
  gcl.addEventListener('contextmenu', e => { const it = e.target.closest('.grp-contact'); if (!it) return; e.preventDefault(); gOpen(it); });
  gcl.addEventListener('touchstart', e => { const it = e.target.closest('.grp-contact'); if (!it) return; clearTimeout(gT); gT = setTimeout(() => gOpen(it), 600); }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach(ev => gcl.addEventListener(ev, () => clearTimeout(gT), { passive: true }));
}
$('btn-copylog').onclick = () => copyText($('diag').textContent + '\n\n' + LOG.join('\n'));
  $('btn-notify').onclick = () => {
    const b = $('notify-box'), trigger = $('btn-notify');
    const open = b.style.display !== 'block';
    b.style.display = open ? 'block' : 'none';
    trigger.setAttribute('aria-expanded', String(open));
    if (!open) return;
    paintPush();
    if (S.v8 !== true && !(isNativeNotifShell())) checkSchema(true).then(paintPush);
    requestAnimationFrame(() => { if (b.style.display === 'block') trigger.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'auto' }); });
  };
  $('nt-on').onclick = pushEnableClick;
  $('nt-off').onclick = () => pushDisable();
  $('nt-pv').onclick = pushTogglePreview;
  $('nt-test').onclick = async () => {
    if (isNativeNotifShell()) {
      const _me = ME();
      if (!_me) { toast('请先登录'); return; }
      Promise.resolve(window.__chatterNativeApi.notifyLocal({
        accountHash: String(_me),
        convId: 'm:' + String(_me),
        title: 'Chatter 通知检测',
        body: '安卓原生本地提醒工作正常',
        hidePreview: false
      })).then(r => toast(r && r.posted === true ? '已发出安卓原生本地测试通知' : '测试通知未发出，请检查系统通知权限或渠道开关')).catch(() => toast('测试通知发送失败'));
      return;
    }
     const j = await firePush('test'); toast(j && j.sent ? '测试通知已发出，几秒内会弹出来（先切到桌面看效果）' : j && j.skip === 'dup' ? '刚发过，10 秒后再试' : j && j.skip === 'nosub' ? '这台手机的登记丢了，请关闭通知再重新开启' : j && j.codes ? '推送服务没接受（回应 ' + j.codes.join('、') + '），请关闭通知再重新开启' : NO_FN); };
  paintPush();
  /* 顶部横幅：点一下打开，往上划收起 */
  const nb = $('nbar'); let nbY = null;
  nb.addEventListener('click', () => { const o = nbCur; hideNBar(); if (o && o.go) o.go(); });
  nb.addEventListener('touchstart', e => { nbY = e.touches[0].clientY; clearTimeout(nbT); }, { passive: true });
  nb.addEventListener('touchmove', e => { if (nbY != null && e.touches[0].clientY - nbY < -18) { nbY = null; hideNBar(); } }, { passive: true });
  nb.addEventListener('touchend', () => { if (nbY != null && nbCur) nbT = setTimeout(hideNBar, 3000); nbY = null; }, { passive: true });
  $('btn-logout').onclick = () => {
    let pend = 0;
    for (const m of S.out.values()) if (m && (m._st === 'sending' || m._st === 'failed')) pend++;
    const tip = pend
      ? '退出登录？\n当前还有 ' + pend + ' 条未发送的消息/附件，会按当前账号安全保留，重新登录后可继续发送；其余可再生消息缓存将被清理。'
      : '退出登录？\n会清掉这台手机上的可再生消息缓存，服务器记录以及草稿、收藏和本地设置都会保留。';
    openActs(tip, [
      { label: '退出登录', danger: true, fn: function () { logout(); } },
      { label: '取消', fn: null }
    ]);
  };

  /* 页面回到前台：立刻校对 */
  let lastWakeAt = 0;
  const WAKE_COOLDOWN_MS = 1500;
  const wake = () => {
    if (document.hidden || !sb || !S.me) return;
    const tNow = now();
    if (tNow - lastWakeAt < WAKE_COOLDOWN_MS) return;   // 合并 visibilitychange / focus / online 连续触发，防止前台恢复请求风暴
    lastWakeAt = tNow;
    const gen = accountGeneration;
    if (navigator.onLine !== false && bootConnState === 'offline') setBootConnState('connecting');
    if (!S.rt.db || !S.rt.user) startRealtime();
    resyncSoon(); retryFailed(true);
    grpLoad(true); grpPoll().catch(() => {});
    setTimeout(() => {
      if (gen !== accountGeneration || document.hidden || !sb || !S.me) return;
      grpInvitesLoad(true);
      momentNotifyCheck();
      if (S.v8 !== true) checkSchema();
    }, 650);
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) { flushDrafts(); if (S.conv && readT[S.conv]) { clearTimeout(readT[S.conv].timer); delete readT[S.conv]; } recAbort(); flushPush(); if (!S.call && S.me) { restRpc('heartbeat', { p_online: false }); announcePresence(false, true); } } else { try { verCheck('fg'); } catch (e) {} try { if (now() - kickAt > 20000) checkKick(); } catch (e) {} heartbeat(true).then(() => announcePresence(true)); if (S.me && sb && !S.noSigDb) pollSignals().catch(() => {}); lastSigPoll = 0; lastMsgPoll = 0; fbKick(); stopFlash(); wake(); if (S.call) wakeOn(); if (S.conv) { setAtMe(S.conv, false); clearChatNotes(S.conv); markReadSoon(S.conv); sendReadAck(S.conv, true); } } });
  window.addEventListener('pagehide', () => { flushDrafts(); flushPush(); if (GC.on && GC.cid) restRpc('group_call_leave', { p_cid: GC.cid }); if (S.me && !S.call) { restRpc('heartbeat', { p_online: false }); announcePresence(false, true); } });
  window.addEventListener('online', wake); window.addEventListener('focus', () => { wake(); if (S.conv && readingChat(S.conv)) { setAtMe(S.conv, false); markReadSoon(S.conv); } });
}

/* ================= 自动更新 =================
   iPhone 桌面 App 切到后台不会真正关掉，再打开还是旧页面，拿不到新版。
   回到前台时（最多 10 分钟一次）问一下线上页面的版本号：没变服务器只回一个很小的“没改过”；
   有新版就先把新页面存进手机，刚打开、没在通话/录音/打字/发送时直接换上，否则等下次打开再换。 */
const APP_V = (function () { try { const el = document.querySelector('script[src*="app.js?v="]'); const m = el && /[?&]v=([\w.-]+)/.exec(el.getAttribute('src')); if (m && m[1]) return m[1]; const mf = document.getElementById('ch-manifest'); if (mf) { const j = JSON.parse(mf.textContent || '{}'); if (j && j.v) return String(j.v); } return ''; } catch (e) { return ''; } })();
const verNewer = (a, b) => !!a && !!b && a.localeCompare(b, 'en', { numeric: true }) > 0;   // a 比 b 新（d10 也比 d9 新）
let verAt = 0, verBusy = false, verFg = 0, verPend = '', verGoTimer = 0;
function isElVisible(el) {
  if (!el || el.hidden || el.isConnected === false) return false;
  if (typeof el.offsetParent !== 'undefined' && el.offsetParent === null) {
    const cs = (typeof window !== 'undefined' && window.getComputedStyle) ? window.getComputedStyle(el) : null;
    if (!cs || cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') return false;
  }
  let cur = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur.hidden) return false;
    if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) return false;
    if (cur.classList) {
      if (cur.classList.contains('view') && !cur.classList.contains('active')) return false;
      if (cur.classList.contains('sheet') && !cur.classList.contains('active')) return false;
      if (cur.id === 'chat-search' && !cur.classList.contains('active')) return false;
    }
    cur = cur.parentElement;
  }
  return true;
}
function verBusyReasons() {   // 返回当前正在进行的所有交互/任务原因集合（按不可中断 crit:* 与可安全保存状态分级）
  const r = new Set();
  const safeCheck = (tag, fn) => { try { fn(); } catch (e) { try { logErr('verBusy:' + tag, e); } catch (x) {} } };
  safeCheck('call', () => { if (S.call || GC.on) r.add('crit:call'); });
  safeCheck('rec', () => { if (rec && rec.state !== 'idle') r.add('crit:rec'); });
  safeCheck('export', () => { if (exporting) r.add('crit:export'); });
  safeCheck('formPending', () => { if (formPending > 0) r.add('crit:formPending'); });
  safeCheck('async', () => { if (criticalAsyncCount > 0) r.add('crit:async'); });
  safeCheck('formLock', () => {
    const fs = $('form-sheet');
    if (fs && (typeof isElVisible !== 'function' || isElVisible(fs)) && (fs.dataset?.locked === '1' || $('fs-ok')?.disabled)) r.add('crit:formLock');
  });
  safeCheck('out', () => {
    for (const m of S.out.values()) {
      if (m._st === 'sending' && m._blob) r.add('crit:uploading');
      else if (m._blob && !m._fatal && (m._savingFile || m._fileSaveFailed || (m._filePending && !m._fileSaved))) r.add('crit:fileUnsaved');
      else if (m._st === 'sending') r.add('out:sending');
      else if (m._st === 'failed') r.add('out:failed');
    }
  });
  safeCheck('ui', () => {
    if (selMode || document.body.classList.contains('multi')) r.add('multi');
    if (audioEl && !audioEl.paused) r.add('audio');
    if (navPanel) r.add('nav');
    if (document.body.classList.contains('mu-open')) r.add('music:open');
    if (document.body.classList.contains('ws-open')) r.add('search:open');
    if (window.ChatterMusic) {
      if (window.ChatterMusic.isOpen && window.ChatterMusic.isOpen()) r.add('music:open');
      if (window.ChatterMusic.isBusy && window.ChatterMusic.isBusy()) r.add('music:busy');
      const mn = window.ChatterMusic.now && window.ChatterMusic.now();
      if (mn && (mn.playing || mn.waiting)) r.add('music:play');
    }
    if (window.ChatterSearch && window.ChatterSearch.isOpen && window.ChatterSearch.isOpen()) r.add('search:open');
    if (IPV.resolve || IE.resolve || VPV.resolve || VPV.busy || saving2) r.add('media:edit');
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable) && isElVisible(ae)) r.add('focus:' + (ae.id || ae.tagName));
    for (const id of ['chat-input', 'moment-text', 'cs-input', 'search-input', 'login-acc', 'login-pass', 'reg-acc', 'reg-pass', 'reg-name']) {
      const el = $(id); if (el && typeof el.value === 'string' && el.value.trim() && isElVisible(el)) r.add('input:' + id);
    }
    const ovSel = '.sheet.active, .sheet-bd.active, #priv-veil.on, #lightbox.open, #lightbox.active, #cm-video-modal.active, #text-zoom.active, #space-view.active, #listen-view.active, #chat-media.active, #chat-search.active, #msg-menu.active, #msg-menu-backdrop.active, #emoji-panel.active, #multi-bar.active, #reply-bar.active, #record-overlay.active, #call-ui.active, #incoming-ui.active, #gc-ui.active, #a2hs';
    const ovs = document.querySelectorAll ? document.querySelectorAll(ovSel) : [];
    for (let oi = 0; oi < ovs.length; oi++) { const el = ovs[oi]; if (el && el.id === 'a2hs' && typeof isElVisible === 'function' && !isElVisible(el)) continue; r.add('ov:' + (el.id || el.className || ('idx' + oi))); }
    if (!ovs.length && document.querySelector && document.querySelector(ovSel)) r.add('ov:active');
    if (window.ChatterListen && window.ChatterListen.isActive()) r.add('listen:active');
    const vids = document.querySelectorAll('video');
    for (let vi = 0; vi < vids.length; vi++) if (!vids[vi].paused && !vids[vi].ended) r.add('video:play');
  });
  return r;
}
function verCritReasons(set) {
  const out = [];
  (set || verBusyReasons()).forEach(x => { if (String(x).indexOf('crit:') === 0) out.push(x); });
  return out;
}
function verReasonLabel(reason) {
  const map = {
    'crit:call': '正在通话中，挂断后可更新',
    'crit:rec': '正在录音，结束后可更新',
    'crit:export': '正在导出聊天记录，完成后可更新',
    'crit:uploading': '有图片或文件正在上传，完成后可更新',
    'crit:fileUnsaved': '待发送的图片或文件尚未保存到本机，请稍候再更新',
    'crit:formPending': '当前有表单正在提交，请稍候再点更新',
    'crit:formLock': '当前有表单正在处理中，请稍候再点更新',
    'crit:async': '正在保存重要数据，请稍候几秒再更新',
    'out:sending': '有消息正在发送中，发送完成后可更新'
  };
  if (map[reason]) return map[reason];
  if (String(reason || '').indexOf('input:') === 0) return '输入框还有未发送内容，已为您保留草稿';
  return '暂时无法更新（原因：' + String(reason || '未知状态') + '），稍后可重试';
}
let verBarDismissedV = '', verResumeT = 0, verStagedV = '', verLastErr = '';
const UPD_NOTES = [
  {
    v: '20261213i',
    date: '2026-12-13',
    focus: '修复多标签草稿互相覆盖、撤回清理云端原文件、群聊未读与通话取消释放摄像头',
    added: [],
    improved: [
      '撤回图片、语音、视频或文件时，会同步请求删除云端原文件（含缩略图/封面）并明确提示旧公开链接缓存说明',
      '视频或群语音通话在权限弹窗期间点挂断时，立即释放迟到获得的摄像头/麦克风，不再发迟到来电或误记未接',
      '清理无用的旧主题轮换死代码'
    ],
    fixed: [
      '修复多标签页打开同一聊天时，未打字的标签页关闭或切换会话会清空另一页草稿的问题',
      '修复窗口未聚焦或向上翻看旧消息时，新收到的单聊/群聊消息被直接标成已读的问题',
      '修复群聊实时通道波动期间，轮询补拉漏掉成员撤回状态的问题',
      '修复多标签页从一端退出登录后，另一端隐藏界面残留旧列表/输入框内容与本地草稿的问题',
      '修复新账号注册首登若档案暂未就绪时跳过自动补建档案的边界问题'
    ]
  },
  {
    v: '20261213h',
    date: '2026-12-13',
    focus: '提升小字号清晰度、主题选择交互与注册登录提示',
    added: [],
    improved: [
      '全站 11px 辅助小字（时间、可见范围、标签、版本号等）统一提升至 12px，手机端阅读更轻松',
      '“我”页面的外观主题按钮改为弹出明确的三项选择菜单（跟随系统 / 浅色 / 深色），与右侧箭头交互一致',
      '注册页输入已有账号和正确密码直接登录时，弹出明确提示告知已为你登录'
    ],
    fixed: [
      '清理隐藏的无效“搜索聊天记录”冗余按钮与空事件绑定'
    ]
  },
  {
    v: '20261213g',
    date: '2026-12-13',
    focus: '修复自聊无效请求、账号表单提示与手机端触控手感等细节问题',
    added: [],
    improved: [
      '手机端聊天输入栏和顶部小按钮在不改变外观的前提下扩大隐形点击热区并增加轻按反馈，单手更好点',
      '启动依赖库优先加载本站自带文件并移除失效外部源，减少控制台报错与多余请求',
      '找回密码、恢复码与注销账号入口不再因弱网探测失败而隐藏，随时可见并在需要时给出明确提示',
      '“我的备忘”列表预览文案与输入框提示区分开，未打开会话时列表不再误显高亮'
    ],
    fixed: [
      '修复在“我的备忘”打字时向自己发送正在输入信号导致接口报错的问题',
      '修复登录与注册表单错误提示不统一，以及重新输入后旧错误提示不自动清除的问题'
    ]
  },
  {
    v: '20261213f',
    date: '2026-12-13',
    focus: '全面减负与长时稳定优化：更省内存、省流量、开屏更快、后台更省电',
    added: [],
    improved: [
      '动态视频改为点击播放再加载、好友封面不再后台批量预下，大幅减少无谓流量与内存占用',
      '本地音乐库升级为列表与音频分离存储，打开音乐页不再把整首歌一口气读进内存',
      '聊天长记录、头像和资料缓存增加自动封顶与回底裁剪，久聊翻页更流畅',
      '启动与更新脚本加载更快，合并重复实时连接并降低后台静默轮询频率，更省电省流量'
    ],
    fixed: [
      '修复本地缓存写满时可能影响草稿与撤回记录保存的问题，现会自动清理可重建缓存腾出空间',
      '修复本地数据库偶发异常后一直停用以及切账号或挂断通话后部分内存与音频上下文未及时释放的问题'
    ]
  },
  {
    v: '20261213e',
    date: '2026-12-13',
    focus: '修复左滑退出聊天误跳通讯录、电脑端毛玻璃切窗与多处原生及更新细节',
    added: [],
    improved: [
      '电脑端离开自动毛玻璃改为失焦同步覆盖，切回时平滑淡出，不再一闪而过',
      '新号上手引导文案同步为当前「联系人」与「动态」入口',
      '版本更新就绪后，点击“我”页面版本号可直接触发更新，不再重复联网检查'
    ],
    fixed: [
      '修复从消息页进入聊天后左滑退出触发双返回、误跳回通讯录的问题',
      '修复从聊天切到其他标签页时历史栈错位的问题',
      '修复弱网/冷启动超时后下拉刷新与重试按钮无效的问题',
      '修复原生壳通知权限超时误判为拒绝、冷启动丢失通知直达、横幅藏正文报错及群语音音频焦点缺失问题',
      '修复切账号时群扫描水位未清空，以及更新弹窗遇阻塞时状态条误恢复为就绪的问题'
    ]
  },
  {
    v: '20261213d',
    date: '2026-12-13',
    focus: '紧急修复会话同步提示“部分内容更新失败”的问题',
    added: [],
    improved: ['加固超时封装，兼容函数与异步请求对象，避免再次引发同步异常'],
    fixed: ['修复 20261213b/c 中 bootstrap() 调用超时封装传参错误导致手机端和电脑端均无法拉取最新会话的问题']
  },
  {
    v: '20261213c',
    date: '2026-12-13',
    focus: '修复启动白屏卡顿、群消息通知漏推与多处界面体验细节',
    added: ['启动数据拉取超时保护与自动快重试（超时可一键重试，不再干等）', '消息、联系人、朋友圈加载中明确提示且不阻挡导航切换'],
    improved: ['深浅主题切换首次点击立即生效', '空搜索点击提示输入账号或昵称，移动端底部弹层留足安全边距', '顶部标题栏补齐分隔线与留白，设置页滚动不再被顶栏切边'],
    fixed: ['修复新注册或刷新进主界面大面积空白、长时间无法点击的问题', '修复消息页有“我的备忘”时仍同时显示“暂无会话”的问题', '修复删除动态提示条遮挡“朋友圈”标题的问题', '修复群消息按人推送去重与免打扰隔离，避免一人免打扰影响全群通知']
  },
  {
    v: '20261212c',
    date: '2026-12-12',
    focus: '原生客户端桥接与外观设置补齐',
    added: ['iOS / Android 壳版原生通知与通话后台保活桥接'],
    improved: ['恢复对方自定义气泡色与“消息收藏”入口文案'],
    fixed: ['修复壳版前后台切换通知与通话音频中断问题']
  },
  {
    v: '20261211a',
    date: '2026-12-11',
    focus: '修复旧版本更新卡顿与登录页清晰度，升级前自动保护草稿与待发消息',
    added: ['首页持久更新条与更新详情弹窗（支持展开版本历史）', '异常旧更新锁超时 10 分钟自动恢复机制'],
    improved: ['保留原版紫罗兰-珊瑚粉流光登录页，提升浅/深色文字对比度', '手动点击“立即更新”不再被普通界面焦点或弹窗误拦截'],
    fixed: ['修复旧版本点击更新后反复提示“有新的操作”无法完成刷新的问题', '修复多标签与弱网场景下预存校验失败后的安全重试路径']
  },
  {
    v: '20261209f',
    date: '2026-12-09',
    focus: 'iPhone PWA 顶栏清晰度与发表幂等保护',
    added: ['朋友圈发表幂等保护与迟到上传自动清理'],
    improved: ['移除 iPhone PWA 顶栏异常模糊'],
    fixed: ['修复登录表单异常重试与视频封面并发切换']
  }
];
function renderUpdModal(v, stateText, blockReason) {
  const modal = $('upd-modal');
  if (!modal) return;
  const targetV = v || verPend || verStagedV || APP_V || '';
  const isReady = !!(targetV && verStagedV === targetV);
  const hasNewer = !!(targetV && APP_V && verNewer(targetV, APP_V));
  const curEl = $('upd-m-cur'), newEl = $('upd-m-new'), stEl = $('upd-m-status'), goBtn = $('upd-m-go'), laterBtn = $('upd-m-later'), closeBtn = $('upd-m-close'), histBtn = $('upd-m-hist-btn'), histBox = $('upd-m-hist'), notesBox = $('upd-m-notes');
  if (curEl) curEl.textContent = APP_V || '未知';
  if (newEl) newEl.textContent = hasNewer ? targetV : (APP_V || '最新');
  if (stEl) {
    let msg = stateText || '';
    if (!msg) {
      if (blockReason) msg = verReasonLabel(blockReason);
      else if (verLastErr) msg = verLastErr;
      else if (hasNewer && isReady) msg = '新版本资源已校验就绪，草稿与待发队列已受保护，可立即切换。';
      else if (hasNewer) msg = '正在校验并预存新版本资源，旧版本可继续安全使用…';
      else msg = '当前已是最新版本（' + (APP_V || '?') + '）。';
    }
    stEl.textContent = msg;
    stEl.className = 'upd-m-status' + (blockReason || verLastErr ? ' is-warn' : (hasNewer && isReady ? ' is-ready' : ''));
  }
  if (notesBox) {
    const curNote = UPD_NOTES[0];
    const mkList = (title, arr) => arr && arr.length ? ('<div class="upd-m-sec"><b>' + title + '</b><ul>' + arr.map(x => '<li>' + x + '</li>').join('') + '</ul></div>') : '';
    notesBox.innerHTML = '<div class="upd-m-focus">' + curNote.focus + '</div>' + mkList('新增功能', curNote.added) + mkList('体验优化', curNote.improved) + mkList('问题修复', curNote.fixed);
  }
  if (histBox) {
    histBox.innerHTML = UPD_NOTES.slice(1).map(n => '<div class="upd-m-hitem"><b>' + n.v + ' · ' + n.date + '</b><p>' + n.focus + '</p></div>').join('');
  }
  if (histBtn && histBox) {
    histBtn.onclick = () => {
      const open = histBox.hidden;
      histBox.hidden = !open;
      histBtn.textContent = open ? '收起版本历史' : '展开版本历史';
    };
  }
  if (goBtn) {
    if (hasNewer && isReady) {
      goBtn.textContent = '立即更新（自动保存草稿）';
      goBtn.onclick = () => verGo(targetV, true, true);
    } else if (hasNewer) {
      goBtn.textContent = '重试准备并更新';
      goBtn.onclick = () => verCheck('manual');
    } else {
      goBtn.textContent = '重新检查更新';
      goBtn.onclick = () => verCheck('manual');
    }
  }
  const hide = () => { modal.hidden = true; };
  if (laterBtn) laterBtn.onclick = () => { hide(); if (hasNewer) verScheduleResume(); };
  if (closeBtn) closeBtn.onclick = hide;
  modal.onclick = e => { if (e.target === modal) hide(); };
}
function openUpdModal(v, stateText, blockReason) {
  const modal = $('upd-modal');
  if (!modal) return;
  renderUpdModal(v, stateText, blockReason);
  modal.hidden = false;
}
function showUpdBar(v, ready) {
  if (!v) return;
  const isReady = ready === true || (ready === undefined && verStagedV === v);
  if (ready === true) { verStagedV = v; verLastErr = ''; }
  const verEl = $('app-ver');
  if (verEl) {
    verEl.textContent = isReady ? ('发现新版本（' + v + '）· 点这里立即更新') : ('发现新版本（' + v + '）· 点这里检查更新');
    verEl.onclick = () => { if (verStagedV === v) verGo(v, true, true); else verCheck('manual'); };
  }
  const modal = $('upd-modal');
  if (modal && !modal.hidden) renderUpdModal(v);
  const bar = $('upd-bar');
  if (!bar || verBarDismissedV === v) return;
  const txt = $('upd-bar-txt');
  if (txt) txt.textContent = isReady ? ('发现新版本（' + v + '）') : ('发现新版本（' + v + '），正在准备…');
  bar.hidden = false;
  const detBtn = $('upd-bar-det');
  if (detBtn) detBtn.onclick = () => openUpdModal(v);
  const goBtn = $('upd-bar-go');
  if (goBtn) {
    goBtn.textContent = isReady ? '立即更新' : '检查并更新';
    goBtn.onclick = () => { if (verStagedV === v) verGo(v, true, true); else verCheck('manual'); };
  }
  const clBtn = $('upd-bar-close');
  if (clBtn) clBtn.onclick = () => { verBarDismissedV = v; bar.hidden = true; };
}
function verScheduleResume() {
  if (verResumeT || !verPend) return;
  verResumeT = setInterval(() => {
    if (!verPend) { clearInterval(verResumeT); verResumeT = 0; return; }
    if (document.hidden) return;
    const cur = verBusyReasons();
    if (!verCritReasons(cur).length) {
      showUpdBar(verPend);
      if (cur.size === 0 && now() - verFg < 12000) {
        clearInterval(verResumeT); verResumeT = 0;
        verGo(verPend, false, false);
      }
    }
  }, 15000);
}
function verSafe() { return verBusyReasons().size === 0; }
function verGo(v, manual, forceNow) {
  const t = LS.get('ch2updTry', null) || {};
  const n = t.v === v && now() - (t.at || 0) < 600e3 ? (t.n || 0) : 0;
  if (n >= 2 && !manual) return false;   // 换了两次还是旧的（多半是网络那头还没更新）：先不折腾，过一小时再试
  if (verGoTimer) { clearTimeout(verGoTimer); verGoTimer = 0; }
  const critsOf = s => { const a = []; s.forEach(x => { if (String(x).indexOf('crit:') === 0) a.push(x); }); return a; };
  const labelOf = r => (typeof verReasonLabel === 'function' ? verReasonLabel(r) : ('暂时无法更新（原因：' + r + '）'));
  const baseline = forceNow ? verBusyReasons() : new Set();
  const initialCrits = critsOf(baseline);
  if (manual && forceNow && initialCrits.length) {
    verPend = v;
    if (typeof showUpdBar === 'function') showUpdBar(v);
    if (typeof verScheduleResume === 'function') verScheduleResume();
    const m = $('upd-modal');
    if (m && !m.hidden) renderUpdModal(v, '', initialCrits[0]);
    toast(labelOf(initialCrits[0]));
    return false;
  }
  let tab = ''; try { const b = document.querySelector('.app-nav button.active'); tab = (b && b.dataset.tab) || ''; } catch (e) {}
  LS.set('ch2updTry', { v: v, n: n + 1, at: now(), from: APP_V, tab: tab, manual: !!manual });   // 记下在哪一页，换完回到这一页
  const url = location.pathname + '?v=' + Date.now() + verHash();
  toast('发现新版本（' + v + '），正在更新…');
  verGoTimer = setTimeout(function () {
    verGoTimer = 0;
    const cur = verBusyReasons();
    const crits = critsOf(cur);
    let blockReason = '';
    if (!manual && document.hidden) blockReason = 'hidden';
    else if (crits.length) blockReason = crits[0];
    else if (!(manual && forceNow)) {
      for (const reason of cur) {
        if (!baseline.has(reason)) { blockReason = reason; break; }
      }
    }
    if (blockReason) {
      LS.set('ch2updTry', t); verPend = v;
      if (typeof showUpdBar === 'function') showUpdBar(v);
      if (typeof verScheduleResume === 'function') verScheduleResume();
      if (manual) { toast(labelOf(blockReason)); const m = $('upd-modal'); if (m && !m.hidden) renderUpdModal(v, '', blockReason); }
      return;
    }
    let draftOk = true, outOk = true, hasUnsavedBlob = false;
    try { if (typeof flushDrafts === 'function' && flushDrafts() === false) draftOk = false; } catch (e) { draftOk = false; }
    try { if (typeof saveOutQueue === 'function' && saveOutQueue() === false) outOk = false; } catch (e) { outOk = false; }
    try {
      if (typeof S !== 'undefined' && S && S.out && typeof S.out.values === 'function') {
        for (const m of S.out.values()) {
          if (m && m._blob && !m._fatal && !m._fileSaved) { hasUnsavedBlob = true; break; }
        }
      }
    } catch (e) {}
    if (!draftOk || !outOk || hasUnsavedBlob) {
      LS.set('ch2updTry', t); verPend = v;
      if (typeof showUpdBar === 'function') showUpdBar(v);
      if (typeof verScheduleResume === 'function') verScheduleResume();
      const storageErr = !draftOk ? '草稿未能安全保存到本机（存储受限），已取消本次刷新以防内容丢失' : !outOk ? '待发送队列写入本机失败（存储空间不足），已取消本次刷新以防消息丢失' : '待发送的图片或文件尚未保存到本机，已取消本次刷新以防附件丢失';
      const m = $('upd-modal');
      if (m && !m.hidden) renderUpdModal(v, storageErr);
      toast(storageErr);
      return;
    }
    location.replace(url);
  }, 800);
  return true;
}
var verLink = { h: '', at: 0 };   // 刚点过的通知/链接（换新版后接着打开它）
function verHash() {   // 换新版后回到原来的地方：刚点的通知、或者正开着的聊天
  try {
    if (verLink.h && now() - verLink.at < 8000) return verLink.h;
    if (S.conv && isGroupKey(S.conv)) return '#g=' + S.conv.slice(2);
    if (S.conv && S.peer && /^[a-z0-9_-]{1,40}$/.test(S.peer)) return '#c=' + S.peer;
  } catch (e) {}
  return '';
}
async function stageHtmlUpdate(html, baseHref, keys) {
  // 优先委托 Service Worker 执行同一套原子化 HTML+依赖落盘与引用安全清理；
  // 区分“SW 明确返回失败（资源未就绪）”与“旧版 SW 无响应/通道异常（回落页面侧原子兜底）”
  try {
    const ctl = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (ctl && typeof MessageChannel === 'function') {
      const status = await new Promise(resolve => {
        const ch = new MessageChannel();
        let settled = false, acked = false;
        const done = s => { if (settled) return; settled = true; clearTimeout(ackTm); clearTimeout(tm); try { ch.port1.close(); } catch (e) {} resolve(s); };
        const ackTm = setTimeout(() => { if (!acked) done('unsupported'); }, 1500);
        const tm = setTimeout(() => done(acked ? 'fail' : 'unsupported'), 45000);
        ch.port1.onmessage = e => {
          const d = e && e.data;
          if (d && d.ack) { acked = true; clearTimeout(ackTm); return; }
          done(d && d.ok ? 'ok' : 'fail');
        };
        try { ctl.postMessage({ t: 'stage-html', html, baseHref, keys }, [ch.port2]); } catch (e) { done('unsupported'); }
      });
      if (status === 'ok') return true;
      if (status === 'fail') return false;
    }
  } catch (e) {}
  // 无激活 SW 控制器时的同等原子化兜底：共享事务锁串行执行 + 清单 SHA-256 验真 + 提交前二次防倒退复查
  const runFallback = async () => {
    try {
      if (!window.caches) return false;
      const c = await caches.open('chatter-shell-v1');
      const verOf = s => { const mm = /(?:app|navigation)\.js\?v=([\w.-]+)/i.exec(String(s || '')); return mm ? mm[1] : ''; };
      const nextV = verOf(html);
      const isDowngrade = async () => {
        if (!nextV || !keys || !keys[0]) return false;
        try {
          const prev = await c.match(keys[0]);
          if (!prev) return false;
          const prevV = verOf(await prev.clone().text());
          return !!(prevV && verNewer(prevV, nextV));
        } catch (e) { return false; }
      };
      if (await isDowngrade()) return false;
      const reqs = new Map();
      const re = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"']+[?&]v=[^"']+)["']/ig;
      let rm;
      while ((rm = re.exec(String(html || ''))) !== null) {
        try {
          const au = new URL(rm[1], baseHref);
          if (au.origin === location.origin && !au.searchParams.has('retry')) reqs.set(au.href, '');
        } catch (e) {}
      }
      try {
        const mfm = /<script\b[^>]*id=["']ch-manifest["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
        if (mfm) {
          const mf = JSON.parse(mfm[1]);
          if (mf && mf.v && mf.files && typeof mf.files === 'object') {
            const scBase = new URL('./', baseHref).href;
            for (const [rel, hash] of Object.entries(mf.files)) {
              if (typeof rel !== 'string' || typeof hash !== 'string') continue;
              const suffix = rel === 'vendor/supabase-2.45.4.js' ? '' : ('?v=' + encodeURIComponent(mf.v));
              const u = new URL(rel + suffix, scBase);
              if (u.origin === location.origin) reqs.set(u.href, hash);
            }
          }
        }
      } catch (e) {}
      const hashOf = async res => {
        try {
          if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.subtle.digest) return '';
          const buf = typeof res.arrayBuffer === 'function' ? await res.clone().arrayBuffer() : new TextEncoder().encode(await res.clone().text()).buffer;
          const d = await crypto.subtle.digest('SHA-256', buf);
          return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
        } catch (e) { return ''; }
      };
      const validAsset = async (href, res, expectedHash) => {
        try {
          if (!res || !res.ok) return false;
          const act = (res.headers && res.headers.get('content-type')) || '';
          const ap = new URL(href).pathname;
          if (ap.endsWith('.js')) {
            if (!/javascript|ecmascript/i.test(act)) return false;
            const b = await res.clone().text();
            if (!b || !b.trim() || /^\s*</.test(b)) return false;
          } else if (ap.endsWith('.css')) {
            if (!/text\/css/i.test(act)) return false;
            const b = await res.clone().text();
            if (!b || !b.trim() || /^\s*<(?:!doctype|html|head|body)/i.test(b)) return false;
          } else if (ap.endsWith('.html')) {
            if (!/text\/html/i.test(act)) return false;
            const b = await res.clone().text();
            if (!b || !/<\/html>\s*$/i.test(b)) return false;
          }
          if (expectedHash) {
            const actual = await hashOf(res);
            if (!actual || actual !== expectedHash) return false;
          }
          return true;
        } catch (e) { return false; }
      };
      // 与 SW 主路径保持完全一致：队列化递归下载并校验子页面（navigation.html）的带版本号依赖（如 vendor/leaflet/*）
      const queue = Array.from(reqs.entries());
      const visited = new Set(reqs.keys());
      let fbFailed = false;
      const fbWorker = async () => {
        while (!fbFailed && queue.length) {
          const item = queue.shift();
          if (!item) break;
          const [href, expectedHash] = item;
          let assetRes = await c.match(href);
          if (!(assetRes && await validAsset(href, assetRes, expectedHash))) {
            if (assetRes) { try { await c.delete(href); } catch (e) {} }
            let okRes = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              const ac = typeof AbortController === 'function' ? new AbortController() : null;
              let tm = 0;
              try {
                if (ac) tm = setTimeout(() => { try { ac.abort(); } catch (e) {} }, 15000);
                const ar = await fetch(href, { cache: 'no-cache', credentials: 'same-origin', signal: ac ? ac.signal : undefined });
                if (await validAsset(href, ar, expectedHash)) { okRes = ar; break; }
              } catch (e) {}
              finally { if (tm) clearTimeout(tm); }
            }
            if (!okRes) { fbFailed = true; return; }
            await c.put(href, okRes.clone());
            assetRes = okRes;
          }
          try {
            if (new URL(href).pathname.endsWith('.html')) {
              const subHtml = await assetRes.clone().text();
              const subRe = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"']+[?&]v=[^"']+)["']/ig;
              let sm;
              while ((sm = subRe.exec(subHtml)) !== null) {
                try {
                  const su = new URL(sm[1], href);
                  if (su.origin === location.origin && !su.searchParams.has('retry') && !visited.has(su.href)) {
                    visited.add(su.href); queue.push([su.href, '']);
                  }
                } catch (e) {}
              }
            }
          } catch (e) {}
        }
      };
      const fbWorkers = [];
      const fbConc = Math.min(4, Math.max(1, queue.length));
      for (let wi = 0; wi < fbConc; wi++) fbWorkers.push(fbWorker());
      await Promise.all(fbWorkers);
      if (fbFailed) return false;
      // 落盘前在事务锁内再次核查版本，并在升级前留存上一份稳定回退快照（与 SW 保持一致）
      if (await isDowngrade()) return false;
      try {
        if (keys && keys[0] && nextV) {
          const prev = await c.match(keys[0]);
          if (prev) {
            const prevHtml = await prev.clone().text();
            const prevV = verOf(prevHtml);
            if (prevV && verNewer(nextV, prevV) && /<\/html>\s*$/i.test(prevHtml)) {
              // 仅当上一版本核心脚本在缓存中且有效时才写入 .chatter-prev/，绝不用坏快照覆盖健康回退快照
              const scBase = new URL('./', baseHref).href;
              const prevAppUrl = new URL('app.js?v=' + encodeURIComponent(prevV), scBase).href;
              const prevAppHit = await c.match(prevAppUrl);
              if (prevAppHit && await validAsset(prevAppUrl, prevAppHit, '')) {
                const pk = new URL('.chatter-prev/' + encodeURIComponent(new URL(keys[0], scBase).pathname) + '.html', scBase).href;
                await c.put(pk, prev.clone());
              }
            }
          }
        }
      } catch (e) {}
      const hdr = { headers: { 'content-type': 'text/html; charset=utf-8' } };
      for (const k of keys) await c.put(k, new Response(html, hdr));
      try {
        const sc = new URL('./', baseHref).href;
        if (keys.includes(sc) && !keys.includes(sc + 'index.html')) await c.delete(sc + 'index.html');
      } catch (e) {}
      return true;
    } catch (e) { return false; }
  };
  const execLocked = () => (navigator.locks && typeof navigator.locks.request === 'function')
    ? navigator.locks.request('chatter-shell-commit', runFallback)
    : runFallback();
  const prevQ = stageHtmlUpdate._q || Promise.resolve();
  const nextQ = prevQ.then(execLocked, execLocked);
  stageHtmlUpdate._q = nextQ.then(() => {}, () => {});
  return nextQ;
}
async function verCheck(why) {
  const manual = why === 'manual';
  if (verBusy && manual) { toast('正在检查更新，请稍等几秒'); return; }
  if (!APP_V || verBusy || (window.__TEST__ && !window.__verTest)) return;
  if (why === 'fg') verFg = now();
  if (verPend && !manual) {   // 上次已经发现新版并存好了：这次一打开就换（稍等一下，点通知进来的话先收到要打开哪个聊天）
    if (why === 'fg') setTimeout(() => { if (!document.hidden && verSafe()) verGo(verPend); }, 700);
    return;
  }
  if (!manual && now() - verAt < 90e3) return;
  verBusy = true; verAt = now();
  let v = '';
  try {
    let html = '';
    try {
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      const tm = ac ? setTimeout(() => ac.abort(), 10000) : 0;
      const r = await fetch(location.pathname, { cache: 'no-cache', credentials: 'same-origin', signal: ac ? ac.signal : undefined });
      clearTimeout(tm);
      if (r.ok) html = await r.text();
    } catch (e) {}
    const m = /<script[^>]+src="[^"]*app\.js\?v=([\w.-]+)"/i.exec(html) || /app\.js\?v=([\w.-]+)/.exec(html);
    if (!m || !/<\/html>\s*$/i.test(html)) { verAt = 0; if (manual) toast('检查失败：网络不好，等会儿再试'); return; }
    v = m[1];
    if (!verNewer(v, APP_V)) { if (manual) toast('已经是最新版本（' + APP_V + '）'); return; }
    showUpdBar(v, false);
    const scopeUrl = new URL('./', location.href).href;
    const staged = await stageHtmlUpdate(html, location.href, [scopeUrl]);
    if (!staged) { verAt = 0; verLastErr = '新版本资源校验或预存未完成，旧版本仍可正常使用，请稍后重试。'; if (manual) { toast('新版本资源未下载完整，请稍后重试'); openUpdModal(v, verLastErr); } return; }
  } finally {
    verBusy = false;
  }
  verPend = v;
  showUpdBar(v, true);
  const fresh = now() - verFg < 8000 && !/[?&](?!v=)\w+=/.test(location.search);   // 刚打开不久（还没开始用），网址里也没有邀请链接之类的参数
  if (manual) {
    const crits = verCritReasons();
    if (!crits.length && verSafe()) verGo(v, true, true);
    else if (crits.length) { verScheduleResume(); toast(verReasonLabel(crits[0])); openUpdModal(v, '', crits[0]); }
    else openUpdModal(v);
    return;
  }
  if (fresh && verSafe()) verGo(v);
  else verScheduleResume();
}
window.__chUpd = { v: () => APP_V, pend: () => verPend, staged: () => verStagedV, check: why => verCheck(why || 'manual'), go: (v, m, f) => verGo(v, m, f), openModal: (v, s, b) => openUpdModal(v, s, b), boot: () => verBoot(), link: h => { verLink = { h: h, at: now() }; } };   // 诊断/测试用
function verBoot() {
  let t = LS.get('ch2updTry', null);
  const lastV = LS.get('ch2lastV', '');
  if (t && (!t.at || now() - Number(t.at) > 600000)) { LS.del('ch2updTry'); t = null; }
  let told = false;
  if (t && t.v) {
    const just = now() - (t.at || 0) < 60000;   // 刚刚换版本重开的
    if (!verNewer(t.v, APP_V)) { LS.del('ch2updTry'); if (t.from !== APP_V) { told = true; setTimeout(() => toast('已更新到新版本（' + APP_V + '）'), 1200); } }
    else if (just && t.manual && t.from === APP_V) setTimeout(() => toast('新版本还在发布中，过几分钟再点一次“检查更新”'), 1200);
    if (just && t.tab && t.tab !== 'convs') setTimeout(function () {   // 回到更新前那一页（比如“我”）
      try { const b = document.querySelector('.app-nav button[data-tab="' + t.tab + '"]'); if (b && !S.conv) b.click(); } catch (e) {}
    }, 300);
  }
  // 不管新版是怎么换上的（自动换、手动点、还是彻底关掉重开），只要比上次打开的版本新，就提示一次
  if (!told && APP_V && lastV && verNewer(APP_V, lastV)) setTimeout(() => toast('已更新到新版本（' + APP_V + '）'), 1200);
  if (APP_V) LS.set('ch2lastV', APP_V);
  const el = $('app-ver');
  if (el) { el.textContent = '版本 ' + (APP_V || '?') + ' · 点这里检查更新'; el.onclick = () => verCheck('manual'); }
  try { if (APP_V && navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ t: 'client-version', v: APP_V }); } catch (e) {}
  verFg = now();
  setTimeout(() => verCheck('boot'), 2500);
}

/* ================= 启动 ================= */
function boot() {
  ready = (window.__lib || Promise.reject(new Error('依赖库加载失败'))).then(initClient);
  ready.then(() => { hideSplash(); if (/^正在/.test($('auth-msg').textContent)) msgAuth(''); }, () => {});
  window.addEventListener('pageshow', function () { try { hideSplash(); } catch (e) {} });
  setTimeout(function () { try { hideSplash(); } catch (e) {} }, 4000);   // 兜底：启动图 4 秒内必须消失（以前错放在失败分支里，正常情况下不生效）
  ready.catch(e => {
    hideSplash();
    logErr('lib', e);
    var why = (window.__libErr || []).join('；'); if (!S.me) { showAuth(); msgAuth('程序组件没下载下来（网络不好），请换个网络或稍后刷新页面再试'); LOG && LOG.push && LOG.push('lib: ' + why.slice(0, 300)); } else { convsHydrated = true; sched('list'); showBanner('当前离线，显示的是本地缓存'); }
  });
  retryImageCleanup(); bindSW(); bindUI(); bindViewport(); setupManifest();
  try {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1'))
      window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then(reg => { try { reg.update().catch(() => {}); } catch (e) {} }).catch(() => {}); });
  } catch (e) {}
  const uid = peekUid();
  if (uid) {
    const c = LS.get(ck(uid));
    if (c && c.me && (!c.uid || c.uid === uid)) {
      S.uid = uid; beginImageSession(uid); hydrate(c);
      setBootConnState(navigator.onLine === false ? 'offline' : 'connecting');
    } else {
      setBootConnState(navigator.onLine === false ? 'offline' : 'cache_unavailable');
    }
    showApp(); renderAll();            // 已登录过：直接进主界面，不闪登录页
  } else { showAuth(); msgAuth('正在准备应用，请稍候…'); requestAnimationFrame(hideSplash); }
  try { verBoot(); } catch (e) {}
  window.__chBooted = true;   // 告诉页面里的白屏保护：程序已经正常启动
}
if (window.__TEST__) window.__T = { paintMeBgPreview, applyChatFor, applySyncError, resync, ensureSelfConv, saveOutQueue, bubInkMode, openSelfMemo, renderContacts, renderMoments, refreshReads, groupMsgs: () => _groupMsgsFn && _groupMsgsFn(), bubIsLight, chatRender, chatAppend, chatReplace, onInvite, get sb() { return sb; }, clearConv, renderList, renderRequests, renderApps, msgCacheClear, menuAct: (id, k) => { menuId = id; menuAction(k); }, momentsLoad, openVisPicker, applyVis, loadRemarks, setMomentPerm, openMomentPerm, postMoment, openMomentCompose, momentVisText, showA2HS, a2hsEnv, kickOthers, checkKick, firePushRetry, toggleMute, goLink, pushSync, firePush, PUSH, togglePlay, S, onAuth, onFastRecall, loadOlder, sendImage, sendFiles, declineRequest, openConv, sendText, onFastMsg, onSig, startCall, acceptCall, endCall, recStart, recEnd, recMove, encodeWav, msgHTML, closeChat, onIncoming, upsertMsg, bcast, deliver, runSearch, toggleMomentLike, MO, addLocal, newMsg, getSb: () => sb, setSb: v => { sb = v; }, getReady: () => ready, setReady: v => { ready = v; }, getCritAsync: () => criticalAsyncCount, LOG, NSTATE, GRP, grpLoad, grpPoll, grpRow, grpCreate, grpNew, grpInfo, grpLeave, grpName, isGroupKey, grpInvitesLoad, grpInviteAccept, grpInviteDecline, grpOpenMeta, grpMembers, msgCacheGet, msgCacheSave, MSG, compressImage, TEXT_MAX, grpInvite, grpKick, rec, pickVoiceMime, exportChat, isExporting: () => exporting, openProfile, GC, gcStart, gcEnd, gcTick, gcToggleMute, gcTipPoll, loadMyCover, applyMomentCover, forceCover: () => { myCoverAt = 0; loadMyCover(); }, refreshMomentReact, momentReactHTML, momentNotifyCheck, spkLevel, gcMarkSpeaking, getAudio: () => audioEl, getPlaying: () => playingId, IE, pullRefresh, isImageFile, isVideoFile, inferMediaMime, extForMime, prepareMediaUpload, withTimeout, isInvalidCredErr, storageUploadWithTimeout, addMomentFiles, addMomentVideo, closeMomentCompose, clearMomentCover, paintMomentVideo, showUpdBar, setAvatar, setChatBg, setPersonalCover, setFriendBg, uploadGroupIcon, uploadGroupFile, sendVideo, sendDoc, sendVoice, BUB_CSS, upload, storagePathOwners };
window.addEventListener('offline', function () { setBootConnState('offline'); });window.addEventListener('online', function () { setBootConnState('online'); try { if (S.conv) pollConv(S.conv); retryBadImgs(); } catch (e) {} });
document.addEventListener('visibilitychange', function () { if (!document.hidden) { try { retryBadImgs(); updateTitle(); } catch (e) {} } });
// 表情面板：点面板外面任何地方都收起（以前只有点输入框/发送才关，点空白点不掉）
document.addEventListener('pointerdown', function (e) {
  try {
    const p = $('emoji-panel');
    if (!p || !p.classList.contains('active')) return;
    if (e.target.closest('#emoji-panel')) return;      // 点在面板里：正常操作
    if (e.target.closest('#chat-input-bar')) return;   // 输入栏 / 表情按钮：它们自己开关
    p.classList.remove('active');
    if (typeof hideSuggest === 'function') hideSuggest();
  } catch (err) {}
}, true);


/* ==================== Phase 2（8.2.1）：私有媒体辅助模块、共同空间（3 标签）与轻量共同计划 ==================== */
const P2_FLAGS = { private_media_read: false, private_media_upload: false, shared_space_enabled: false, shared_plans_enabled: false };
let p2FlagsLoaded = false;
function isP2MockAllowed() {
  // 严格白名单：仅允许显式测试环境（window.__TEST__）或本地开发回环地址（localhost / 127.0.0.1 / [::1] / *.local），其余所有线上及预览域名一律禁用本地模拟
  if (typeof window !== 'undefined' && window.__TEST__) return true;
  try {
    const h = String((typeof location !== 'undefined' && location.hostname) || '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /\.local$/i.test(h);
  } catch (e) { return false; }
}
function isP2Mock() { return isP2MockAllowed() && !!LS.get('ch2p2Mock', false); }
function p2SpaceOn() { return isP2Mock() || !!P2_FLAGS.shared_space_enabled; }
function p2PlansOn() { return isP2Mock() || !!P2_FLAGS.shared_plans_enabled; }
function p2PrivReadOn() { return isP2Mock() || !!P2_FLAGS.private_media_read; }
function p2PrivUploadOn() { return isP2Mock() || !!P2_FLAGS.private_media_upload; }

function p2IsGrpAdmin(convKey, acc) {
  if (!isGroupKey(convKey) || !acc) return false;
  const gid = gidOf(convKey);
  const g = GRP.byId && GRP.byId[gid];
  if (g && g.owner_acc === acc) return true;
  const list = (GRP.members && GRP.members[gid]) || [];
  const mine = list.find(x => x && x.acc === acc);
  return !!(mine && (mine.role === 'owner' || mine.role === 'admin'));
}

function p2PeerAccForConv(convKey) {
  if (!convKey || isGroupKey(convKey) || convKey === SELF_KEY()) return '';
  if (S.conv === convKey && S.peer) return S.peer;
  const parts = String(convKey).split('|');
  if (parts.length === 2) return parts[0] === ME() ? parts[1] : parts[0];
  return '';
}

async function loadP2Flags() {
  if (p2FlagsLoaded || !sb) return;
  p2FlagsLoaded = true;
  try {
    const { data, error } = await sb.from('app_config').select('value').eq('key', 'phase2_flags').maybeSingle();
    if (!error && data && data.value && typeof data.value === 'object') {
      Object.assign(P2_FLAGS, data.value);
    }
  } catch (e) {}
}

// 私有媒体签名、内存缓存与续签辅助模块（当前仅保留辅助能力，尚未接入正式上传/图片渲染/音视频播放主路径，待真实数据库联调时完成接入）
const P2Media = (() => {
  const SIGN_TTL_MS = 1800 * 1000;
  const RENEW_BEFORE_MS = 300 * 1000;
  const MAX_BATCH = 30;
  const cache = new Map(); // path -> { url, expiresAt, gen }

  function parsePrivPath(u) {
    if (typeof u !== 'string') return '';
    const m = /^priv:\/\/chat-media-private\/([a-z0-9_.-]+\/[a-zA-Z0-9._-]+)$/.exec(u.trim());
    return m ? m[1] : '';
  }
  function isPrivUrl(u) { return !!parsePrivPath(u); }
  function clearCache() { cache.clear(); }

  function getCached(path) {
    const rec = cache.get(path);
    if (!rec || rec.gen !== accountGeneration) return null;
    if (Date.now() >= rec.expiresAt) { cache.delete(path); return null; }
    return rec;
  }

  async function signPaths(rawPaths, forceFresh) {
    const gen = accountGeneration;
    const uniq = Array.from(new Set((rawPaths || []).map(p => parsePrivPath(p) || String(p || '').trim()).filter(p => /^[a-z0-9_.-]+\/[a-zA-Z0-9._-]+$/.test(p)))).slice(0, MAX_BATCH);
    const out = {};
    const need = [];
    for (const p of uniq) {
      const rec = !forceFresh && getCached(p);
      if (rec && rec.expiresAt - Date.now() > RENEW_BEFORE_MS) {
        out[p] = rec.url;
      } else {
        if (rec) out[p] = rec.url;
        need.push(p);
      }
    }
    if (!need.length) return out;
    if (!p2PrivReadOn()) return out;

    // 模拟模式：仅返回清晰标记的本地模拟占位链接，不触碰生产 Edge Function
    if (isP2Mock()) {
      const exp = Date.now() + SIGN_TTL_MS;
      for (const p of need) {
        const mockUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="100%" height="100%" fill="#272439"/><text x="50%" y="48%" dominant-baseline="middle" text-anchor="middle" fill="#f1eefb" font-family="sans-serif" font-size="14">本地模拟私有媒体</text><text x="50%" y="64%" dominant-baseline="middle" text-anchor="middle" fill="#9c97b3" font-family="monospace" font-size="11">' + p + '</text></svg>');
        if (gen === accountGeneration) cache.set(p, { url: mockUrl, expiresAt: exp, gen });
        out[p] = mockUrl;
      }
      return out;
    }

    if (!sb) return out;
    try {
      const { data: sess } = await sb.auth.getSession();
      const token = sess && sess.session && sess.session.access_token;
      if (!token || gen !== accountGeneration) return out;
      const r = await fetch(API_URL + '/functions/v1/chatter-media-sign', {
        method: 'POST',
        headers: { 'content-type': 'application/json', apikey: SUPABASE_KEY, authorization: 'Bearer ' + token },
        body: JSON.stringify({ paths: need })
      });
      if (!r.ok || gen !== accountGeneration) return out;
      const j = await r.json();
      if (gen !== accountGeneration || !j || !j.ok || !j.results) return out;
      for (const p of need) {
        const item = j.results[p];
        if (item && item.ok && item.url) {
          cache.set(p, { url: item.url, expiresAt: item.expiresAt || (Date.now() + SIGN_TTL_MS), gen });
          out[p] = item.url;
        }
      }
    } catch (e) { logErr('privSign', e); }
    return out;
  }

  // 音视频播放中途签名过期自动续签并恢复进度（辅助函数，待真实私有媒体播放路径接入）
  async function renewAndResumeMedia(el, privPath) {
    if (!el || !privPath || el.dataset.privRenewing === '1') return false;
    el.dataset.privRenewing = '1';
    const gen = accountGeneration;
    const resumeAt = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    const wasPlaying = !el.paused;
    try {
      const res = await signPaths([privPath], true);
      if (gen !== accountGeneration || !res[privPath]) return false;
      el.src = res[privPath];
      el.addEventListener('loadedmetadata', () => {
        try { if (resumeAt > 0.5 && Number.isFinite(el.duration) && resumeAt < el.duration) el.currentTime = resumeAt; } catch (e) {}
        if (wasPlaying) { try { el.play().catch(() => {}); } catch (e) {} }
      }, { once: true });
      return true;
    } finally {
      delete el.dataset.privRenewing;
    }
  }

  // 双读兼容地址解析：旧公开直链与本地 blob 直接返回；priv://chat-media-private/... 优先命中 30 分钟内存缓存
  function resolveDispUrl(raw) {
    const p = parsePrivPath(raw);
    if (!p) return typeof disp === 'function' ? disp(raw) : String(raw || '');
    const rec = getCached(p);
    return rec ? rec.url : '';
  }

  // 容器级批量签名（严格复用冻结 v3 chatter-media-sign，单批最多 30 条，账号切换自动失效，播放出错自动续签）
  async function hydrateContainer(box) {
    if (!box || !p2PrivReadOn()) return 0;
    const nodes = Array.from(box.querySelectorAll('[data-priv-path]'));
    if (!nodes.length) return 0;
    const gen = accountGeneration;
    const paths = nodes.map(el => el.getAttribute('data-priv-path')).filter(Boolean);
    const signed = await signPaths(paths, false);
    if (gen !== accountGeneration) return 0;
    let updated = 0;
    nodes.forEach(el => {
      const p = el.getAttribute('data-priv-path');
      const url = p && signed[p];
      if (!url) return;
      if (el.tagName === 'IMG' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO') {
        if (el.getAttribute('src') !== url) { el.setAttribute('src', url); updated++; }
        if (el.hasAttribute('data-full')) el.setAttribute('data-full', url);
        if (!el._privErrBound) {
          el._privErrBound = true;
          el.addEventListener('error', () => { renewAndResumeMedia(el, p).catch(() => {}); }, { once: true });
        }
      } else {
        if (el.hasAttribute('data-v')) el.setAttribute('data-v', url);
        if (el.hasAttribute('data-url')) el.setAttribute('data-url', url);
        if (el.hasAttribute('data-u')) el.setAttribute('data-u', url);
        updated++;
      }
    });
    return updated;
  }

  // 严禁把开启私有写入后的私人媒体静默降级回公开桶
  function assertNoPublicDowngrade(privEnabled, targetBucket) {
    if (privEnabled && targetBucket !== 'chat-media-private') {
      throw new Error('私有媒体写入已启用，禁止退回公开存储桶');
    }
    return true;
  }

  return { parsePrivPath, isPrivUrl, clearCache, getCached, signPaths, renewAndResumeMedia, resolveDispUrl, hydrateContainer, assertNoPublicDowngrade };
})();

// 统一数据适配层：1-to-1 对齐 v3 SQL 合约（模拟数据严格按账号隔离在 ch2p2mock:<uid>:*，不混入正式数据）
const P2Api = (() => {
  const mockKey = (kind) => 'ch2p2mock:' + (S.uid || 'guest') + ':' + kind;
  const readMock = (kind) => LS.get(mockKey(kind), {});
  const writeMock = (kind, data) => LS.set(mockKey(kind), data);

  function ensureMockSeed(convKey) {
    const spaces = readMock('space');
    const plans = readMock('plans');
    if (!spaces[convKey]) {
      spaces[convKey] = [
        { id: uuid(), conv_key: convKey, kind: 'memory', title: '聊天回忆示例', payload: { text: '「周末有空一起去海边吹风吧」——（本地模拟演示条目，可随时移除）' }, source_msg_id: null, created_by: ME() || 'me', created_at: new Date(Date.now() - 3600000).toISOString(), deleted_at: null, _mock: true },
        { id: uuid(), conv_key: convKey, kind: 'song', title: '晴天（示例条目）', payload: { src: 'demo', t: '晴天（示例条目）', a: '周杰伦 · 演示用，从音乐模块加入真实歌曲后可直接播放', art: '' }, source_msg_id: null, created_by: ME() || 'me', created_at: new Date(Date.now() - 7200000).toISOString(), deleted_at: null, _mock: true }
      ];
      writeMock('space', spaces);
    }
    if (!plans[convKey]) {
      plans[convKey] = [
        {
          id: uuid(), conv_key: convKey, title: '周末看一场电影（模拟计划）', note: '时间和影院待定，先看看大家哪天有空',
          is_trip: false, plan_at: '', place_json: null, status: 'open', plan_version: 1,
          source_msg_id: null, created_by: ME() || 'me', created_at: new Date(Date.now() - 1800000).toISOString(), updated_at: new Date().toISOString(),
          members: [{ account_id: ME() || 'me', rsvp: 'accepted', proposal: '', confirmed_version: 1 }],
          _mock: true
        }
      ];
      writeMock('plans', plans);
    }
  }

  async function listSpaceItems(convKey) {
    if (!convKey) return [];
    if (isP2Mock()) {
      ensureMockSeed(convKey);
      const all = (readMock('space')[convKey] || []).filter(x => !x.deleted_at);
      return all.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    }
    const { data, error } = await sb.from('shared_space_items').select('*').eq('conv_key', convKey).is('deleted_at', null).order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    return data || [];
  }

  async function addSpaceItem(convKey, item) {
    if (!convKey) throw new Error('未选择会话');
    if (isP2Mock()) {
      ensureMockSeed(convKey);
      const spaces = readMock('space');
      const row = {
        id: uuid(), conv_key: convKey, kind: item.kind, title: String(item.title || '').slice(0, 120),
        payload: item.payload || {}, source_msg_id: item.source_msg_id || null,
        created_by: ME() || 'me', created_at: new Date().toISOString(), deleted_at: null, _mock: true
      };
      spaces[convKey] = [row].concat(spaces[convKey] || []);
      writeMock('space', spaces);
      return row;
    }
    const { data, error } = await sb.from('shared_space_items').insert({
      conv_key: convKey, kind: item.kind, title: String(item.title || '').slice(0, 120),
      payload: item.payload || {}, source_msg_id: item.source_msg_id || null
    }).select('*').single();
    if (error) throw error;
    return data;
  }

  async function softDeleteSpaceItem(convKey, id) {
    if (isP2Mock()) {
      const spaces = readMock('space');
      const list = spaces[convKey] || [];
      const row = list.find(x => x.id === id);
      if (!row) return;
      row.deleted_at = new Date().toISOString();
      row.deleted_by = ME() || 'me';
      writeMock('space', spaces);
      return;
    }
    const { error } = await sb.from('shared_space_items').update({ deleted_at: new Date().toISOString(), deleted_by: ME() }).eq('id', id);
    if (error) throw error;
  }

  async function listPlans(convKey) {
    if (!convKey) return [];
    if (isP2Mock()) {
      ensureMockSeed(convKey);
      return (readMock('plans')[convKey] || []).slice().sort((a, b) => String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at)));
    }
    const { data, error } = await sb.from('shared_plans').select('*, shared_plan_members(*)').eq('conv_key', convKey).order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    return (data || []).map(p => Object.assign({}, p, { members: p.shared_plan_members || [] }));
  }

  async function createPlan(convKey, input) {
    const title = String((input && input.title) || '').trim().slice(0, 100);
    if (!title) throw new Error('计划标题不能为空');
    if (isP2Mock()) {
      ensureMockSeed(convKey);
      const plans = readMock('plans');
      const nowIso = new Date().toISOString();
      const row = {
        id: uuid(), conv_key: convKey, title, note: String(input.note || '').trim().slice(0, 500),
        is_trip: !!input.is_trip, plan_at: input.plan_at ? String(input.plan_at).trim().slice(0, 40) : '',
        place_json: input.place_json || null, status: 'open', plan_version: 1,
        source_msg_id: input.source_msg_id || null, created_by: ME() || 'me',
        created_at: nowIso, updated_at: nowIso,
        members: [{ account_id: ME() || 'me', rsvp: 'accepted', proposal: '', confirmed_version: 1 }],
        _mock: true
      };
      plans[convKey] = [row].concat(plans[convKey] || []);
      writeMock('plans', plans);
      return row;
    }
    const { data, error } = await sb.from('shared_plans').insert({
      conv_key: convKey, title, note: String(input.note || '').trim().slice(0, 500),
      is_trip: !!input.is_trip, plan_at: input.plan_at || null, place_json: input.place_json || null,
      source_msg_id: input.source_msg_id || null
    }).select('*').single();
    if (error) throw error;
    return Object.assign({}, data, { members: [] });
  }

  async function updatePlan(convKey, planId, patch) {
    if (isP2Mock()) {
      const plans = readMock('plans');
      const list = plans[convKey] || [];
      const pl = list.find(x => x.id === planId);
      if (!pl) throw new Error('计划不存在');
      const me = ME() || 'me';
      if (pl.created_by !== me && !p2IsGrpAdmin(convKey, me)) {
        throw new Error('仅发起者或群主/管理员可编辑或更改计划状态');
      }
      if (pl.status === 'done' && patch.status && patch.status !== 'done') throw new Error('已完成计划不可逆转状态');
      if (pl.status === 'cancelled' && patch.status && patch.status !== 'cancelled' && patch.status !== 'open') throw new Error('已取消计划只能重新开启');
      const coreChanged = (pl.status === 'cancelled' && patch.status === 'open')
        || (patch.title !== undefined && patch.title !== pl.title)
        || (patch.plan_at !== undefined && patch.plan_at !== pl.plan_at)
        || (patch.place_json !== undefined && JSON.stringify(patch.place_json) !== JSON.stringify(pl.place_json))
        || (patch.is_trip !== undefined && !!patch.is_trip !== !!pl.is_trip)
        || (patch.note !== undefined && patch.note !== pl.note);
      if (coreChanged) {
        pl.plan_version = (pl.plan_version || 1) + 1;
        if (pl.status === 'confirmed' && !patch.status) pl.status = 'open';
        // 发起者主动更新内容后，自动同步发起者自己的接受版本，对方旧版本回应保留记录但需重新确认
        pl.members = (pl.members || []).map(m => m.account_id === me
          ? Object.assign({}, m, { rsvp: 'accepted', proposal: '', confirmed_version: pl.plan_version, updated_at: new Date().toISOString() })
          : m);
      }
      const isDm = !isGroupKey(convKey) && convKey !== SELF_KEY();
      if (patch.status === 'confirmed' && pl.status !== 'confirmed' && isDm) {
        const peerOk = (pl.members || []).some(m => m.account_id !== pl.created_by && m.rsvp === 'accepted' && Number(m.confirmed_version) === Number(pl.plan_version));
        if (!peerOk) throw new Error('私聊计划需要对方先接受当前版本，不能单方面确认');
      }
      Object.assign(pl, patch, { updated_at: new Date().toISOString() });
      writeMock('plans', plans);
      return pl;
    }
    const { data, error } = await sb.from('shared_plans').update(patch).eq('id', planId).select('*').single();
    if (error) throw error;
    return data;
  }

  function applyMockRespond(convKey, planId, actorAcc, rsvp, seenVersion, proposal, isSim) {
    const plans = readMock('plans');
    const pl = (plans[convKey] || []).find(x => x.id === planId);
    if (!pl) throw new Error('计划不存在');
    if (pl.status === 'done' || pl.status === 'cancelled') throw new Error('当前计划状态不可回应');
    if (rsvp === 'accepted' && Number(seenVersion) !== Number(pl.plan_version)) {
      throw new Error('计划内容已更新，请查看最新版本后再确认');
    }
    pl.members = (pl.members || []).filter(m => m.account_id !== actorAcc);
    pl.members.push({
      account_id: actorAcc, rsvp,
      proposal: String(proposal || '').slice(0, 300),
      confirmed_version: rsvp === 'accepted' ? Number(pl.plan_version) : 0,
      _sim: !!isSim,
      updated_at: new Date().toISOString()
    });
    const isDm = !isGroupKey(convKey) && convKey !== SELF_KEY();
    if (isDm && pl.status === 'confirmed' && actorAcc !== pl.created_by && rsvp !== 'accepted') {
      pl.status = 'open';
    }
    pl.updated_at = new Date().toISOString();
    writeMock('plans', plans);
    return pl;
  }

  async function respondPlan(convKey, planId, rsvp, seenVersion, proposal) {
    if (!['pending', 'accepted', 'declined', 'proposed'].includes(rsvp)) throw new Error('无效回应状态');
    if (isP2Mock()) {
      return applyMockRespond(convKey, planId, ME() || 'me', rsvp, seenVersion, proposal, false);
    }
    const { error } = await sb.from('shared_plan_members').upsert({
      plan_id: planId, account_id: ME(), rsvp,
      proposal: String(proposal || '').slice(0, 300),
      confirmed_version: rsvp === 'accepted' ? Number(seenVersion) : 0
    }, { onConflict: 'plan_id,account_id' });
    if (error) throw error;
    return true;
  }

  // 仅本地模拟模式可用：在不破坏账号隔离的前提下，模拟对方接受/提修改/暂不参加/撤销接受
  async function simulatePeerRespond(convKey, planId, rsvp, seenVersion, proposal) {
    if (!isP2Mock()) throw new Error('仅本地模拟模式支持模拟对方回应');
    if (!['pending', 'accepted', 'declined', 'proposed'].includes(rsvp)) throw new Error('无效回应状态');
    if (convKey === SELF_KEY()) throw new Error('个人空间没有对方成员');
    const simAcc = isGroupKey(convKey) ? 'mock_peer_member' : (p2PeerAccForConv(convKey) || 'mock_peer');
    return applyMockRespond(convKey, planId, simAcc, rsvp, seenVersion, proposal, true);
  }

  return { listSpaceItems, addSpaceItem, softDeleteSpaceItem, listPlans, createPlan, updatePlan, respondPlan, simulatePeerRespond };
})();

let spaceState = { open: false, conv: '', tab: 'memories', filter: 'all', items: [], plans: [], loading: false, showDone: false };

function closeSharedSpace(resetData) {
  spaceState.open = false;
  if (resetData) {
    spaceState.conv = '';
    spaceState.items = [];
    spaceState.plans = [];
    spaceState.loading = false;
    spaceState.showDone = false;
  }
  const v = $('space-view');
  if (v) { v.classList.remove('active'); v.setAttribute('aria-hidden', 'true'); }
}

async function openSharedSpace(tab, focusPlanId) {
  if (!S.conv) return;
  if (!p2SpaceOn()) { toast('可在「我 -> 隐私与安全」开启共同空间本地模拟体验'); return; }
  const gen = accountGeneration, conv = S.conv;
  spaceState.open = true;
  spaceState.conv = conv;
  spaceState.tab = tab || 'memories';
  spaceState.loading = true;
  const v = $('space-view');
  if (v) { v.classList.add('active'); v.setAttribute('aria-hidden', 'false'); }
  const mb = $('sp-mock-bar'); if (mb) mb.classList.toggle('on', isP2Mock());
  const gp = isGroupKey(conv);
  if ($('sp-title')) $('sp-title').textContent = gp ? (grpName(conv) + ' · 共同空间') : (conv === SELF_KEY() ? '我的空间' : ('你和 ' + peerName(S.peer) + ' 的共同空间'));
  renderSharedSpace();
  try {
    const [items, plans] = await Promise.all([P2Api.listSpaceItems(conv), P2Api.listPlans(conv)]);
    if (gen !== accountGeneration || spaceState.conv !== conv || !spaceState.open) return;
    spaceState.items = items;
    spaceState.plans = plans;
    spaceState.loading = false;
    renderSharedSpace(focusPlanId);
  } catch (e) {
    if (gen !== accountGeneration || spaceState.conv !== conv) return;
    spaceState.loading = false;
    logErr('openSharedSpace', e);
    toast('加载共同空间失败：' + ((e && e.message) || '请重试'));
    renderSharedSpace();
  }
}

function p2SongSrcLabel(p) {
  if (!p) return '未知音源';
  if (p.src === 'bili' && p.bv) return 'B 站音源';
  if (p.src === 'local' || p.local) return '本地音频（仅本机）';
  if (p.src === 'demo' || (!p.id && !p.bv)) return '示例条目（无播源）';
  return '在线音源';
}

function p2CanPlaySong(p) {
  if (!p) return false;
  if (p.src === 'bili' && p.bv) return true;
  if (p.src === 'local' || p.local) return false;
  return !!p.id;
}

function p2MemberLabel(acc, isSim) {
  if (!acc) return '成员';
  if (acc === ME()) return '我';
  if (acc === 'mock_peer_member') return '模拟群友';
  if (acc === 'mock_peer') return '模拟对方';
  const name = peerName(acc);
  return isSim ? ('模拟对方 · ' + name) : name;
}

function renderSharedSpace(focusPlanId) {
  const bd = $('sp-body'); if (!bd || !spaceState.open) return;
  const conv = spaceState.conv, gp = isGroupKey(conv), selfChat = conv === SELF_KEY();
  const peerAcc = p2PeerAccForConv(conv);
  const avHtml = gp
    ? avatarHTML(grpName(conv), (GRP.byId[gidOf(conv)] || {}).avatar_url || '', false, conv)
    : (selfChat ? avatarHTML(nickOf(ME()), avatarOf(ME()), false, ME()) : (avatarHTML(nickOf(ME()), avatarOf(ME()), false, ME()) + avatarHTML(nickOf(peerAcc), avatarOf(peerAcc), false, peerAcc)));
  const relTitle = gp ? grpName(conv) : (selfChat ? '仅自己可见的私密空间' : ('你和 ' + peerName(peerAcc)));
  const relSub = gp ? '仅当前群成员可见 · 不会自动发到朋友圈' : '仅当前会话双方可见 · 不会自动发到朋友圈';
  const upcoming = (spaceState.plans || []).find(p => p.status === 'open' || p.status === 'confirmed');
  const nextHtml = upcoming
    ? '<div class="sp-ov-next" data-sp-tab="plans"><span><b>' + (upcoming.status === 'confirmed' ? '即将开始' : '待确认计划') + '</b> · ' + esc(upcoming.title) + '</span><span>查看</span></div>'
    : '';

  let html = '<div class="sp-ov"><div class="sp-ov-row"><div class="sp-avs">' + avHtml + '</div><div class="sp-ov-meta"><div class="sp-ov-name">' + esc(relTitle) + '</div><div class="sp-ov-sub">' + esc(relSub) + '</div></div></div>' + nextHtml + '</div>';
  html += '<div class="sp-tabs" role="tablist">'
    + '<button type="button" class="sp-tab' + (spaceState.tab === 'memories' ? ' on' : '') + '" data-sp-tab="memories">回忆与收藏</button>'
    + '<button type="button" class="sp-tab' + (spaceState.tab === 'songs' ? ' on' : '') + '" data-sp-tab="songs">共同歌单</button>'
    + '<button type="button" class="sp-tab' + (spaceState.tab === 'plans' ? ' on' : '') + '" data-sp-tab="plans">计划与足迹</button>'
    + '</div>';

  if (spaceState.loading) {
    html += '<div class="sp-empty">正在轻盈加载共同空间…</div>';
    bd.innerHTML = html;
    return;
  }

  const me = ME() || 'me';
  const isAdmin = p2IsGrpAdmin(conv, me);

  if (spaceState.tab === 'memories') {
    const f = spaceState.filter || 'all';
    html += '<div class="sp-chips">'
      + [['all', '全部'], ['album', '共同相册'], ['memory', '聊天回忆'], ['fav', '网页收藏']].map(([k, lb]) => '<button type="button" class="sp-chip' + (f === k ? ' on' : '') + '" data-sp-f="' + k + '">' + lb + '</button>').join('')
      + '</div>';
    const list = (spaceState.items || []).filter(x => ['album', 'memory', 'fav'].includes(x.kind) && (f === 'all' || x.kind === f));
    if (!list.length) {
      html += '<div class="sp-empty">这里还很安静。<br>长按聊天里的好句子、照片或网页，选「加入共同空间」就能留在这里。</div>';
    } else {
      html += '<div class="sp-list">' + list.map(it => {
        const kindLabel = it.kind === 'album' ? '共同相册' : it.kind === 'fav' ? '网页收藏' : '聊天回忆';
        let extra = '';
        if (it.kind === 'memory') extra = '<div class="sp-card-sub">' + esc((it.payload && it.payload.text) || '') + '</div>';
        else if (it.kind === 'fav') extra = '<div class="sp-card-sub">' + esc((it.payload && it.payload.url) || '') + '</div>';
        else if (it.kind === 'album' && it.payload && it.payload.preview) extra = '<img class="sp-img" src="' + esc(it.payload.preview) + '" alt="" loading="lazy">';
        const acts = [];
        if (it.kind === 'fav' && it.payload && it.payload.url) acts.push('<button type="button" class="pri" data-sp-open-url="' + esc(it.payload.url) + '" data-sp-open-t="' + esc(it.title || '') + '">阅读 / 打开</button>');
        if (it.created_by === me || isAdmin) acts.push('<button type="button" class="danger" data-sp-del="' + esc(it.id) + '">移除</button>');
        return '<div class="sp-card"><div class="sp-card-top"><div class="sp-card-title">' + esc(it.title || kindLabel) + '</div><span class="sp-card-tag' + (it.kind === 'memory' ? ' warm' : '') + '">' + kindLabel + '</span></div>' + extra + (acts.length ? '<div class="sp-card-acts">' + acts.join('') + '</div>' : '') + '</div>';
      }).join('') + '</div>';
    }
  } else if (spaceState.tab === 'songs') {
    const songs = (spaceState.items || []).filter(x => x.kind === 'song');
    if (!songs.length) {
      html += '<div class="sp-empty">共同歌单还是空的。<br>把喜欢的歌分享到聊天并加入共同空间，随时点开一起听。</div>';
    } else {
      html += '<div class="sp-list">' + songs.map(it => {
        const p = it.payload || {};
        const playable = p2CanPlaySong(p);
        const acts = ['<button type="button" class="' + (playable ? 'pri' : '') + '" data-sp-play="' + esc(JSON.stringify(p)) + '">' + (playable ? '播放' : '查看来源') + '</button>'];
        if (playable && p3ListenOn() && !selfChat) acts.push('<button type="button" data-sp-listen="' + esc(JSON.stringify(p)) + '">一起听</button>');
        if (it.created_by === me || isAdmin) acts.push('<button type="button" class="danger" data-sp-del="' + esc(it.id) + '">移除</button>');
        return '<div class="sp-card"><div class="sp-card-top"><div><div class="sp-card-title">' + esc(p.t || it.title || '歌曲') + '</div><div class="sp-card-sub">' + esc((p.a ? p.a + ' · ' : '') + p2SongSrcLabel(p)) + '</div></div><span class="sp-card-tag ' + (playable ? 'pri' : '') + '">' + esc(playable ? '可播' : '仅记录') + '</span></div><div class="sp-card-acts">' + acts.join('') + '</div></div>';
      }).join('') + '</div>';
    }
  } else if (spaceState.tab === 'plans') {
    const allPlans = spaceState.plans || [];
    const activePlans = allPlans.filter(p => p.status !== 'done');
    const donePlans = allPlans.filter(p => p.status === 'done');
    const footprints = (spaceState.items || []).filter(x => x.kind === 'footprint');
    const fpPlanIds = new Set(footprints.map(fp => fp.payload && fp.payload.plan_id).filter(Boolean));

    html += '<div class="sp-sec-h">共同计划</div>';
    if (!activePlans.length) {
      html += '<div class="sp-empty">还没有约定中的计划。<br>点右上角「添加」，或长按任意聊天消息点「转为共同计划」（时间地点都可以先空着）。</div>';
    } else {
      const stMap = { open: '待确认', confirmed: '已确认', cancelled: '已取消' };
      const isDm = !gp && !selfChat;
      html += '<div class="sp-list">' + activePlans.map(pl => {
        const mems = pl.members || [];
        const isCreator = pl.created_by === me;
        const canManage = isCreator || isAdmin;
        const myRec = mems.find(m => m.account_id === me);
        const myAcceptedCur = !!(myRec && myRec.rsvp === 'accepted' && Number(myRec.confirmed_version) === Number(pl.plan_version));
        const accMems = mems.filter(m => m.rsvp === 'accepted' && Number(m.confirmed_version) === Number(pl.plan_version));
        const peerAcceptedCur = mems.some(m => m.account_id !== pl.created_by && m.rsvp === 'accepted' && Number(m.confirmed_version) === Number(pl.plan_version));
        const propRecs = mems.filter(m => m.rsvp === 'proposed' && m.proposal);
        const declRecs = mems.filter(m => m.rsvp === 'declined');
        const meta = [pl.plan_at ? ('时间：' + pl.plan_at) : '时间待定', (pl.place_json && pl.place_json.name) ? ('地点：' + pl.place_json.name) : (pl.is_trip ? '地点待定' : ''), '版本 v' + (pl.plan_version || 1), accMems.length ? (accMems.length + ' 人已接受') : '等待回应'].filter(Boolean).join(' · ');

        const acts = [];
        let hint = '';
        if (pl.status === 'open' || pl.status === 'confirmed') {
          if (!myAcceptedCur) {
            acts.push('<button type="button" class="' + (pl.status === 'open' ? 'pri' : '') + '" data-pl-rsvp="accepted" data-pl-id="' + esc(pl.id) + '" data-pl-v="' + (pl.plan_version || 1) + '">接受</button>');
          } else if (!isCreator) {
            acts.push('<button type="button" data-pl-rsvp="pending" data-pl-id="' + esc(pl.id) + '" data-pl-v="' + (pl.plan_version || 1) + '">撤销接受</button>');
          }
          if (!isCreator || gp) {
            acts.push('<button type="button" data-pl-rsvp="proposed" data-pl-id="' + esc(pl.id) + '" data-pl-v="' + (pl.plan_version || 1) + '">提修改</button>');
          }
          if (!isCreator && (!myRec || myRec.rsvp !== 'declined')) {
            acts.push('<button type="button" data-pl-rsvp="declined" data-pl-id="' + esc(pl.id) + '" data-pl-v="' + (pl.plan_version || 1) + '">暂不参加</button>');
          }
          if (canManage) {
            acts.push('<button type="button" data-pl-act="edit" data-pl-id="' + esc(pl.id) + '">编辑</button>');
            if (propRecs.length) {
              acts.push('<button type="button" class="pri" data-pl-act="adopt" data-pl-id="' + esc(pl.id) + '">采纳建议</button>');
            }
            if (pl.status === 'open') {
              if (!isDm || peerAcceptedCur) {
                acts.push('<button type="button" class="pri" data-pl-act="confirm" data-pl-id="' + esc(pl.id) + '">确认计划</button>');
              } else {
                hint = '等待对方接受当前版本（v' + (pl.plan_version || 1) + '）后可确认';
              }
            }
            if (pl.status === 'confirmed' || selfChat) {
              acts.push('<button type="button" class="pri" data-pl-act="done" data-pl-id="' + esc(pl.id) + '">标记完成</button>');
            }
            acts.push('<button type="button" class="danger" data-pl-act="cancel" data-pl-id="' + esc(pl.id) + '">取消</button>');
          }
          if (pl.is_trip) {
            acts.push('<button type="button" data-pl-act="poll" data-pl-id="' + esc(pl.id) + '">地点投票</button>');
            acts.push('<button type="button" data-pl-act="map" data-pl-id="' + esc(pl.id) + '">地图 / 导航</button>');
          }
          if (isP2Mock() && !selfChat) {
            acts.push('<button type="button" class="sim" data-pl-act="simpeer" data-pl-id="' + esc(pl.id) + '">模拟对方回应</button>');
          }
        } else if (pl.status === 'cancelled' && canManage) {
          acts.push('<button type="button" class="pri" data-pl-act="reopen" data-pl-id="' + esc(pl.id) + '">重新开启</button>');
        }

        const statusLines = [];
        if (propRecs.length) statusLines.push('<div class="sp-card-sub">修改建议：' + propRecs.map(x => esc(p2MemberLabel(x.account_id, x._sim) + '：' + x.proposal)).join('；') + '</div>');
        if (declRecs.length) statusLines.push('<div class="sp-card-sub">暂不参加：' + declRecs.map(x => esc(p2MemberLabel(x.account_id, x._sim))).join('、') + '</div>');
        if (hint) statusLines.push('<div class="sp-hint">' + esc(hint) + '</div>');

        return '<div class="sp-card"' + (focusPlanId === pl.id ? ' style="border-color:var(--accent)"' : '') + '><div class="sp-card-top"><div><div class="sp-card-title">' + esc(pl.title) + '</div><div class="sp-card-sub">' + esc(meta) + '</div></div><span class="sp-card-tag ' + (pl.status === 'confirmed' ? 'ok' : 'pri') + '">' + esc(stMap[pl.status] || pl.status) + '</span></div>'
          + (pl.note ? '<div class="sp-card-sub">' + esc(pl.note) + '</div>' : '')
          + statusLines.join('')
          + (pl.is_trip ? '<div class="sp-trip-note">出行提示：参加计划不会自动共享实时位置，需在出发时手动开启导航授权。</div>' : '')
          + (acts.length ? '<div class="sp-card-acts">' + acts.join('') + '</div>' : '') + '</div>';
      }).join('') + '</div>';
    }

    if (donePlans.length) {
      html += '<button type="button" class="sp-done-toggle" data-sp-toggle-done="1"><span>已完成计划（' + donePlans.length + '）</span><span>' + (spaceState.showDone ? '收起' : '展开查看') + '</span></button>';
      if (spaceState.showDone) {
        html += '<div class="sp-list">' + donePlans.map(pl => {
          const meta = [pl.plan_at ? ('时间：' + pl.plan_at) : '', (pl.place_json && pl.place_json.name) ? ('地点：' + pl.place_json.name) : '', '已完成'].filter(Boolean).join(' · ');
          const hasFp = fpPlanIds.has(pl.id);
          const acts = hasFp ? [] : ['<button type="button" data-pl-act="tofoot" data-pl-id="' + esc(pl.id) + '">补记入共同足迹</button>'];
          return '<div class="sp-card"><div class="sp-card-top"><div><div class="sp-card-title">' + esc(pl.title) + '</div><div class="sp-card-sub">' + esc(meta) + '</div></div><span class="sp-card-tag ok">已完成</span></div>'
            + (pl.note ? '<div class="sp-card-sub">' + esc(pl.note) + '</div>' : '')
            + (acts.length ? '<div class="sp-card-acts">' + acts.join('') + '</div>' : '') + '</div>';
        }).join('') + '</div>';
      }
    }

    html += '<div class="sp-sec-h">共同足迹</div>';
    if (!footprints.length) {
      html += '<div class="sp-empty">完成一次共同计划后，可自愿选择记入共同足迹；系统绝不自动记录你的日常轨迹。</div>';
    } else {
      html += '<div class="sp-list">' + footprints.map(fp => {
        const acts = (fp.created_by === me || isAdmin) ? '<div class="sp-card-acts"><button type="button" class="danger" data-sp-del="' + esc(fp.id) + '">移除</button></div>' : '';
        return '<div class="sp-card"><div class="sp-card-top"><div><div class="sp-card-title">' + esc((fp.payload && fp.payload.name) || fp.title || '共同足迹') + '</div>' + (fp.payload && fp.payload.note ? '<div class="sp-card-sub">' + esc(fp.payload.note) + '</div>' : '') + '</div><span class="sp-card-tag warm">足迹</span></div>' + acts + '</div>';
      }).join('') + '</div>';
    }
  }
  bd.innerHTML = html;
}

function addMsgToSharedSpace(m) {
  if (!m || !S.conv) return;
  if (!p2SpaceOn()) { toast('共同空间暂未开启'); return; }
  const gen = accountGeneration, targetConv = S.conv;
  const mu = parseMusicMsg(m.body), wb = parseWebMsg(m.body);
  let item;
  if (mu) {
    item = {
      kind: 'song', title: mu.t,
      payload: { src: mu.src || 'au', t: mu.t, a: mu.a || '', id: mu.id || '', bv: mu.bv || '', art: mu.art || '', d: mu.d || 0, mir: mu.mir || [], p: mu.p || '' },
      source_msg_id: m.id
    };
  } else if (wb) {
    item = { kind: 'fav', title: wb.t, payload: { url: wb.u, title: wb.t, snippet: wb.s || '' }, source_msg_id: m.id };
  } else if (m.type === 'image') {
    if (isP2Mock()) {
      item = { kind: 'album', title: '聊天照片（模拟）', payload: { mock_media_ref: 'mock:' + uuid(), preview: m.body, _mock: true }, source_msg_id: m.id };
    } else {
      const realMediaId = m._media_id || P2Media.parsePrivPath(m.body);
      if (!realMediaId) {
        toast('私有媒体入库尚未接入真实数据库，正式模式暂不支持将聊天图片直接写入共同相册');
        return;
      }
      item = { kind: 'album', title: '聊天照片', payload: { media_id: realMediaId, preview: m.body }, source_msg_id: m.id };
    }
  } else {
    const tx = parseQ(m.body).text.trim();
    if (!tx) return;
    item = { kind: 'memory', title: tx.slice(0, 24), payload: { text: tx.slice(0, 2000) }, source_msg_id: m.id };
  }
  const scopeTip = isGroupKey(targetConv) ? '加入后仅本群成员可见，不会发到朋友圈' : '加入后仅你和对方可见，不会发到朋友圈';
  openActs('加入共同空间？\n' + scopeTip, [
    {
      label: '确认加入', fn: async () => {
        if (gen !== accountGeneration) return;
        try {
          await P2Api.addSpaceItem(targetConv, item);
          if (gen !== accountGeneration) return;
          toast('已加入共同空间');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace(spaceState.tab);
        } catch (e) {
          if (gen === accountGeneration) toast('加入失败：' + ((e && e.message) || '请重试'));
        }
      }
    },
    { label: '取消', fn: null }
  ]);
}

function openPlanComposerFromMsg(m, presetTitle, presetPlace) {
  const targetConv = spaceState.open ? spaceState.conv : S.conv;
  if (!targetConv) return;
  const gen = accountGeneration;
  const initTitle = presetTitle || (m ? parseQ(m.body).text.trim().slice(0, 60) : '');
  const initPlace = presetPlace ? String(presetPlace).trim().slice(0, 80) : '';
  openForm('新建轻量共同计划', [
    { ph: '计划名称（必填，如：周末看电影 / 海边散步）', val: initTitle, max: 100 },
    { ph: '时间（选填，可先空着，如：周六下午 3 点）', val: '', max: 40 },
    { ph: '地点（选填，填了将自动开启出行/导航联动）', val: initPlace, max: 80 },
    { ph: '补充说明（选填）', val: '', max: 300 }
  ], async (vals) => {
    if (gen !== accountGeneration) return '账号已切换，请重试';
    const title = String(vals[0] || '').trim();
    if (!title) return '请填写计划名称';
    const planAt = String(vals[1] || '').trim();
    const placeName = String(vals[2] || '').trim();
    const note = String(vals[3] || '').trim();
    const pl = await P2Api.createPlan(targetConv, {
      title, plan_at: planAt, note,
      is_trip: !!placeName,
      place_json: placeName ? { name: placeName } : null,
      source_msg_id: m ? m.id : null
    });
    if (gen !== accountGeneration) return '';
    if (!isP2Mock() && S.conv === targetConv && canSendHere()) {
      const cardBody = encPlanMsg(pl);
      if (cardBody) addLocal(newMsg('text', cardBody));
      toast('已创建共同计划并发送邀请卡片');
    } else {
      toast(isP2Mock() ? '已在本地模拟共同空间创建计划（未发送真实消息）' : '已创建共同计划');
    }
    if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pl.id);
    return '';
  });
}

function openPlanEditor(convKey, pl, adoptedProposal) {
  if (!convKey || !pl) return;
  const gen = accountGeneration;
  const initNote = adoptedProposal
    ? ((pl.note ? pl.note + '；' : '') + '采纳建议：' + adoptedProposal).slice(0, 300)
    : (pl.note || '');
  openForm(adoptedProposal ? '采纳建议并修改计划' : '编辑共同计划', [
    { ph: '计划名称（必填）', val: pl.title || '', max: 100 },
    { ph: '时间（选填，留空即待定）', val: pl.plan_at || '', max: 40 },
    { ph: '地点（选填，留空即非出行/待定）', val: (pl.place_json && pl.place_json.name) || '', max: 80 },
    { ph: '补充说明（选填）', val: initNote, max: 300 }
  ], async (vals) => {
    if (gen !== accountGeneration) return '账号已切换，请重试';
    const title = String(vals[0] || '').trim();
    if (!title) return '计划名称不能为空';
    const planAt = String(vals[1] || '').trim();
    const placeName = String(vals[2] || '').trim();
    const note = String(vals[3] || '').trim();
    await P2Api.updatePlan(convKey, pl.id, {
      title, plan_at: planAt, note,
      is_trip: !!placeName,
      place_json: placeName ? { name: placeName } : null
    });
    if (gen !== accountGeneration) return '';
    toast('已更新计划（版本号已升至新版本，需重新确认）');
    if (spaceState.open && spaceState.conv === convKey) openSharedSpace('plans', pl.id);
    return '';
  });
}

async function openPlanRsvpSheet(planId) {
  if (!S.conv) return;
  const gen = accountGeneration, targetConv = S.conv;
  const list = await P2Api.listPlans(targetConv);
  if (gen !== accountGeneration || S.conv !== targetConv) return;
  const pl = list.find(x => x.id === planId);
  if (!pl) { openSharedSpace('plans'); return; }
  const me = ME() || 'me';
  const myRec = (pl.members || []).find(m => m.account_id === me);
  const myAcc = !!(myRec && myRec.rsvp === 'accepted' && Number(myRec.confirmed_version) === Number(pl.plan_version));
  const items = [];
  if (pl.status === 'open' || pl.status === 'confirmed') {
    if (!myAcc) {
      items.push({ label: '接受此计划', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.respondPlan(targetConv, pl.id, 'accepted', pl.plan_version, ''); if (gen === accountGeneration) { toast('已接受'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pl.id); } } catch (e) { if (gen === accountGeneration) toast(e.message || '操作失败'); } } });
    } else if (pl.created_by !== me) {
      items.push({ label: '撤销接受', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.respondPlan(targetConv, pl.id, 'pending', pl.plan_version, ''); if (gen === accountGeneration) { toast('已撤销接受'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pl.id); } } catch (e) { if (gen === accountGeneration) toast(e.message || '操作失败'); } } });
    }
    items.push({ label: '提出修改建议', fn: () => openForm('提出修改建议', [{ ph: '例如：改到周日下午或换个地方', val: '', max: 200 }], async (v) => { if (gen !== accountGeneration) return '账号已切换'; const tx = String(v[0] || '').trim(); if (!tx) return '请填写建议'; await P2Api.respondPlan(targetConv, pl.id, 'proposed', pl.plan_version, tx); if (gen === accountGeneration) { toast('已提交修改建议'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pl.id); } return ''; }) });
    if (pl.created_by !== me) {
      items.push({ label: '暂不参加', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.respondPlan(targetConv, pl.id, 'declined', pl.plan_version, ''); if (gen === accountGeneration) { toast('已标记暂不参加'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pl.id); } } catch (e) { if (gen === accountGeneration) toast(e.message || '操作失败'); } } });
    }
  }
  items.push({ label: '打开共同空间查看详情', fn: () => openSharedSpace('plans', pl.id) });
  items.push({ label: '取消', fn: null });
  openActs('回应计划：' + pl.title + '（v' + (pl.plan_version || 1) + '）', items);
}

function bindSharedSpaceUI() {
  const paintMockBtn = () => {
    const b = $('btn-p2-mock');
    if (b) { b.style.display = isP2MockAllowed() ? '' : 'none'; b.textContent = '体验共同空间（本地模拟）：' + (isP2Mock() ? '开' : '关'); }
  };
  paintMockBtn();
  if ($('btn-p2-mock')) $('btn-p2-mock').onclick = () => {
    const next = !isP2Mock();
    LS.set('ch2p2Mock', next);
    paintMockBtn();
    toast(next ? '已开启共同空间本地模拟体验（仅存本机，不影响正式数据）' : '已关闭共同空间本地模拟');
    if (!next && spaceState.open) closeSharedSpace();
    if (!next && window.ChatterListen && window.ChatterListen.onMockDisabled) window.ChatterListen.onMockDisabled();
  };
  if ($('sp-back')) $('sp-back').onclick = () => closeSharedSpace();
  if ($('sp-mock-off')) $('sp-mock-off').onclick = () => { LS.set('ch2p2Mock', false); paintMockBtn(); closeSharedSpace(); if (window.ChatterListen && window.ChatterListen.onMockDisabled) window.ChatterListen.onMockDisabled(); toast('已关闭本地模拟模式'); };

  // 左侧边缘右滑关闭共同空间，不误关底层聊天
  const spView = $('space-view');
  if (spView) {
    let spSwipe = null;
    spView.addEventListener('touchstart', e => {
      const t = e.touches && e.touches[0];
      spSwipe = spaceState.open && e.touches.length === 1 && t && t.clientX <= 18
        ? { x: t.clientX, y: t.clientY, taken: false } : null;
    }, { passive: true });
    spView.addEventListener('touchmove', e => {
      if (!spSwipe) return;
      if (e.touches.length !== 1 || !e.cancelable) { spSwipe = null; return; }
      const t = e.touches[0], dx = t.clientX - spSwipe.x, dy = Math.abs(t.clientY - spSwipe.y);
      if (!spSwipe.taken && dy > 10 && dy >= dx) { spSwipe = null; return; }
      if (dx > 14 && dx > dy * 2) spSwipe.taken = true;
      if (spSwipe.taken) e.preventDefault();
    }, { passive: false });
    spView.addEventListener('touchend', e => {
      const sw = spSwipe, t = e.changedTouches && e.changedTouches[0]; spSwipe = null;
      if (!sw || !sw.taken || !t || !spaceState.open) return;
      if (t.clientX - sw.x >= 64 && t.clientX - sw.x > Math.abs(t.clientY - sw.y) * 2) closeSharedSpace();
    }, { passive: true });
    spView.addEventListener('touchcancel', () => { spSwipe = null; }, { passive: true });
  }

  if ($('sp-add')) $('sp-add').onclick = () => {
    const gen = accountGeneration, targetConv = spaceState.conv;
    if (!targetConv) return;
    openActs('添加到共同空间', [
      { label: '新建共同计划', fn: () => openPlanComposerFromMsg(null, '') },
      {
        label: '记一条共同回忆', fn: () => openForm('记一条共同回忆', [{ ph: '标题（选填）', val: '', max: 60 }, { ph: '写下想一起留住的话', val: '', max: 1000 }], async (v) => {
          if (gen !== accountGeneration) return '账号已切换';
          const tx = String(v[1] || '').trim(); if (!tx) return '内容不能为空';
          await P2Api.addSpaceItem(targetConv, { kind: 'memory', title: String(v[0] || '').trim() || tx.slice(0, 20), payload: { text: tx } });
          if (gen === accountGeneration && spaceState.open && spaceState.conv === targetConv) openSharedSpace('memories');
          return '';
        })
      },
      {
        label: '添加共同网页收藏', fn: () => openForm('添加网页收藏', [{ ph: '网页标题', val: '', max: 100 }, { ph: 'https:// 网址', val: '', max: 500 }], async (v) => {
          if (gen !== accountGeneration) return '账号已切换';
          const safe = parseSafeHttpUrl(v[1]); if (!safe) return '请输入有效的 http/https 网址';
          await P2Api.addSpaceItem(targetConv, { kind: 'fav', title: String(v[0] || '').trim() || safe.host, payload: { url: safe.href, title: String(v[0] || '').trim() || safe.host } });
          if (gen === accountGeneration && spaceState.open && spaceState.conv === targetConv) openSharedSpace('memories');
          return '';
        })
      },
      {
        label: '把当前正在听的歌加入共同歌单', fn: async () => {
          if (gen !== accountGeneration) return;
          const cur = window.ChatterMusic && window.ChatterMusic.now && window.ChatterMusic.now();
          if (!cur || !cur.t) { toast('当前没有正在播放的歌曲'); return; }
          await P2Api.addSpaceItem(targetConv, {
            kind: 'song', title: cur.t,
            payload: {
              src: cur.bili ? 'bili' : (cur.local ? 'local' : 'au'),
              t: cur.t, a: cur.rawA || cur.a || '', art: cur.art || '',
              id: cur.id || '', bv: cur.bv || '', d: cur.d || 0,
              mir: cur.mir || [], p: cur.p || '', local: !!cur.local
            }
          });
          if (gen !== accountGeneration) return;
          toast('已加入共同歌单');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('songs');
        }
      },
      { label: '取消', fn: null }
    ]);
  };

  if ($('sp-body')) $('sp-body').addEventListener('click', async e => {
    const gen = accountGeneration, targetConv = spaceState.conv;
    if (!targetConv) return;

    const tabBtn = e.target.closest('[data-sp-tab]');
    if (tabBtn) { spaceState.tab = tabBtn.dataset.spTab; renderSharedSpace(); return; }
    const fBtn = e.target.closest('[data-sp-f]');
    if (fBtn) { spaceState.filter = fBtn.dataset.spF; renderSharedSpace(); return; }
    const doneBtn = e.target.closest('[data-sp-toggle-done]');
    if (doneBtn) { spaceState.showDone = !spaceState.showDone; renderSharedSpace(); return; }

    const delBtn = e.target.closest('[data-sp-del]');
    if (delBtn) {
      try {
        await P2Api.softDeleteSpaceItem(targetConv, delBtn.dataset.spDel);
        if (gen !== accountGeneration) return;
        toast('已移除');
        if (spaceState.open && spaceState.conv === targetConv) openSharedSpace(spaceState.tab);
      } catch (err) { if (gen === accountGeneration) toast(err.message || '移除失败'); }
      return;
    }

    const urlBtn = e.target.closest('[data-sp-open-url]');
    if (urlBtn) { openWS(() => { if (gen === accountGeneration && window.ChatterSearch && window.ChatterSearch._read) window.ChatterSearch._read(urlBtn.dataset.spOpenUrl, urlBtn.dataset.spOpenT || ''); }); return; }

    const listenBtn = e.target.closest('[data-sp-listen]');
    if (listenBtn) {
      try { const d = JSON.parse(listenBtn.dataset.spListen || '{}'); closeSharedSpace(); P3Listen.startFromSong(targetConv, d); } catch (err) {}
      return;
    }
    const playBtn = e.target.closest('[data-sp-play]');
    if (playBtn) {
      try {
        const d = JSON.parse(playBtn.dataset.spPlay || '{}');
        if (d.src === 'bili' && d.bv) {
          openMusic(() => {
            if (gen !== accountGeneration || !window.ChatterMusic) return;
            if (window.ChatterMusic._bili) window.ChatterMusic._bili([Object.assign({ pic: d.art || '' }, d)], 0);
            if (window.ChatterMusic.open) window.ChatterMusic.open('bili');
          });
        } else if (d.src === 'local' || d.local) {
          toast('该歌曲为本机离线音频，仅可在原设备本地音乐中播放');
        } else if (d.id) {
          openMusic(() => {
            if (gen !== accountGeneration || !window.ChatterMusic) return;
            const track = Object.assign({ s: d.art || '', m: d.art || '', l: d.art || '' }, d);
            if (window.ChatterMusic._play) {
              window.ChatterMusic._play([track], 0);
              if (window.ChatterMusic.open) window.ChatterMusic.open('now');
            } else {
              toast('当前音乐播放接口暂不可用');
            }
          });
        } else {
          toast('该歌曲缺少可播音源标识（示例条目或暂不支持的外链音源），无法直接播放');
        }
      } catch (err) {}
      return;
    }

    const rsvpBtn = e.target.closest('[data-pl-rsvp]');
    if (rsvpBtn) {
      const pid = rsvpBtn.dataset.plId, rsvp = rsvpBtn.dataset.plRsvp, ver = Number(rsvpBtn.dataset.plV || 1);
      if (rsvp === 'proposed') {
        openForm('提出修改建议', [{ ph: '写下你的时间/地点建议', val: '', max: 200 }], async (v) => {
          if (gen !== accountGeneration) return '账号已切换';
          const tx = String(v[0] || '').trim(); if (!tx) return '请填写建议';
          await P2Api.respondPlan(targetConv, pid, 'proposed', ver, tx);
          if (gen === accountGeneration) {
            toast('已提交修改建议');
            if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid);
          }
          return '';
        });
      } else {
        try {
          await P2Api.respondPlan(targetConv, pid, rsvp, ver, '');
          if (gen !== accountGeneration) return;
          toast(rsvp === 'accepted' ? '已接受计划' : rsvp === 'pending' ? '已撤销接受' : '已标记暂不参加');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid);
        } catch (err) { if (gen === accountGeneration) toast(err.message || '操作失败'); }
      }
      return;
    }

    const actBtn = e.target.closest('[data-pl-act]');
    if (actBtn) {
      const pid = actBtn.dataset.plId, act = actBtn.dataset.plAct;
      const pl = (spaceState.plans || []).find(x => x.id === pid);
      if (!pl) return;
      try {
        if (act === 'edit') {
          openPlanEditor(targetConv, pl, '');
        } else if (act === 'adopt') {
          const propRecs = (pl.members || []).filter(m => m.rsvp === 'proposed' && m.proposal);
          const merged = propRecs.map(x => x.proposal).join('；');
          openPlanEditor(targetConv, pl, merged);
        } else if (act === 'confirm') {
          await P2Api.updatePlan(targetConv, pid, { status: 'confirmed' });
          if (gen !== accountGeneration) return;
          toast('计划已确认');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid);
        } else if (act === 'cancel') {
          await P2Api.updatePlan(targetConv, pid, { status: 'cancelled' });
          if (gen !== accountGeneration) return;
          toast('计划已取消');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid);
        } else if (act === 'reopen') {
          await P2Api.updatePlan(targetConv, pid, { status: 'open' });
          if (gen !== accountGeneration) return;
          toast('计划已重新开启（版本号已更新，需重新确认）');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid);
        } else if (act === 'done') {
          await P2Api.updatePlan(targetConv, pid, { status: 'done' });
          if (gen !== accountGeneration) return;
          openActs('计划已完成！要留下这次经历吗？（均由你主动选择，绝不自动公开）', [
            {
              label: '记入共同足迹', fn: async () => {
                if (gen !== accountGeneration) return;
                await P2Api.addSpaceItem(targetConv, { kind: 'footprint', title: pl.title, payload: { plan_id: pl.id, name: pl.title, note: (pl.place_json && pl.place_json.name) ? ('地点：' + pl.place_json.name) : '一次愉快的共同经历' } });
                if (gen === accountGeneration) {
                  toast('已记入共同足迹');
                  if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans');
                }
              }
            },
            {
              label: '生成朋友圈草稿（仅预填，不自动发）', fn: () => {
                if (gen !== accountGeneration) return;
                closeSharedSpace();
                const loc = (pl.place_json && pl.place_json.name) ? (' · ' + pl.place_json.name) : '';
                openMomentCompose('完成了共同计划：' + pl.title + loc + (pl.note ? ('\n' + pl.note) : ''));
              }
            },
            { label: '暂不记录', fn: () => { if (gen === accountGeneration && spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans'); } }
          ]);
        } else if (act === 'tofoot') {
          await P2Api.addSpaceItem(targetConv, { kind: 'footprint', title: pl.title, payload: { plan_id: pl.id, name: pl.title, note: (pl.place_json && pl.place_json.name) ? ('地点：' + pl.place_json.name) : '一次愉快的共同经历' } });
          if (gen !== accountGeneration) return;
          toast('已补记入共同足迹');
          if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans');
        } else if (act === 'simpeer') {
          if (!isP2Mock()) return;
          openActs('模拟对方回应（仅本地模拟数据，不影响账号隔离）', [
            { label: '模拟对方接受当前版本（v' + (pl.plan_version || 1) + '）', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.simulatePeerRespond(targetConv, pid, 'accepted', pl.plan_version, ''); if (gen === accountGeneration) { toast('已模拟对方接受当前版本'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid); } } catch (err) { if (gen === accountGeneration) toast(err.message || '模拟失败'); } } },
            { label: '模拟对方提出修改建议', fn: () => openForm('模拟对方修改建议（仅本地演示）', [{ ph: '例如：改到周日下午 4 点', val: '改到周日下午 4 点怎么样？', max: 200 }], async (v) => { if (gen !== accountGeneration) return '账号已切换'; const tx = String(v[0] || '').trim(); if (!tx) return '请填写建议'; await P2Api.simulatePeerRespond(targetConv, pid, 'proposed', pl.plan_version, tx); if (gen === accountGeneration) { toast('已模拟对方提出修改建议'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid); } return ''; }) },
            { label: '模拟对方撤销接受', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.simulatePeerRespond(targetConv, pid, 'pending', pl.plan_version, ''); if (gen === accountGeneration) { toast('已模拟对方撤销接受'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid); } } catch (err) { if (gen === accountGeneration) toast(err.message || '模拟失败'); } } },
            { label: '模拟对方暂不参加', fn: async () => { if (gen !== accountGeneration) return; try { await P2Api.simulatePeerRespond(targetConv, pid, 'declined', pl.plan_version, ''); if (gen === accountGeneration) { toast('已模拟对方暂不参加'); if (spaceState.open && spaceState.conv === targetConv) openSharedSpace('plans', pid); } } catch (err) { if (gen === accountGeneration) toast(err.message || '模拟失败'); } } },
            { label: '取消', fn: null }
          ]);
        } else if (act === 'poll') {
          if (isP2Mock()) {
            openActs('当前处于本地模拟模式\n发起地点投票会向当前真实聊天发送正式投票消息，是否转为真实操作？', [
              { label: '转为真实投票（发到当前聊天）', fn: () => { if (gen !== accountGeneration) return; closeSharedSpace(); openPollComposer(); } },
              { label: '仅留模拟模式（不发真实消息）', fn: () => toast('已留在本地模拟模式，未发送真实投票消息') },
              { label: '取消', fn: null }
            ]);
          } else {
            closeSharedSpace();
            openPollComposer();
          }
        } else if (act === 'map') {
          const gp = isGroupKey(targetConv), peer = p2PeerAccForConv(targetConv);
          if (isP2Mock()) {
            openActs('当前处于本地模拟模式\n打开地图 / 导航将进入真实导航模块（位置共享仍需你手动授权），是否转为真实操作？', [
              { label: '转为真实地图 / 导航', fn: () => { if (gen !== accountGeneration) return; closeSharedSpace(); gp ? openNavigation(null, null, false, '', true) : openNavigation(peer); } },
              { label: '仅留模拟模式（不启动导航）', fn: () => toast('已留在本地模拟模式，未启动真实导航或位置共享') },
              { label: '取消', fn: null }
            ]);
          } else {
            closeSharedSpace();
            gp ? openNavigation(null, null, false, '', true) : openNavigation(peer);
          }
        }
      } catch (err) { if (gen === accountGeneration) toast(err.message || '操作失败'); }
    }
  });
}
try { bindSharedSpaceUI(); } catch (e) {}
window.ChatterSpace = { open: openSharedSpace, close: closeSharedSpace, flags: P2_FLAGS, media: P2Media, api: P2Api };


/* ==================== Phase 3（8.3）：实时共同体验（一起听歌 + 统一轻量共同活动栏 + 共鸣标记） ==================== */
const P3_FLAGS = { listen_together_enabled: false, live_activity_bar_enabled: false };
function p3ListenOn() { return isP2Mock() || !!P3_FLAGS.listen_together_enabled; }
function p3ActivityOn() { return isP2Mock() || !!P3_FLAGS.live_activity_bar_enabled || p2SpaceOn() || p3ListenOn(); }

// 扩展 loadP2Flags 同步拉取阶段三开关（不破坏现有逻辑）
const _origLoadP2Flags = loadP2Flags;
loadP2Flags = async function () {
  await _origLoadP2Flags();
  if (!sb) return;
  try {
    const { data, error } = await sb.from('app_config').select('value').eq('key', 'phase3_flags').maybeSingle();
    if (!error && data && data.value && typeof data.value === 'object') Object.assign(P3_FLAGS, data.value);
  } catch (e) {}
};

// 一起听歌模块（8.3.1）：严格复用全局唯一 ChatterMusic、统一播放器事件协同、固定模拟模式生命周期、即时共鸣标记
const P3Listen = (() => {
  const mockKey = () => 'ch2p3mock:' + (S.uid || 'guest') + ':listen';
  let roomGen = 0;
  let state = {
    open: false,
    room: null,
    tickT: 0,
    ownedTrackKey: '', // 记录当前由一起听歌房间驱动播放的曲目标识，避免退出时误停无关个人音乐
    drivingPlayer: false
  };

  function trackKeyOf(song) {
    if (!song) return '';
    if (song.src === 'bili' && song.bv) return 'bili:' + song.bv;
    if (song.src === 'au' && song.id) return 'au:' + song.id;
    return '';
  }

  function isPlayerPlayingRoomTrack(room) {
    const r = room || state.room;
    const t = curTrack(r);
    const rk = trackKeyOf(t);
    if (!rk || !state.ownedTrackKey || rk !== state.ownedTrackKey) return false;
    const pb = window.ChatterMusic && window.ChatterMusic.getPlayback && window.ChatterMusic.getPlayback();
    if (!pb) return false;
    const pk = pb.src === 'bili' ? ('bili:' + (pb.bv || '')) : (pb.id ? ('au:' + pb.id) : '');
    return pk === rk;
  }

  function pauseRoomPlayerIfOwned(room) {
    if (isPlayerPlayingRoomTrack(room)) {
      if (window.ChatterMusic && window.ChatterMusic.pause) window.ChatterMusic.pause();
    }
    state.ownedTrackKey = '';
  }

  function persistMock() {
    const r = state.room;
    if (r && !r.isMock) return;
    if (!r && !isP2Mock()) return;
    try { LS.set(mockKey(), r ? Object.assign({}, r) : null); } catch (e) {}
  }

  function isActive() { return !!(state.room && state.room.status === 'active'); }
  function isOpen() { return !!state.open; }
  function getRoom() { return state.room; }

  function canControl(room) {
    const r = room || state.room;
    if (!r) return false;
    const me = ME() || 'me';
    return r.host === me || r.controlMode === 'collaborative';
  }

  function curTrack(room) {
    const r = room || state.room;
    if (!r || !Array.isArray(r.queue) || !r.queue.length) return null;
    const i = Math.max(0, Math.min(r.idx || 0, r.queue.length - 1));
    return r.queue[i] || null;
  }

  function estimatedPos(room) {
    const r = room || state.room;
    if (!r) return 0;
    const t = curTrack(r);
    if (!t || t.src !== 'au') return 0;
    const pb = window.ChatterMusic && window.ChatterMusic.getPlayback && window.ChatterMusic.getPlayback();
    if (pb && pb.id && pb.id === t.id && Number.isFinite(pb.currentTime)) return pb.currentTime;
    const base = Number(r.anchorPos) || 0;
    if (!r.playing || !r.anchorAt) return base;
    const elapsed = Math.max(0, (Date.now() - r.anchorAt) / 1000);
    const dur = Number(t.d) || 0;
    return dur > 0 ? Math.min(dur, base + elapsed) : (base + elapsed);
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function normalizeSong(raw) {
    if (!raw || !raw.t) return null;
    if (raw.src === 'local' || raw.local) return { src: 'local', local: true, t: String(raw.t), a: String(raw.a || ''), id: String(raw.id || '') };
    if (raw.src === 'bili' && raw.bv) return { src: 'bili', bv: String(raw.bv), t: String(raw.t), a: String(raw.rawA || raw.a || ''), art: String(raw.art || '') };
    if (raw.id) return { src: 'au', id: String(raw.id), t: String(raw.t), a: String(raw.a || ''), art: String(raw.art || ''), d: Number(raw.d) || 0, mir: Array.isArray(raw.mir) ? raw.mir : [], p: String(raw.p || '') };
    return { src: 'demo', t: String(raw.t), a: String(raw.a || ''), art: String(raw.art || '') };
  }

  function recordHistory(song) {
    if (!state.room || !song || !song.t) return;
    const key = (song.src || '') + ':' + (song.id || song.bv || song.t);
    if (!state.room.history.some(x => ((x.src || '') + ':' + (x.id || x.bv || x.t)) === key)) {
      state.room.history.push(song);
    }
  }

  // 严格复用全局唯一 ChatterMusic：通过 seekTo(sec, id) 等待媒体 loadedmetadata 就绪后恢复进度，不依赖固定 600ms 延迟
  function drivePlayer(song, seekSec, shouldPlay) {
    if (!song || !state.room) return false;
    const myRoomGen = roomGen, myAccGen = accountGeneration;
    if (song.src === 'local' || song.local) {
      toast('本地音乐仅可在原设备播放，系统不会上传你的私人音频');
      return false;
    }
    if (song.src === 'bili' && song.bv) {
      if (shouldPlay) {
        state.ownedTrackKey = 'bili:' + song.bv;
        state.room.detachedNote = '';
        state.room.playError = '';
        openMusic(() => {
          if (myRoomGen !== roomGen || myAccGen !== accountGeneration || !window.ChatterMusic) return;
          state.drivingPlayer = true;
          try { if (window.ChatterMusic._bili) window.ChatterMusic._bili([Object.assign({ pic: song.art || '' }, song)], 0); }
          finally { state.drivingPlayer = false; }
        });
      }
      return true;
    }
    if (song.src === 'au' && song.id) {
      if (shouldPlay) {
        state.ownedTrackKey = 'au:' + song.id;
        state.room.detachedNote = '';
        state.room.playError = '';
        openMusic(() => {
          if (myRoomGen !== roomGen || myAccGen !== accountGeneration || !window.ChatterMusic) return;
          const track = Object.assign({ s: song.art || '', m: song.art || '', l: song.art || '' }, song);
          state.drivingPlayer = true;
          try {
            if (window.ChatterMusic._play) window.ChatterMusic._play([track], 0);
            if (seekSec > 0.5 && window.ChatterMusic.seekTo) window.ChatterMusic.seekTo(seekSec, song.id);
          } finally { state.drivingPlayer = false; }
        });
      } else {
        pauseRoomPlayerIfOwned();
      }
      return true;
    }
    state.ownedTrackKey = '';
    toast('当前条目缺少可播音源标识（示例条目），仅展示同步状态演示');
    return false;
  }

  function startTick() {
    clearInterval(state.tickT);
    state.tickT = setInterval(() => {
      if (!state.room) { clearInterval(state.tickT); state.tickT = 0; return; }
      if (state.open) paintProgress();
    }, 1000);
  }

  function paintProgress() {
    const el = $('lt-prog');
    if (!el || !state.room) return;
    const r = state.room;
    const t = curTrack(r);
    if (!t) { el.textContent = '队列为空'; return; }
    if (r.playError) { el.textContent = r.playError; return; }
    if (r.detachedNote) { el.textContent = r.detachedNote; return; }
    if (t.src === 'bili') { el.textContent = 'B 站音源 · 受内嵌播放限制，仅同步换集与起点（不支持精准时间戳同步）'; return; }
    if (t.src === 'local') { el.textContent = '本地音频 · 仅本机可播放'; return; }
    const pos = estimatedPos(r);
    const dur = Number(t.d) || 0;
    const prefix = r.buffering ? '正在缓冲… · ' : (r.playing ? '播放中 · ' : '已暂停 · ');
    el.textContent = prefix + fmtSec(pos) + (dur > 0 ? (' / ' + fmtSec(dur)) : '') + (r.isMock ? '（本地模拟进度）' : '');
  }

  function createRoom(convKey, initialSong) {
    const me = ME() || 'me';
    const gp = isGroupKey(convKey);
    const peerAcc = gp ? 'mock_peer_member' : (p2PeerAccForConv(convKey) || 'mock_peer');
    const peerLabel = gp ? '群友' : (peerAcc === 'mock_peer' ? '模拟对方' : peerName(peerAcc));
    const queue = [];
    const norm = normalizeSong(initialSong);
    if (norm && norm.src === 'local') {
      toast('本地音乐仅本机可播放，不能用于跨设备一起听歌');
      return null;
    }
    if (norm) queue.push(norm);
    else {
      const cur = window.ChatterMusic && window.ChatterMusic.now && window.ChatterMusic.now();
      const curNorm = normalizeSong(cur);
      if (curNorm && curNorm.src !== 'local') queue.push(curNorm);
    }
    roomGen++;
    const fixedMock = !!isP2Mock();
    state.room = {
      id: uuid(),
      gen: roomGen,
      accountGen: accountGeneration,
      isMock: fixedMock,
      conv: convKey,
      convTitle: gp ? grpName(convKey) : peerName(p2PeerAccForConv(convKey)),
      host: me,
      controlMode: 'collaborative',
      status: 'active',
      members: [
        { acc: me, name: nickOf(me) || '我', state: 'joined', _sim: false },
        { acc: peerAcc, name: peerLabel, state: 'invited', _sim: fixedMock }
      ],
      queue,
      idx: 0,
      playing: queue.length > 0,
      buffering: false,
      playError: '',
      detachedNote: '',
      anchorAt: Date.now(),
      anchorPos: 0,
      offline: typeof navigator !== 'undefined' && navigator.onLine === false,
      history: [],
      resonances: [],
      _mock: fixedMock
    };
    if (queue[0]) {
      recordHistory(queue[0]);
      drivePlayer(queue[0], 0, true);
    }
    persistMock();
    startTick();
    P3Activity.refresh();
    return state.room;
  }

  // 统一所有入口的房间打开与跨会话切换确认机制
  function open(convKey, initialSong) {
    if (!p3ListenOn()) { toast('可在「我 -> 隐私与安全」开启本地模拟体验一起听歌'); return; }
    const targetConv = convKey || S.conv;
    if (!targetConv || targetConv === SELF_KEY()) { toast('请先打开一个私聊或群聊再发起一起听歌'); return; }
    const norm = initialSong ? normalizeSong(initialSong) : null;
    if (norm && norm.src === 'local') {
      toast('本地音乐仅本机可播放，不能用于一起听歌');
      return;
    }
    if (state.room && state.room.status === 'active' && state.room.conv !== targetConv) {
      const myRoomGen = roomGen, myAccGen = accountGeneration;
      openActs('当前正在「' + (state.room.convTitle || '另一会话') + '」一起听歌，要切换到当前会话吗？', [
        { label: '切换到当前会话一起听', fn: () => { if (myRoomGen !== roomGen || myAccGen !== accountGeneration) return; stopRoomInternal(true); open(targetConv, norm); } },
        { label: '回到原听歌房间', fn: () => { if (myRoomGen !== roomGen || myAccGen !== accountGeneration) return; open(state.room.conv); } },
        { label: '取消', fn: null }
      ]);
      return;
    }
    if (!state.room) {
      if (isP2Mock()) {
        const saved = LS.get(mockKey(), null);
        if (saved && saved.conv === targetConv && saved.status === 'active' && saved.isMock !== false) {
          roomGen++;
          state.room = Object.assign({}, saved, { gen: roomGen, accountGen: accountGeneration, isMock: true });
        }
      }
      if (!state.room) {
        const created = createRoom(targetConv, norm);
        if (!created) return;
      } else if (norm) {
        addSong(norm, true);
      }
    } else if (norm) {
      addSong(norm, true);
    }
    state.open = true;
    const v = $('listen-view');
    if (v) { v.classList.add('active'); v.setAttribute('aria-hidden', 'false'); }
    startTick();
    render();
    P3Activity.refresh();
  }

  function startFromSong(convKey, song) {
    open(convKey, song);
  }

  function minimize() {
    state.open = false;
    const v = $('listen-view');
    if (v) { v.classList.remove('active'); v.setAttribute('aria-hidden', 'true'); }
    P3Activity.refresh();
  }

  function addSong(rawSong, playNow) {
    if (!state.room) return false;
    const norm = normalizeSong(rawSong);
    if (!norm) { toast('未识别到有效歌曲信息'); return false; }
    if (norm.src === 'local') { toast('本地音频仅限本机播放，不会加入共同听歌队列'); return false; }
    state.room.queue.push(norm);
    if (playNow || state.room.queue.length === 1) {
      state.room.idx = state.room.queue.length - 1;
      state.room.playing = true;
      state.room.buffering = false;
      state.room.playError = '';
      state.room.detachedNote = '';
      state.room.anchorAt = Date.now();
      state.room.anchorPos = 0;
      recordHistory(norm);
      drivePlayer(norm, 0, true);
    }
    persistMock();
    render();
    P3Activity.refresh();
    return true;
  }

  function togglePlay() {
    if (!state.room) return;
    if (!canControl()) { toast('当前房间为「仅房主控播」，你可以继续推荐加歌'); return; }
    const t = curTrack();
    if (!t) { toast('播放队列还是空的，先添加一首歌吧'); return; }
    if (state.room.playing && !state.room.detachedNote) {
      state.room.anchorPos = estimatedPos();
      state.room.playing = false;
      state.room.buffering = false;
      state.room.anchorAt = Date.now();
      pauseRoomPlayerIfOwned();
    } else {
      state.room.playing = true;
      state.room.playError = '';
      state.room.detachedNote = '';
      state.room.anchorAt = Date.now();
      drivePlayer(t, state.room.anchorPos, true);
    }
    persistMock();
    render();
    P3Activity.refresh();
  }

  function skip(delta) {
    if (!state.room || !state.room.queue.length) return;
    if (!canControl()) { toast('当前房间为「仅房主控播」'); return; }
    const len = state.room.queue.length;
    state.room.idx = ((state.room.idx || 0) + delta + len) % len;
    state.room.playing = true;
    state.room.buffering = false;
    state.room.playError = '';
    state.room.detachedNote = '';
    state.room.anchorAt = Date.now();
    state.room.anchorPos = 0;
    const t = curTrack();
    recordHistory(t);
    drivePlayer(t, 0, true);
    persistMock();
    render();
    P3Activity.refresh();
  }

  // 严格协调队列移除与当前播放曲目：移除前面条目修正 idx 不漂移；移除当前条目同步切换或停止真实播放器
  function removeQueueAt(i) {
    if (!state.room || i < 0 || i >= state.room.queue.length) return;
    if (!canControl()) { toast('当前房间为「仅房主控播」'); return; }
    const r = state.room;
    const wasCurrent = i === r.idx;
    const wasPlaying = r.playing;
    const wasOwned = isPlayerPlayingRoomTrack(r);
    r.queue.splice(i, 1);
    if (!r.queue.length) {
      r.idx = 0;
      r.playing = false;
      r.buffering = false;
      r.anchorPos = 0;
      if (wasOwned && window.ChatterMusic && window.ChatterMusic.pause) window.ChatterMusic.pause();
      state.ownedTrackKey = '';
    } else if (i < r.idx) {
      r.idx = Math.max(0, r.idx - 1);
    } else if (wasCurrent) {
      r.idx = Math.min(i, r.queue.length - 1);
      r.anchorAt = Date.now();
      r.anchorPos = 0;
      r.playError = '';
      r.detachedNote = '';
      const nextTrack = curTrack(r);
      if (wasPlaying && nextTrack) {
        recordHistory(nextTrack);
        drivePlayer(nextTrack, 0, true);
      } else {
        pauseRoomPlayerIfOwned(r);
      }
    }
    persistMock();
    render();
    P3Activity.refresh();
  }

  // 升级共鸣标记：点击立即记录歌曲与真实时间戳（不先弹输入框打断），B 站诚实降级不虚构时间戳
  function addResonance(note) {
    if (!state.room) return null;
    const t = curTrack();
    if (!t) { toast('当前没有正在听的歌曲'); return null; }
    const hasExactTime = t.src === 'au';
    const sec = hasExactTime ? Math.floor(estimatedPos()) : null;
    const rec = {
      id: uuid(),
      song: t.t,
      src: t.src || 'demo',
      trackId: t.id || '',
      bv: t.bv || '',
      sec,
      note: String(note || '').trim().slice(0, 120),
      by: nickOf(ME()) || '我',
      at: new Date().toISOString()
    };
    state.room.resonances.push(rec);
    persistMock();
    toast(hasExactTime ? ('已记下这一刻共鸣 · ' + t.t + '（' + fmtSec(sec) + '）') : ('已记下此刻共鸣 · ' + t.t + '（B 站/示例音源不记录精准秒数）'));
    render();
    return rec;
  }

  function updateResonanceNote(resoId, note) {
    if (!state.room) return false;
    const rec = (state.room.resonances || []).find(x => x.id === resoId);
    if (!rec) return false;
    rec.note = String(note || '').trim().slice(0, 120);
    persistMock();
    render();
    return true;
  }

  function jumpToResonance(resoId) {
    if (!state.room) return false;
    const rec = (state.room.resonances || []).find(x => x.id === resoId);
    if (!rec) return false;
    if (rec.src !== 'au' || rec.sec == null || !rec.trackId) {
      toast('该音源不支持精准时间戳跳转（B 站或示例条目）');
      return false;
    }
    if (!canControl()) { toast('当前房间为「仅房主控播」，暂不可跳转共同进度'); return false; }
    const r = state.room;
    const cur = curTrack(r);
    if (cur && cur.id === rec.trackId) {
      r.anchorPos = rec.sec;
      r.anchorAt = Date.now();
      r.playing = true;
      r.detachedNote = '';
      if (isPlayerPlayingRoomTrack(r) && window.ChatterMusic && window.ChatterMusic.seekTo) {
        window.ChatterMusic.seekTo(rec.sec, rec.trackId);
      } else {
        drivePlayer(cur, rec.sec, true);
      }
      persistMock();
      toast('已回到共鸣时刻 ' + fmtSec(rec.sec));
      render();
      return true;
    }
    const qi = r.queue.findIndex(x => x.id === rec.trackId);
    if (qi >= 0) {
      r.idx = qi;
      r.anchorPos = rec.sec;
      r.anchorAt = Date.now();
      r.playing = true;
      r.detachedNote = '';
      drivePlayer(r.queue[qi], rec.sec, true);
      persistMock();
      toast('已切回《' + rec.song + '》并定位到 ' + fmtSec(rec.sec));
      render();
      return true;
    }
    toast('该歌曲已不在当前播放队列中');
    return false;
  }

  function toggleControlMode() {
    if (!state.room) return;
    if (state.room.host !== (ME() || 'me')) { toast('仅房主可切换控播权限'); return; }
    state.room.controlMode = state.room.controlMode === 'collaborative' ? 'host_only' : 'collaborative';
    persistMock();
    toast(state.room.controlMode === 'collaborative' ? '已切换为「共同控播」' : '已切换为「仅房主控播」');
    render();
  }

  function simulatePeerAction(kind) {
    if (!state.room || !state.room.isMock || !isP2Mock()) return;
    const r = state.room;
    const peer = r.members.find(m => m.acc !== (ME() || 'me'));
    if (kind === 'accept' && peer) { peer.state = 'joined'; toast('模拟对方已接受邀请并加入房间'); }
    else if (kind === 'decline' && peer) { peer.state = 'declined'; toast('模拟对方暂不加入'); }
    else if (kind === 'leave' && peer) { peer.state = 'left'; toast('模拟对方已退出房间'); }
    else if (kind === 'rejoin' && peer) { peer.state = 'joined'; toast('模拟对方已重新加入并校准进度'); }
    else if (kind === 'add') {
      r.queue.push({ src: 'demo', t: '夜空中最亮的星（对方模拟点歌）', a: '模拟加歌示例（无真实播源）' });
      toast('模拟对方往队列里加了一首歌');
    } else if (kind === 'offline') {
      r.offline = !r.offline;
      toast(r.offline ? '已模拟网络断开（点「重新连接」可校准恢复）' : '已模拟网络恢复并重新校准');
    }
    persistMock();
    render();
    P3Activity.refresh();
  }

  function stopRoomInternal(silent) {
    roomGen++;
    clearInterval(state.tickT); state.tickT = 0;
    const prevRoom = state.room;
    if (prevRoom && prevRoom.playing) pauseRoomPlayerIfOwned(prevRoom);
    else state.ownedTrackKey = '';
    state.room = null;
    state.open = false;
    const v = $('listen-view');
    if (v) { v.classList.remove('active'); v.setAttribute('aria-hidden', 'true'); }
    if (prevRoom && prevRoom.isMock) {
      try { LS.set(mockKey(), null); } catch (e) {}
    }
    P3Activity.refresh();
    if (!silent) toast('已退出一起听歌');
  }

  // 关闭本地模拟开关时明确结束正在进行的模拟房间，防止模拟数据继续运行或串入正式通道
  function onMockDisabled() {
    if (state.room && state.room.isMock) {
      stopRoomInternal(true);
      toast('已关闭本地模拟，正在进行的模拟听歌房间已同步结束');
    }
  }

  function requestLeave() {
    if (!state.room) return;
    const r = state.room;
    const me = ME() || 'me';
    const others = (r.members || []).filter(m => m.acc !== me && m.state === 'joined');
    const roomSnap = {
      isMock: !!r.isMock,
      conv: r.conv,
      hist: (r.history || []).slice(),
      resos: (r.resonances || []).slice()
    };
    const myRoomGen = roomGen, myAccGen = accountGeneration;

    const assertWriteModeSafe = () => {
      if (myAccGen !== accountGeneration) return false;
      if (roomSnap.isMock && !isP2Mock()) {
        toast('模拟模式已关闭，模拟房间的记录不会写入正式共同空间');
        return false;
      }
      return true;
    };

    const finishWithRecap = () => {
      if (myAccGen !== accountGeneration || myRoomGen !== roomGen) return;
      stopRoomInternal(true);
      if (!roomSnap.hist.length && !roomSnap.resos.length) { toast('已结束一起听歌'); return; }
      const acts = [];
      if (roomSnap.hist.length && p2SpaceOn() && (!roomSnap.isMock || isP2Mock())) {
        acts.push({
          label: '把本次听过的 ' + roomSnap.hist.length + ' 首歌加入共同歌单', fn: async () => {
            if (!assertWriteModeSafe()) return;
            for (const s of roomSnap.hist) {
              try { await P2Api.addSpaceItem(roomSnap.conv, { kind: 'song', title: s.t, payload: s }); } catch (e) {}
            }
            if (myAccGen === accountGeneration) toast('已将听过的歌曲加入共同歌单');
          }
        });
      }
      if (roomSnap.resos.length && p2SpaceOn() && (!roomSnap.isMock || isP2Mock())) {
        acts.push({
          label: '把 ' + roomSnap.resos.length + ' 条共鸣瞬间存为共同回忆', fn: async () => {
            if (!assertWriteModeSafe()) return;
            const text = roomSnap.resos.map(x => '「' + x.song + '」' + (x.sec != null ? (' ' + fmtSec(x.sec)) : '') + (x.note ? ('：' + x.note) : '（心有灵犀的一刻）')).join('\n');
            await P2Api.addSpaceItem(roomSnap.conv, { kind: 'memory', title: '一起听歌的共鸣瞬间', payload: { text } });
            if (myAccGen === accountGeneration) toast('已存入共同空间的聊天回忆');
          }
        });
      }
      acts.push({
        label: '生成朋友圈草稿（仅预填，不自动发）', fn: () => {
          if (myAccGen !== accountGeneration) return;
          const names = roomSnap.hist.slice(0, 4).map(x => '《' + x.t + '》').join('、');
          const draft = '刚刚一起听歌' + (names ? ('：' + names) : '') + (roomSnap.resos.length ? ('\n记下了 ' + roomSnap.resos.length + ' 个动人瞬间。') : '');
          openMomentCompose(draft);
        }
      });
      acts.push({ label: '直接结束', fn: () => toast('已结束一起听歌') });
      openActs('一起听歌已结束，要留存这次记录吗？（全部由你主动决定）', acts);
    };

    if (r.host === me && others.length) {
      openActs('你是当前房主，要如何退出？', [
        {
          label: '移交房主给 ' + others[0].name + ' 并退出', fn: () => {
            if (myAccGen !== accountGeneration || myRoomGen !== roomGen || !state.room) return;
            state.room.host = others[0].acc;
            const m = state.room.members.find(x => x.acc === me);
            if (m) m.state = 'left';
            finishWithRecap();
          }
        },
        { label: '直接结束整个听歌房间', danger: true, fn: finishWithRecap },
        { label: '继续一起听', fn: null }
      ]);
    } else {
      finishWithRecap();
    }
  }

  // 处理来自全局唯一 ChatterMusic 的真实播放状态事件（结束、失败、缓冲、系统暂停、打断、个人切歌）
  function handleMusicEv(detail) {
    if (!detail || !state.room || state.room.status !== 'active') return;
    const r = state.room;
    const t = curTrack(r);
    const rk = trackKeyOf(t);
    const ek = detail.src === 'bili' ? ('bili:' + (detail.bv || '')) : (detail.id ? ('au:' + detail.id) : '');

    if (detail.type === 'trackchange') {
      if (!state.drivingPlayer && rk && ek && ek !== rk) {
        state.ownedTrackKey = '';
        r.playing = false;
        r.buffering = false;
        r.detachedNote = '播放器已切到个人音乐，点「播放」可回到共同房间';
        persistMock();
        if (state.open) render();
        P3Activity.refresh();
      }
      return;
    }

    if (!rk || !ek || rk !== ek) return;
    if (detail.type === 'waiting') {
      r.buffering = true;
      if (state.open) paintProgress();
    } else if (detail.type === 'play' || detail.type === 'playing') {
      r.buffering = false;
      r.playError = '';
      r.detachedNote = '';
      r.playing = true;
      r.anchorAt = Date.now();
      if (Number.isFinite(detail.currentTime)) r.anchorPos = detail.currentTime;
      if (state.open) render();
      P3Activity.refresh();
    } else if (detail.type === 'pause') {
      r.buffering = false;
      r.playing = false;
      r.anchorAt = Date.now();
      if (Number.isFinite(detail.currentTime)) r.anchorPos = detail.currentTime;
      persistMock();
      if (state.open) render();
      P3Activity.refresh();
    } else if (detail.type === 'error') {
      r.buffering = false;
      r.playing = false;
      r.playError = '当前歌曲播放失败，可尝试切下一首';
      persistMock();
      if (state.open) render();
      P3Activity.refresh();
    } else if (detail.type === 'ended') {
      r.buffering = false;
      if (canControl(r) && r.queue.length > 1) {
        skip(1);
      } else {
        r.playing = false;
        r.anchorPos = 0;
        r.anchorAt = Date.now();
        persistMock();
        if (state.open) render();
        P3Activity.refresh();
      }
    }
  }

  function teardown() {
    stopRoomInternal(true);
  }

  function render() {
    const bd = $('lt-body');
    if (!bd || !state.open || !state.room) return;
    const r = state.room;
    const t = curTrack(r);
    const me = ME() || 'me';
    const isHost = r.host === me;
    const memMap = { joined: '在线共听', invited: '已邀请', declined: '暂未加入', left: '已退出' };
    const memHtml = (r.members || []).map(m => '<span class="lt-mem' + (m.state === 'joined' ? ' on' : '') + '">' + esc(m.name) + (m.acc === r.host ? '（房主）' : '') + ' · ' + esc(memMap[m.state] || m.state) + '</span>').join('');
    const srcNote = !t ? '添加歌曲开始一起听' : t.src === 'bili' ? 'B 站音源 · 受内嵌 iframe 限制，仅同步选集与起点，不虚构精准时间戳同步' : t.src === 'au' ? ('在线音源' + (r.isMock ? ' · 本地模拟房间（非跨设备真实同步）' : ' · 实时状态与进度同步')) : '示例条目 · 无真实播源，仅演示队列与状态流转';

    let html = '';
    if (r.isMock) html += '<div class="sp-mock-bar on" style="border-radius:12px"><span>本地模拟一起听歌 · 模式已锁定，不向真实好友发消息，不写入正式库</span></div>';
    if (r.offline) html += '<div class="sp-trip-note" style="color:var(--danger)">当前网络已断开 · <button type="button" style="color:var(--accent);font-weight:700" data-lt-act="reconnect">重新连接并校准</button></div>';

    html += '<div class="sp-card lt-hero">'
      + '<div class="sp-card-top"><div><div class="sp-card-title" style="font-size:16px">' + esc(t ? t.t : '还没有播放歌曲') + '</div><div class="sp-card-sub">' + esc(t ? (t.a || '') : '点下方「加歌」或从聊天音乐卡片发起') + '</div></div><span class="sp-card-tag pri">' + esc(r.controlMode === 'collaborative' ? '共同控播' : '仅房主控播') + '</span></div>'
      + '<div class="sp-card-sub" id="lt-prog"></div>'
      + '<div class="sp-trip-note">' + esc(srcNote) + '</div>'
      + '<div class="lt-mems">' + memHtml + '</div>'
      + '<div class="sp-card-acts">'
      + '<button type="button" class="pri" data-lt-act="toggle">' + (r.playing && !r.detachedNote ? '暂停' : '播放') + '</button>'
      + '<button type="button" data-lt-act="next">切下一首</button>'
      + '<button type="button" class="warm" data-lt-act="resonance">记下这一刻共鸣</button>'
      + '<button type="button" data-lt-act="add">加歌</button>'
      + (isHost ? '<button type="button" data-lt-act="mode">切换控播权</button>' : '')
      + (r.isMock ? '<button type="button" class="sim" data-lt-act="simpeer">模拟对方回应</button>' : '')
      + '</div></div>';

    if (r.resonances && r.resonances.length) {
      html += '<div class="sp-sec-h">本次共鸣瞬间（' + r.resonances.length + ' · 点击可补短评或回到对应位置）</div><div class="sp-list">'
        + r.resonances.slice(-8).reverse().map(x => {
          const canJump = x.src === 'au' && x.sec != null && x.trackId;
          return '<div class="sp-card lt-reso-card"><div class="sp-card-top"><div class="sp-card-title">' + esc(x.song) + (x.sec != null ? (' · ' + fmtSec(x.sec)) : ' · 时刻标记') + '</div><span class="sp-card-tag warm">' + (canJump ? '共鸣 · 可回跳' : '共鸣标记') + '</span></div>'
            + '<div class="sp-card-sub">' + esc(x.note ? (x.by + '：' + x.note) : (x.by + ' 记下了这一刻（可随时补充短评）')) + '</div>'
            + '<div class="sp-card-acts">'
            + (canJump ? '<button type="button" class="pri" data-lt-reso-jump="' + esc(x.id) + '">回到 ' + fmtSec(x.sec) + '</button>' : '')
            + '<button type="button" data-lt-reso-note="' + esc(x.id) + '">' + (x.note ? '改短评' : '补一句短评') + '</button>'
            + '</div></div>';
        }).join('')
        + '</div>';
    }

    html += '<div class="sp-sec-h">共同播放队列（' + r.queue.length + '）</div>';
    if (!r.queue.length) {
      html += '<div class="sp-empty">队列还是空的。<br>可加入当前正在听的歌，或从共同歌单、聊天音乐卡片一键加入。</div>';
    } else {
      html += '<div class="sp-list">' + r.queue.map((q, i) => '<div class="sp-card"' + (i === r.idx ? ' style="border-color:var(--accent)"' : '') + '><div class="sp-card-top"><div><div class="sp-card-title">' + esc(q.t) + '</div><div class="sp-card-sub">' + esc((q.a ? q.a + ' · ' : '') + p2SongSrcLabel(q)) + '</div></div><span class="sp-card-tag ' + (i === r.idx ? 'ok' : '') + '">' + (i === r.idx ? '当前' : ('#' + (i + 1))) + '</span></div><div class="sp-card-acts"><button type="button" data-lt-pick="' + i + '">播这首</button>' + (p2SpaceOn() && (!r.isMock || isP2Mock()) ? '<button type="button" data-lt-save="' + i + '">加入共同歌单</button>' : '') + (canControl() ? '<button type="button" class="danger" data-lt-rm="' + i + '">移出</button>' : '') + '</div></div>').join('') + '</div>';
    }

    bd.innerHTML = html;
    paintProgress();
  }

  function bindUI() {
    if ($('lt-min')) $('lt-min').onclick = minimize;
    if ($('lt-leave')) $('lt-leave').onclick = requestLeave;
    const lv = $('listen-view');
    if (lv) {
      let sw = null;
      lv.addEventListener('touchstart', e => { const t = e.touches && e.touches[0]; sw = state.open && e.touches.length === 1 && t && t.clientX <= 18 ? { x: t.clientX, y: t.clientY } : null; }, { passive: true });
      lv.addEventListener('touchend', e => { const t = e.changedTouches && e.changedTouches[0]; if (sw && t && t.clientX - sw.x >= 64 && Math.abs(t.clientY - sw.y) < 40) minimize(); sw = null; }, { passive: true });
    }
    if ($('lt-body')) $('lt-body').addEventListener('click', async e => {
      const gen = accountGeneration, myRoomGen = roomGen;
      const jumpBtn = e.target.closest('[data-lt-reso-jump]');
      if (jumpBtn) { jumpToResonance(jumpBtn.dataset.ltResoJump); return; }
      const noteBtn = e.target.closest('[data-lt-reso-note]');
      if (noteBtn && state.room) {
        const rid = noteBtn.dataset.ltResoNote;
        const curRec = (state.room.resonances || []).find(x => x.id === rid);
        if (!curRec) return;
        openForm('补充共鸣短评', [{ ph: '写一句当时的感受', val: curRec.note || '', max: 120 }], v => {
          if (gen !== accountGeneration || myRoomGen !== roomGen) return '房间已变化';
          updateResonanceNote(rid, v[0]);
          toast('已更新短评');
          return '';
        });
        return;
      }
      const pick = e.target.closest('[data-lt-pick]');
      if (pick && state.room) {
        if (!canControl()) { toast('当前房间为「仅房主控播」'); return; }
        state.room.idx = +pick.dataset.ltPick;
        state.room.playing = true; state.room.buffering = false; state.room.playError = ''; state.room.detachedNote = '';
        state.room.anchorAt = Date.now(); state.room.anchorPos = 0;
        const t = curTrack(); recordHistory(t); drivePlayer(t, 0, true); persistMock(); render(); P3Activity.refresh(); return;
      }
      const rm = e.target.closest('[data-lt-rm]');
      if (rm) { removeQueueAt(+rm.dataset.ltRm); return; }
      const sv = e.target.closest('[data-lt-save]');
      if (sv && state.room) {
        if (state.room.isMock && !isP2Mock()) { toast('模拟模式已关闭，模拟房间曲目不会写入正式歌单'); return; }
        const s = state.room.queue[+sv.dataset.ltSave];
        if (!s) return;
        try { await P2Api.addSpaceItem(state.room.conv, { kind: 'song', title: s.t, payload: s }); if (gen === accountGeneration) toast('已加入共同歌单'); }
        catch (err) { if (gen === accountGeneration) toast(err.message || '加入失败'); }
        return;
      }
      const act = e.target.closest('[data-lt-act]');
      if (!act) return;
      const k = act.dataset.ltAct;
      if (k === 'toggle') togglePlay();
      else if (k === 'next') skip(1);
      else if (k === 'mode') toggleControlMode();
      else if (k === 'reconnect' && state.room) { state.room.offline = false; persistMock(); toast('已重新连接并校准播放状态'); render(); }
      else if (k === 'resonance') {
        // 立即记录当前歌曲与时间戳，不先弹输入框打断听歌
        addResonance('');
      } else if (k === 'add') {
        const addActs = [
          {
            label: '加入当前正在播放的歌', fn: () => {
              if (gen !== accountGeneration || myRoomGen !== roomGen) return;
              const cur = window.ChatterMusic && window.ChatterMusic.now && window.ChatterMusic.now();
              if (!cur || !cur.t) { toast('当前没有正在播放的歌曲'); return; }
              addSong(cur, false);
            }
          },
          { label: '去音乐模块选一首歌', fn: () => { minimize(); openMusic(); } }
        ];
        if (state.room && state.room.isMock) {
          addActs.push({ label: '添加模拟演示歌曲（仅本地测试）', fn: () => { if (gen === accountGeneration && myRoomGen === roomGen) addSong({ src: 'demo', t: '晴天（模拟队列曲目）', a: '本地模拟演示' }, false); } });
        }
        addActs.push({ label: '取消', fn: null });
        openActs('添加歌曲到一起听歌队列', addActs);
      } else if (k === 'simpeer') {
        openActs('模拟对方回应（仅本地模拟房间）', [
          { label: '模拟对方接受并加入', fn: () => simulatePeerAction('accept') },
          { label: '模拟对方往队列加歌', fn: () => simulatePeerAction('add') },
          { label: '模拟对方拒绝邀请', fn: () => simulatePeerAction('decline') },
          { label: '模拟对方退出后重新加入', fn: () => simulatePeerAction('rejoin') },
          { label: '切换模拟断网 / 恢复', fn: () => simulatePeerAction('offline') },
          { label: '取消', fn: null }
        ]);
      }
    });
    window.addEventListener('chatter-music-ev', e => handleMusicEv(e && e.detail));
    window.addEventListener('offline', () => { if (state.room) { state.room.offline = true; if (state.open) render(); } });
    window.addEventListener('online', () => { if (state.room) { state.room.offline = false; if (state.open) render(); } });
  }

  return { open, startFromSong, minimize, isActive, isOpen, getRoom, canControl, curTrack, addSong, togglePlay, skip, removeQueueAt, addResonance, updateResonanceNote, jumpToResonance, toggleControlMode, simulatePeerAction, requestLeave, teardown, onMockDisabled, handleMusicEv, bindUI, normalizeSong, estimatedPos };
})();

// 统一轻量共同活动栏：无活动时完全隐藏（0 空间占用），有活动时自然浮现并可进入详情/最小化/退出
const P3Activity = (() => {
  function hide() {
    const bar = $('chat-act-bar');
    if (bar) { bar.classList.remove('on'); bar.innerHTML = ''; }
  }

  function collect() {
    if (!S.conv || !p3ActivityOn()) return [];
    const list = [];
    // 1. 正在一起听歌（即使切到其他聊天也保留提示，不中断播放）
    const lr = P3Listen.getRoom();
    if (lr && lr.status === 'active') {
      const t = P3Listen.curTrack(lr);
      const same = lr.conv === S.conv;
      list.push({
        type: 'listen',
        badge: '一起听歌',
        text: (t ? t.t : '等待点歌') + (same ? '' : (' · ' + (lr.convTitle || '另一会话'))),
        primaryLabel: '展开',
        secondaryLabel: lr.playing ? '暂停' : '播放',
        onPrimary: () => P3Listen.open(lr.conv),
        onSecondary: () => P3Listen.togglePlay(),
        onExit: () => P3Listen.requestLeave()
      });
    }
    // 2. 正在共同导航
    if (typeof navPanel !== 'undefined' && navPanel && !navPanel.closing) {
      list.push({
        type: 'nav',
        badge: '共同导航',
        text: '实时出行导航进行中',
        primaryLabel: '返回导航',
        onPrimary: () => { if (navPanel && navPanel.dialog) navPanel.dialog.style.display = ''; },
        onExit: () => closeNavigation(false)
      });
    }
    // 3. 即将开始 / 待确认的共同计划（仅读取当前会话缓存，不额外发网络请求）
    if (p2PlansOn()) {
      let cachedPlans = (spaceState.conv === S.conv && spaceState.plans) ? spaceState.plans : [];
      if (!cachedPlans.length && isP2Mock()) {
        try { cachedPlans = (LS.get('ch2p2mock:' + (S.uid || 'guest') + ':plans', {})[S.conv]) || []; } catch (e) {}
      }
      const up = cachedPlans.find(p => p.status === 'confirmed' || p.status === 'open');
      if (up) {
        list.push({
          type: 'plan',
          badge: up.status === 'confirmed' ? '即将开始' : '共同计划',
          text: up.title + (up.plan_at ? (' · ' + up.plan_at) : ''),
          primaryLabel: '查看',
          onPrimary: () => openSharedSpace('plans', up.id)
        });
      }
    }
    // 4. 当前聊天进行中的投票
    const recentPoll = (S.msgs || []).slice().reverse().find(m => m && !isHidden(m) && m.type === 'text' && parsePollMsg(m.body));
    if (recentPoll) {
      const pd = parsePollMsg(recentPoll.body);
      if (pd) {
        list.push({
          type: 'poll',
          badge: '进行中投票',
          text: pd.q,
          primaryLabel: '定位',
          onPrimary: () => jumpTo(recentPoll.id)
        });
      }
    }
    return list;
  }

  let currentList = [];
  function refresh() {
    const bar = $('chat-act-bar');
    if (!bar) return;
    currentList = collect();
    if (!currentList.length) { hide(); return; }
    const top = currentList[0];
    bar.innerHTML = '<span class="act-badge">' + esc(top.badge) + '</span>'
      + '<span class="act-tx" data-act-pri="0">' + esc(top.text) + '</span>'
      + (top.secondaryLabel ? '<button type="button" class="act-btn" data-act-sec="0">' + esc(top.secondaryLabel) + '</button>' : '')
      + '<button type="button" class="act-btn pri" data-act-pri="0">' + esc(top.primaryLabel) + '</button>'
      + (currentList.length > 1 ? '<button type="button" class="act-btn" data-act-more="1">+' + (currentList.length - 1) + '</button>' : '')
      + (top.onExit ? '<button type="button" class="act-x" data-act-exit="0" aria-label="退出活动">×</button>' : '');
    bar.classList.add('on');
  }

  function bindUI() {
    const bar = $('chat-act-bar');
    if (!bar) return;
    bar.addEventListener('click', e => {
      if (e.target.closest('[data-act-more]')) {
        openActs('当前共同活动（' + currentList.length + '）', currentList.map(a => ({ label: a.badge + ' · ' + a.text, fn: a.onPrimary })).concat([{ label: '关闭', fn: null }]));
        return;
      }
      if (e.target.closest('[data-act-exit]')) { if (currentList[0] && currentList[0].onExit) currentList[0].onExit(); return; }
      if (e.target.closest('[data-act-sec]')) { if (currentList[0] && currentList[0].onSecondary) currentList[0].onSecondary(); return; }
      if (e.target.closest('[data-act-pri]')) { if (currentList[0] && currentList[0].onPrimary) currentList[0].onPrimary(); return; }
    });
  }

  return { collect, refresh, hide, bindUI };
})();

try { P3Listen.bindUI(); P3Activity.bindUI(); } catch (e) {}
window.ChatterListen = P3Listen;
window.ChatterActivity = P3Activity;

/* ---- Staging r3 Native Integration Hooks (INSIDE main IIFE with direct lexical access to S, openConv, openChatWith, close*()) ---- */
window.__chatterOpenConvById = function (convId, expectedAccountHash) {
  try {
    const me = ME();
    // MOB-R3-05 Fail-Closed: expectedAccountHash is mandatory and must match current ME().
    if (!convId || !me || !expectedAccountHash || String(me) !== String(expectedAccountHash)) return false;
    const raw = String(convId).trim();
    if (raw.indexOf('r:') === 0 || raw.indexOf('i:') === 0) {
      if (typeof goRequests === 'function') { goRequests(); return true; }
      return false;
    }
    if (raw.indexOf('c:') === 0) {
      const caller = raw.slice(2);
      if (!caller) return false;
      if (typeof goLink === 'function') { goLink('./#call=' + caller); return true; }
      return false;
    }
    if (raw.indexOf('g:') === 0) {
      const gid = raw.slice(2);
      const inGroups = !!(GRP && Array.isArray(GRP.list) && GRP.list.some(g => g && String(g.id) === gid));
      const inConvs = !!(Array.isArray(S.convs) && S.convs.some(c => c && c.convKey === raw));
      if (!inGroups && !inConvs) return false;
      if (typeof openConv === 'function') {
        openConv(raw, null);
        return S.conv === raw;
      }
      return false;
    }
    const peerAcc = raw.indexOf('m:') === 0 ? raw.slice(2) : raw;
    if (!peerAcc) return false;
    const isFriend = !!(Array.isArray(S.friends) && S.friends.includes(peerAcc));
    const hasConv = !!(Array.isArray(S.convs) && S.convs.some(c => c && (c.peer_acc === peerAcc || c.peer === peerAcc || c.convKey === convKeyOf(me, peerAcc))));
    if (!isFriend && !hasConv) return false;
    if (peerAcc === me && typeof openConv === 'function') {
      openConv(SELF_KEY(), me);
      return S.conv === SELF_KEY();
    }
    if (isFriend && typeof openChatWith === 'function') {
      openChatWith(peerAcc);
      return S.peer === peerAcc || !!(S.conv && S.conv.indexOf(peerAcc) !== -1);
    }
    if (hasConv && typeof openConv === 'function') {
      openConv(convKeyOf(me, peerAcc), peerAcc);
      return S.peer === peerAcc || !!(S.conv && S.conv.indexOf(peerAcc) !== -1);
    }
    return false;
  } catch (e) { return false; }
};

window.__chatterHandleNativeBack = function () {
  const hasActive = (id) => { const el = $(id); return !!(el && el.classList.contains('active')); };
  // NAV-R4-03: Preserve privacy veil, active calls, locked forms, and busy uploads before consuming history.
  if ($('priv-veil') && $('priv-veil').classList.contains('on')) return true;
  if ((typeof S !== 'undefined' && S.call) || (typeof GC !== 'undefined' && GC.on)) return true;
  if (hasActive('lightbox') && typeof closeLightbox === 'function') { closeLightbox(); return true; }
  if (hasActive('cm-video-modal') && typeof closeCmVideo === 'function') { closeCmVideo(); return true; }
  if (hasActive('text-zoom') && typeof closeTextZoom === 'function') { closeTextZoom(); return true; }
  if ((hasActive('msg-menu') || hasActive('msg-menu-backdrop')) && typeof closeMenu === 'function') { closeMenu(); return true; }
  if (hasActive('chat-search') && typeof closeSearch === 'function') { closeSearch(); return true; }
  if (hasActive('chat-media') && typeof closeMediaGallery === 'function') { closeMediaGallery(); return true; }
  if (hasActive('emoji-panel')) { $('emoji-panel').classList.remove('active'); return true; }
  if (hasActive('form-sheet')) {
    if ($('form-sheet').dataset && $('form-sheet').dataset.locked === '1') return true;
    if (typeof closeForm === 'function') closeForm();
    return true;
  }
  if (hasActive('act-sheet') && typeof closeActs === 'function') { closeActs(); return true; }
  if (hasActive('vis-sheet') && typeof closeVis === 'function') { closeVis(); return true; }
  if (hasActive('moment-sheet') && typeof closeMomentCompose === 'function') { closeMomentCompose(); return true; }
  if (hasActive('profile-card') && typeof closeProfile === 'function') { closeProfile(); return true; }
  if (hasActive('gi-sheet') && typeof closeGrpInfo === 'function') { closeGrpInfo(); return true; }
  if (hasActive('bub-sheet')) { $('bub-sheet').classList.remove('active'); if ($('bub-backdrop')) $('bub-backdrop').classList.remove('active'); return true; }
  if (hasActive('pick-sheet') && typeof closePick === 'function') { closePick(); return true; }
  if (hasActive('imgedit-sheet') && typeof ieClose === 'function') { ieClose(); return true; }
  if (hasActive('ipv-sheet') && typeof closeImgPreview === 'function') { closeImgPreview(false); return true; }
  if (hasActive('vpv-sheet')) { if (!(typeof VPV !== 'undefined' && VPV.busy) && typeof closeVideoPreview === 'function') closeVideoPreview(null); return true; }
  if (hasActive('listen-view') && typeof P3Listen !== 'undefined' && P3Listen.minimize) { P3Listen.minimize(); return true; }
  if (hasActive('space-view') && typeof closeSharedSpace === 'function') { closeSharedSpace(); return true; }
  if (document.body && document.body.classList.contains('chat-open') && typeof backFromChat === 'function') {
    backFromChat();
    return true;
  }
  if (typeof window.__chatterNavBack === 'function' && window.__chatterNavBack()) {
    return true;
  }
  return false;
};

boot();
})();



