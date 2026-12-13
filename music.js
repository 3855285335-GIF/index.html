/* Chatter 音乐：用 Audius（免费、公开的独立音乐库，不用注册、不用密钥）找歌、听歌。
   - 歌和封面由手机直接从 Audius 下载，不经过我们的服务器：不花 Supabase 的免费流量和次数。
   - 点“应用 → 音乐”才下载这个文件；上次听过歌的，打开 App 一会儿后在空闲时加载，底部恢复迷你播放条（不自动播放）。
   - 颜色、字体全部用 App 的主题变量，跟着“我”里的主题和字体走。
   - 喜欢的歌、最近播放、播放列表存在这台手机里（按账号分开，退出登录清掉）。
   Audius 的接口 11-20 在 GitHub 服务器上实测过：节点列表 https://api.audius.co/、搜歌 /v1/tracks/search、热门 /v1/tracks/trending，
   不用密钥、允许跨域；播放地址 /v1/tracks/{id}/stream 会跳到真正的音乐文件；能不能播看 access.stream（is_streamable 不准）。 */
(function () {
'use strict';
if (window.ChatterMusic) return;
const B = window.__chWS;
if (!B) return;

/* ---------- 小工具 ---------- */
const APP = 'Chatter', MAIN = 'https://api.audius.co';
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LSg = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
const LSs = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 存不下就算了 */ } };
const uidKey = k => k + ':' + (B.uid() || '');
const mmss = s => { s = Math.max(0, Math.floor(+s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = String(s % 60).padStart(2, '0'); return h ? h + ':' + String(m).padStart(2, '0') + ':' + x : m + ':' + x; };
const ico = (d, w) => '<svg viewBox="0 0 24 24" width="' + (w || 22) + '" height="' + (w || 22) + '" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
const I = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  find: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
  next: '<path d="M6 5.5v13l9-6.5z" fill="currentColor" stroke="none"/><path d="M18 5.5v13"/>',
  prev: '<path d="M18 5.5v13l-9-6.5z" fill="currentColor" stroke="none"/><path d="M6 5.5v13"/>',
  heart: '<path d="M12 19.5s-7-4.3-7-9.5a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.2-7 9.5-7 9.5z"/>',
  heartOn: '<path d="M12 19.5s-7-4.3-7-9.5a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.2-7 9.5-7 9.5z" fill="currentColor"/>',
  more: '<circle cx="5.5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18.5" cy="12" r="1.3"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  list: '<path d="M4 7l16 0M4 12h16M4 17h10"/><path d="M17.5 15.5l3 1.5-3 1.5z" fill="currentColor"/>',
  one: '<path d="M4 11V9a3 3 0 0 1 3-3h12l-3-3M20 13v2a3 3 0 0 1-3 3H5l3 3"/><path d="M11.5 10.5l1-.7V14.5"/>',
  loop: '<path d="M4 11V9a3 3 0 0 1 3-3h12l-3-3M20 13v2a3 3 0 0 1-3 3H5l3 3"/>',
  shuffle: '<path d="M4 7h3.5c2 0 3 1 4.5 3.5l1 1.7C14.5 15 15.5 17 18 17h2M17 14l3 3-3 3M4 17h3.5c1.3 0 2.2-.5 3-1.4M20 7h-2c-1.4 0-2.4.6-3.2 1.6M17 4l3 3-3 3"/>',
  note: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  send: '<path d="M4 12l16-7-6 16-3-6.5z"/>'
};
// 曲风（Audius 的曲风名字，11-20 在 GitHub 服务器上实测过能用来查热门）
const GENRES = [['', '热门'], ['Electronic', '电子'], ['Hip-Hop/Rap', '嘻哈'], ['Pop', '流行'], ['Rock', '摇滚'], ['Lo-Fi', 'Lo-Fi'], ['Ambient', '氛围'], ['Jazz', '爵士'], ['Classical', '古典'], ['R&B/Soul', 'R&B'], ['Soundtrack', '配乐']];
const MODES = [['list', '列表循环', I.loop], ['one', '单曲循环', I.one], ['shuffle', '随机播放', I.shuffle]];

/* ---------- Audius 接口：手机直接请求 ---------- */
const AU = { host: '' };
async function getJson(u, ms) {
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const t = ac ? setTimeout(() => { try { ac.abort(); } catch (e) { /* 已经结束 */ } }, ms || 12000) : 0;
  let r;
  try { r = await fetch(u, { signal: ac ? ac.signal : undefined, credentials: 'omit' }); }
  catch (e) { clearTimeout(t); const x = new Error(e && e.name === 'AbortError' ? '等太久了，网络可能不太好' : '连不上 Audius，检查一下网络'); x.code = 'net'; throw x; }
  clearTimeout(t);
  if (!r.ok) { const x = new Error(r.status === 429 ? 'Audius 现在太忙，等一会儿再试' : 'Audius 出错了（' + r.status + '）'); x.code = r.status === 429 ? 'busy' : 'http'; throw x; }
  try { return await r.json(); } catch (e) { const x = new Error('Audius 返回的内容看不懂'); x.code = 'http'; throw x; }
}
async function auHost() {   // 先问 Audius 现在用哪个服务器（记一天）；问不到就用主服务器
  if (AU.host) return AU.host;
  const c = LSg('ch2muHost', null);
  if (c && c.h && Date.now() - c.t < 86400000) { AU.host = c.h; return c.h; }
  try {
    const j = await getJson(MAIN + '/', 8000), list = ((j && j.data) || []).filter(h => typeof h === 'string' && /^https:\/\/[a-z0-9.-]+$/i.test(h));
    if (list.length) { AU.host = list[Math.floor(Math.random() * list.length)]; LSs('ch2muHost', { h: AU.host, t: Date.now() }); return AU.host; }
  } catch (e) { /* 用主服务器 */ }
  AU.host = MAIN; return MAIN;
}
async function au(path, params) {
  const h = await auHost(), q = new URLSearchParams(Object.assign({ app_name: APP }, params || {})).toString();
  try { return await getJson(h + '/v1' + path + '?' + q, 12000); }
  catch (e) {
    if (h === MAIN || e.code === 'busy') throw e;
    AU.host = MAIN; LSs('ch2muHost', null);   // 那个服务器不行：换主服务器再试一次
    return await getJson(MAIN + '/v1' + path + '?' + q, 12000);
  }
}
const streamUrl = id => (AU.host || MAIN) + '/v1/tracks/' + encodeURIComponent(id) + '/stream?app_name=' + APP;
function toTrack(x) {   // 只留要用的几项；不能直接播的（删了、不公开、要付费 / 关注才能听）不要
  if (!x || !x.id || x.is_delete || x.is_unlisted || x.is_available === false) return null;
  if ((x.access && x.access.stream === false) || x.is_stream_gated || x.stream_conditions) return null;
  const aw = x.artwork || {}, u = x.user || {};
  return {
    id: String(x.id), t: String(x.title || '没有名字'), a: String(u.name || u.handle || ''), d: Math.round(+x.duration || 0),
    s: aw['150x150'] || '', m: aw['480x480'] || aw['150x150'] || '', l: aw['1000x1000'] || aw['480x480'] || '',
    mir: Array.isArray(aw.mirrors) ? aw.mirrors.filter(h => typeof h === 'string').slice(0, 3) : [], p: String(x.permalink || '')
  };
}
const tracksOf = j => ((j && j.data) || []).map(toTrack).filter(Boolean);

/* ---------- 状态 ---------- */
const CN_QUICK = ['华语热歌', '粤语经典', '轻音乐', '睡前放松', '动漫原声'];
const M = {
  on: false, stack: [], quiet: false,
  q: [], i: -1, mode: 'list', order: null,   // 播放列表、正在放第几首、播放方式；随机时的顺序
  lists: {}, seq: 0, wait: false, failRow: 0,
  local: [], localLoaded: false, blobUrl: '', playSeq: 0
};
let root = null, audio = null, mini = null, acct = 0, saveT = 0, localDb = null, localDbUid = '', localDbP = null;
function revokeBlobUrl() {
  if (M.blobUrl) { try { URL.revokeObjectURL(M.blobUrl); } catch (e) {} M.blobUrl = ''; }
}
function openLocalDb() {
  const uid = B.uid() || 'guest', myAcct = acct;
  if (localDb && localDbUid === uid) return Promise.resolve(localDb);
  if (localDbP && localDbUid === uid) return localDbP;
  if (localDb) { try { localDb.close(); } catch (e) {} localDb = null; }
  localDbUid = uid;
  const p = new Promise((res, rej) => {
    try {
      const req = indexedDB.open('ch2muLocal:' + uid, 2);
      req.onupgradeneeded = () => {
        const db = req.result, tx = req.transaction;
        if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('tracks_meta')) {
          const metaStore = db.createObjectStore('tracks_meta', { keyPath: 'id' });
          if (tx && db.objectStoreNames.contains('tracks')) {
            const curReq = tx.objectStore('tracks').openCursor();
            curReq.onsuccess = () => {
              const c = curReq.result;
              if (!c) return;
              const x = c.value;
              if (x && x.id) metaStore.put({ id: x.id, t: x.t, a: x.a || '本地音乐', d: x.d || 0, size: x.size || 0, addedAt: x.addedAt || 0 });
              c.continue();
            };
          }
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { try { db.close(); } catch (e) {} if (localDb === db) localDb = null; };
        db.onclose = () => { if (localDb === db) localDb = null; };
        if (myAcct !== acct || (B.uid() || 'guest') !== uid) { try { db.close(); } catch (e) {} if (localDbP === p) localDbP = null; rej(new Error('账号已切换')); return; }
        localDb = db; if (localDbP === p) localDbP = null; res(db);
      };
      req.onerror = () => { if (localDbP === p) localDbP = null; rej(req.error || new Error('本地曲库打不开')); };
      req.onblocked = () => { if (localDbP === p) localDbP = null; rej(new Error('本地曲库正在被占用')); };
    } catch (e) { rej(e); }
  });
  localDbP = p;
  p.catch(() => { if (localDbP === p) localDbP = null; });
  return localDbP;
}
async function localList() {
  const myAcct = acct;
  try {
    const db = await openLocalDb();
    const rows = await new Promise((res, rej) => {
      const storeName = db.objectStoreNames.contains('tracks_meta') ? 'tracks_meta' : 'tracks';
      const tx = db.transaction(storeName, 'readonly'), req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => res(req.result || []); req.onerror = () => rej(req.error);
    });
    if (myAcct !== acct) return M.local;
    M.local = rows.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).map(x => ({
      id: x.id, src: 'local', t: x.t, a: x.a || '本地音乐', d: x.d || 0, size: x.size || 0, s: '', m: '', l: ''
    }));
    M.localLoaded = true;
  } catch (e) { if (myAcct !== acct) return M.local; M.local = []; M.localLoaded = true; }
  return M.local;
}
function probeAudioDur(file) {
  return new Promise(res => {
    try {
      const u = URL.createObjectURL(file), a = document.createElement('audio');
      let done = false;
      const fin = d => { if (done) return; done = true; try { URL.revokeObjectURL(u); } catch (e) {} res(isFinite(d) && d > 0 ? Math.round(d) : 0); };
      a.preload = 'metadata'; a.onloadedmetadata = () => fin(a.duration); a.onerror = () => fin(0);
      setTimeout(() => fin(0), 2500);
      a.src = u;
    } catch (e) { res(0); }
  });
}
async function localPutFiles(fileList) {
  const myAcct = acct;
  const files = Array.from(fileList || []).filter(f => f && (f.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(f.name || '')));
  if (!files.length) { B.toast('请选择音频文件（MP3 / M4A / WAV / FLAC）'); return; }
  B.toast('正在导入 ' + files.length + ' 首本地音乐…');
  try {
    const db = await openLocalDb();
    let added = 0;
    for (const f of files) {
      if (myAcct !== acct) return;
      const base = String(f.name || '本地音频').replace(/\.[^.]+$/, '').trim() || '本地音频';
      const sp = base.split(/\s+-\s+/);
      const a = sp.length >= 2 ? sp[0].trim() : '本地音乐';
      const t = sp.length >= 2 ? sp.slice(1).join(' - ').trim() : base;
      const d = await probeAudioDur(f);
      if (myAcct !== acct) return;
      const rec = { id: 'loc:' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7), t, a, d, size: f.size || 0, mime: f.type || 'audio/mpeg', addedAt: Date.now() + added, blob: f };
      await new Promise((res, rej) => {
        const stores = db.objectStoreNames.contains('tracks_meta') ? ['tracks', 'tracks_meta'] : ['tracks'];
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore('tracks').put(rec);
        if (stores.length > 1) tx.objectStore('tracks_meta').put({ id: rec.id, t: rec.t, a: rec.a, d: rec.d, size: rec.size, addedAt: rec.addedAt });
        tx.oncomplete = res; tx.onerror = () => rej(tx.error);
      });
      added++;
    }
    if (myAcct !== acct) return;
    await localList();
    if (myAcct !== acct) return;
    B.toast('已导入 ' + added + ' 首本地音乐（离线锁屏也能听）');
    show();
  } catch (e) { if (myAcct === acct) B.toast('导入失败：手机存储空间可能不足'); }
}
async function localGetBlob(id) {
  const db = await openLocalDb();
  return await new Promise((res, rej) => {
    const tx = db.transaction('tracks', 'readonly'), req = tx.objectStore('tracks').get(id);
    req.onsuccess = () => res(req.result && req.result.blob ? req.result.blob : null);
    req.onerror = () => rej(req.error);
  });
}
async function localDel(id) {
  const myAcct = acct;
  try {
    const db = await openLocalDb();
    if (myAcct !== acct) return;
    await new Promise((res, rej) => {
      const stores = db.objectStoreNames.contains('tracks_meta') ? ['tracks', 'tracks_meta'] : ['tracks'];
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('tracks').delete(id);
      if (stores.length > 1) tx.objectStore('tracks_meta').delete(id);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    if (myAcct !== acct) return;
    LSs(uidKey('ch2muLike'), likes().filter(x => x.id !== id));
    LSs(uidKey('ch2muRecent'), recent().filter(x => x.id !== id));
    if (cur() && cur().id === id) stopAudio();
    else if (M.q.some(x => x.id === id)) {
      const curId = cur() && cur().id;
      M.q = M.q.filter(x => x.id !== id);
      M.i = curId ? M.q.findIndex(x => x.id === curId) : -1;
      M.order = null; saveNow();
    }
    await localList();
    if (myAcct !== acct) return;
    B.toast('已删除这首本地音乐');
    show();
  } catch (e) { if (myAcct === acct) B.toast('删除失败'); }
}
function triggerLocalImport() {
  let inp = document.getElementById('mu-file-input');
  if (!inp) {
    inp = document.createElement('input');
    inp.id = 'mu-file-input'; inp.type = 'file'; inp.multiple = true;
    inp.accept = 'audio/*,.mp3,.m4a,.wav,.ogg,.flac,.aac';
    inp.style.display = 'none';
    inp.addEventListener('change', () => { if (inp.files && inp.files.length) localPutFiles(inp.files); inp.value = ''; });
    document.body.appendChild(inp);
  }
  inp.click();
}
const cur = () => M.q[M.i] || null;
const likes = () => LSg(uidKey('ch2muLike'), []);
const recent = () => LSg(uidKey('ch2muRecent'), []);
const isLiked = id => likes().some(x => x.id === id);
function toggleLike(t) {
  if (!t) return false;
  const a = likes(), on = !a.some(x => x.id === t.id);
  LSs(uidKey('ch2muLike'), on ? [t].concat(a).slice(0, 500) : a.filter(x => x.id !== t.id));
  return on;
}
function addRecent(t) { LSs(uidKey('ch2muRecent'), [t].concat(recent().filter(x => x.id !== t.id)).slice(0, 50)); }
function saveSync() {   // 播放列表和位置存在手机里：重开 App 还能接着听（不自动播放）
  clearTimeout(saveT); M.savedAt = Date.now();
  const t = cur(); if (!t || !B.uid()) return;
  const keep = Math.max(0, M.i - 50), q = M.q.slice(keep, keep + 100);   // 最多存 100 首（正在放的这首前后）
  // 重开后音轨还在等待元数据，currentTime 暂时是零。保留待恢复的位置。
  const at = M.resumeAt || (audio && audio.src ? Math.floor(audio.currentTime || 0) : 0);
  LSs(uidKey('ch2muNow'), { q: q, i: M.i - keep, mode: M.mode, at: at });
}
function saveNow() { clearTimeout(saveT); saveT = setTimeout(saveSync, 400); }

/* ---------- 样式 ---------- */
const CSS = `
.mu{position:fixed;inset:0;z-index:62;display:none;background:var(--bg);color:var(--ink);font-family:var(--font)}
.mu.on{display:block}
.mu a[href]{-webkit-touch-callout:none}
.mu-v{position:absolute;inset:0;display:none;flex-direction:column;background:var(--bg)}
.mu-v.on{display:flex;animation:fadein .16s ease}
.mu-in{width:100%;max-width:760px;margin:0 auto}
.mu-bar{display:flex;align-items:center;gap:6px;padding:10px max(12px,env(safe-area-inset-right)) 8px max(12px,env(safe-area-inset-left));padding-top:calc(10px + env(safe-area-inset-top));flex-shrink:0;background:var(--glass);backdrop-filter:blur(16px) saturate(1.3);-webkit-backdrop-filter:blur(16px) saturate(1.3);border-bottom:1px solid var(--line);position:relative;z-index:64;max-width:none!important;margin:0!important}
.mu-ib{width:44px;height:44px;border-radius:14px;padding:0;background:transparent;color:var(--ink);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.mu-ib:active,.mu-chip:active,.mu-btn:active{opacity:.55}
.mu-ib:disabled{opacity:.32;pointer-events:none}
.mu-field{flex:1;min-width:0;display:flex;align-items:center;gap:10px;height:46px;padding:0 6px 0 14px;background:var(--surface);border:1px solid var(--line);border-radius:16px;box-shadow:var(--shadow);margin:0}
.mu-field>svg{color:var(--accent);flex-shrink:0}
.mu-field input{flex:1;min-width:0;border:0;padding:0;height:44px;background:transparent;box-shadow:none;border-radius:0;font-size:16px;color:var(--ink)}
.mu-field input:focus,.mu-field input:focus-visible{box-shadow:none;border:0;outline:none!important}
.mu-field:focus-within{box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 28%,transparent),var(--shadow)}
.mu-field input::-webkit-search-cancel-button{display:none}
.mu-clr{width:34px;height:34px;border-radius:12px;padding:0;background:transparent;color:var(--muted);display:none;align-items:center;justify-content:center;flex-shrink:0}
.mu-field.has .mu-clr{display:flex}
.mu-ttl{flex:1;min-width:0;font-size:16px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center}
.mu-sc{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding-bottom:calc(16px + env(safe-area-inset-bottom))}
.mu-chips{display:flex;gap:8px;overflow-x:auto;padding:8px 12px 10px;scrollbar-width:none;flex-shrink:0;-webkit-mask-image:linear-gradient(90deg,transparent,#000 10px,#000 calc(100% - 10px),transparent);mask-image:linear-gradient(90deg,transparent,#000 10px,#000 calc(100% - 10px),transparent)}
.mu-chips::-webkit-scrollbar{display:none}
.mu-chip{flex-shrink:0;height:34px;padding:0 14px;border-radius:17px;background:var(--surface);border:1px solid var(--line);color:var(--ink);font-size:14px;box-shadow:var(--shadow)}
.mu-chip.act{background:var(--accent);border-color:var(--accent);color:#fff}
.mu-quick{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:8px 12px 4px}
.mu-quick button{display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:3px;height:62px;padding:0 11px;border-radius:16px;background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow);color:var(--ink);font-size:13.5px;font-weight:600;min-width:0;position:relative}
.mu-quick button b{position:absolute;right:10px;top:10px;margin:0;font-weight:600;color:var(--muted);font-size:12px}
.mu-cn{display:flex;flex-wrap:wrap;gap:8px;padding:2px 12px 6px}
.mu-cn button{height:34px;padding:0 13px;border-radius:17px;background:var(--surface);border:1px solid var(--line);color:var(--ink);font-size:13.5px;box-shadow:var(--shadow)}
.mu-cn button.imp{background:color-mix(in srgb,var(--accent) 12%,transparent);border-color:color-mix(in srgb,var(--accent) 30%,transparent);color:var(--accent);font-weight:600}
.mu-impbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 12px 10px;padding:10px 14px;border-radius:16px;background:var(--surface);border:1px solid var(--line)}
.mu-impbar span{font-size:12.5px;color:var(--muted);line-height:1.4}
.mu-quick button svg{color:var(--accent);flex-shrink:0}
.mu-quick b{margin-left:auto;font-weight:500;color:var(--muted);font-size:13px}
.mu-sec{display:flex;align-items:center;justify-content:space-between;padding:16px 16px 8px;font-size:13px;color:var(--muted)}
.mu-sec button{background:transparent;color:var(--accent);font-size:13px;padding:2px 4px}
.mu-list{margin:0 12px;background:var(--surface);border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow);overflow:hidden}
.mu-row{position:relative;display:flex;align-items:center;gap:12px;padding:10px 8px 10px 12px;cursor:pointer}
.mu-row+.mu-row::before{content:"";position:absolute;left:70px;right:12px;top:0;height:1px;background:var(--line)}
.mu-row:active{background:var(--surface2)}
.mu-row.cur{background:color-mix(in srgb,var(--accent) 9%,transparent)}
.mu-row.cur .mu-rt{color:var(--accent);font-weight:650}
.mu-art{width:46px;height:46px;border-radius:10px;object-fit:cover;background:var(--surface2);flex-shrink:0;display:flex;align-items:center;justify-content:center;color:var(--muted)}
.mu-tx{flex:1;min-width:0}
.mu-rt{font-size:15px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mu-rs{font-size:12.5px;color:var(--muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mu-more{width:40px;height:40px;border-radius:12px;padding:0;background:transparent;color:var(--muted);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.mu-msg{margin:16px 12px;padding:22px 18px;border-radius:18px;background:var(--surface);box-shadow:var(--shadow);text-align:center;color:var(--muted);font-size:14px;line-height:1.6}
.mu-msg b{display:block;color:var(--ink);font-size:15px;margin-bottom:4px;font-weight:600}
.mu-btn{height:44px;padding:0 18px;border-radius:14px;background:var(--surface2);color:var(--ink);font-size:14px;margin:12px 6px 0}
.mu-btn.pri{background:var(--accent);color:#fff}
.mu-skel{display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--line)}.mu-skel::before{content:"";width:46px;height:46px;border-radius:10px;background:var(--surface2);flex-shrink:0;animation:muSk 1.2s ease-in-out infinite}.mu-skel::after{content:"";flex:1;height:14px;border-radius:7px;background:linear-gradient(90deg,var(--surface2) 0,var(--surface) 50%,var(--surface2) 100%);background-size:200% 100%;animation:muSk 1.2s linear infinite}
@keyframes muSk{to{background-position:-200% 0}}
.mu-from{padding:14px 16px;font-size:12px;color:var(--muted);text-align:center}
.mu-from a{color:var(--muted)}
.mu-now{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 24px calc(20px + env(safe-area-inset-bottom));display:flex;flex-direction:column;align-items:center}
.mu-big{width:min(78vw,340px,42vh);aspect-ratio:1;border-radius:22px;object-fit:cover;background:var(--surface2);box-shadow:0 14px 40px rgba(0,0,0,.18);margin:8px 0 22px;display:flex;align-items:center;justify-content:center;color:var(--muted)}
.mu-nt{width:100%;max-width:420px;display:flex;align-items:center;gap:10px}
.mu-nt .mu-tx{text-align:left}
.mu-nt .mu-rt{font-size:19px;font-weight:600;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.mu-nt .mu-rs{font-size:14px}
.mu-like.on{color:var(--accent2)}
.mu-prog{width:100%;max-width:420px;margin-top:18px}
.mu-prog input{width:100%;margin:0;-webkit-appearance:none;appearance:none;background:transparent;height:28px;cursor:pointer;border:0;padding:0;border-radius:0;box-shadow:none}.mu-prog input:focus{outline:none;border:0;box-shadow:none}
.mu-prog input::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:var(--line)}
.mu-prog input::-webkit-slider-thumb{-webkit-appearance:none;width:15px;height:15px;border-radius:50%;background:var(--accent);margin-top:-5.5px;box-shadow:0 2px 6px rgba(0,0,0,.25)}
@media (max-height:700px){.mu-big{width:min(66vw,240px,34vh);margin:4px 0 14px}}
.mu-times{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.mu-ctl{display:flex;align-items:center;justify-content:center;gap:clamp(4px,2.5vw,18px);margin-top:10px;width:100%;max-width:420px}
.mu-ctl .mu-ib{width:clamp(40px,12vw,52px);height:clamp(40px,12vw,52px);border-radius:18px}
.mu-pp{width:clamp(60px,18vw,72px)!important;height:clamp(60px,18vw,72px)!important;border-radius:36px!important;background:var(--accent)!important;color:#fff!important;box-shadow:0 8px 22px color-mix(in srgb,var(--accent) 40%,transparent)}
.mu-side{color:var(--muted)!important}
.mu-side.on{color:var(--accent)!important}
.mu-state{min-height:18px;margin-top:6px;font-size:12.5px;color:var(--muted)}
.mu-up{width:100%;max-width:420px;margin-top:18px}
.mu-up .mu-sec{padding-left:4px;padding-right:4px}
.mu-up .mu-list{margin:0}
#mu-mini{display:none;align-items:center;gap:10px;margin:4px 10px 6px;padding:7px 6px 7px 7px;border-radius:16px;background:var(--surface);border:1px solid var(--line);box-shadow:var(--shadow);position:relative;overflow:hidden;flex-shrink:0;cursor:pointer}
#mu-mini.on{display:flex}
#mu-mini .mu-art{width:40px;height:40px;border-radius:9px}
#mu-mini .mu-rt{font-size:14px}
#mu-mini .mu-ib{width:36px;height:36px}
#mu-mini i{position:absolute;left:12px;bottom:2px;height:2.5px;border-radius:2px;background:var(--accent);width:0}
.mu-src{border:1px solid var(--line)}
#mu-in-mini{display:none;position:fixed;left:12px;right:12px;bottom:calc(10px + env(safe-area-inset-bottom));max-width:736px;margin:0 auto;z-index:65;align-items:center;gap:10px;padding:7px 8px 7px 8px;border-radius:16px;background:var(--glass);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border:1px solid var(--line);box-shadow:var(--shadow);cursor:pointer}
#mu-in-mini.on{display:flex}
#mu-in-mini .mu-art{width:40px;height:40px;border-radius:9px}
#mu-in-mini .mu-rt{font-size:14px}
#mu-in-mini .mu-ib{width:36px;height:36px}
.mu.has-mini .mu-sc{padding-bottom:calc(84px + env(safe-area-inset-bottom))}
@media (max-width:979px){body.chat-open #mu-mini{display:none}}
.mu-src{display:flex;gap:4px;margin:2px 12px 10px;background:var(--surface);padding:4px;border-radius:14px;box-shadow:var(--shadow)}
.mu-src button{flex:1;height:36px;border-radius:10px;background:transparent;color:var(--muted);font-size:14px;padding:0 6px}
.mu-src button.on{background:var(--accent);color:#fff;font-weight:600}
.mu-bart{width:46px;height:46px;border-radius:10px;object-fit:cover;background:var(--surface2);flex-shrink:0;display:flex;align-items:center;justify-content:center;color:var(--muted)}
.mu-bv{flex:1;min-height:0;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:4px 16px calc(20px + env(safe-area-inset-bottom));display:flex;flex-direction:column;align-items:center}
.mu-slot{width:100%;max-width:640px;aspect-ratio:16/9;border-radius:14px;background:#000;margin:4px 0 16px;flex-shrink:0}
.mu-bv .mu-state{text-align:center;max-width:420px;line-height:1.55}
#mu-bili{position:fixed;z-index:63;left:-9999px;top:0;width:320px;height:180px;border-radius:14px;overflow:hidden;background:#000}
#mu-bili iframe{width:100%;height:100%;border:0;display:block}
body.chat-open:not(.mu-open) #mu-bili,body.ws-open:not(.mu-open) #mu-bili{left:-9999px!important}

/* Phase 4（8.4）：统一暖纸与暮靛对比度与减动效适配 */
.mu-btn.pri,.mu-go,.mu-chip.on{background:var(--btn-pri-bg,var(--accent));color:var(--btn-pri-ink,#fff)}
.mu-field{box-shadow:var(--sh-1,var(--shadow));border-radius:var(--r-md,16px)}
@media (prefers-reduced-motion:reduce){.mu,.mu *,.mu-v{animation:none!important;transition:none!important}}
`;

/* ---------- 页面 ---------- */
function bar(ph) {
  return '<div class="mu-bar mu-in"><button type="button" class="mu-ib" data-act="back" aria-label="返回">' + ico(I.back) + '</button>' +
    '<form class="mu-field" action="#" role="search">' + ico(I.find, 18) + '<input type="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="' + esc(ph) + '" aria-label="' + esc(ph) + '">' +
    '<button type="button" class="mu-clr" data-act="clear" aria-label="清空">' + ico(I.x, 16) + '</button></form></div>';
}
function addCss() {   // 样式一下载就放进页面：重开 App 时只恢复迷你条、没打开音乐页，迷你条也要有样式（11-21 用户截图：以前迷你条没样式，封面撑满半屏）
  if (!document.getElementById('mu-css')) { const st = document.createElement('style'); st.id = 'mu-css'; st.textContent = CSS; document.head.appendChild(st); }
}
addCss();
function build() {
  if (root) return;
  addCss();
  root = document.createElement('div'); root.id = 'mu'; root.className = 'mu'; root.setAttribute('role', 'dialog'); root.setAttribute('aria-label', '音乐');
  root.innerHTML =
    '<section class="mu-v" data-v="home">' + bar('搜中文歌、歌手或英文曲目') + '<div class="mu-sc"><div class="mu-in" data-r="home"></div></div></section>' +
    '<section class="mu-v" data-v="list"><div class="mu-bar mu-in"><button type="button" class="mu-ib" data-act="back" aria-label="返回">' + ico(I.back) + '</button><span class="mu-ttl" data-r="ltitle"></span><span style="width:44px"></span></div><div class="mu-sc"><div class="mu-in" data-r="list"></div></div></section>' +
    '<section class="mu-v" data-v="now"><div class="mu-bar mu-in"><button type="button" class="mu-ib" data-act="back" aria-label="收起">' + ico(I.down) + '</button><span class="mu-ttl" style="font-weight:500;color:var(--muted);font-size:14px">正在播放</span><button type="button" class="mu-ib" data-act="now-more" aria-label="更多">' + ico(I.more) + '</button></div><div class="mu-now" data-r="now"></div></section>' +
    '<section class="mu-v" data-v="bili"><div class="mu-bar mu-in"><button type="button" class="mu-ib" data-act="back" aria-label="收起">' + ico(I.down) + '</button><span class="mu-ttl" style="font-weight:500;color:var(--muted);font-size:14px">B 站</span><button type="button" class="mu-ib" data-act="bili-stop" aria-label="停止">' + ico(I.x) + '</button></div><div class="mu-bv" data-r="bili"></div></section>';
  (document.querySelector('.app-container') || document.body).appendChild(root);
  root.addEventListener('click', onClick);
  root.addEventListener('submit', e => { e.preventDefault(); const inp = e.target.querySelector('input'); try { inp.blur(); } catch (x) { /* 没关系 */ } search(inp.value); });
  root.addEventListener('input', e => {
    const f = e.target.closest && e.target.closest('.mu-field'); if (f) f.classList.toggle('has', !!e.target.value);
    if (e.target.dataset && e.target.dataset.r === 'seek') { const t = cur(), d = (audio && isFinite(audio.duration) && audio.duration) || (t && t.d) || 0; R('t0').textContent = mmss(d * e.target.value / 1000); M.seeking = true; }
  });
  root.addEventListener('change', e => { if (e.target.dataset && e.target.dataset.r === 'seek') { seekTo(+e.target.value / 1000); M.seeking = false; } });
  root.addEventListener('error', e => { const im = e.target; if (im && im.tagName === 'IMG') artFallback(im); }, true);
  root.addEventListener('scroll', placeBili, true);
}
const R = k => root.querySelector('[data-r="' + k + '"]');
const V = v => root.querySelector('.mu-v[data-v="' + v + '"]');
function artFallback(im) {   // 封面的服务器连不上：换 Audius 给的备用服务器，再不行就显示音符
  if (im.dataset.raw) { const raw = im.dataset.raw; im.removeAttribute('data-raw'); im.src = raw; return; }   // B 站的小图不行：用原图
  const mir = (im.dataset.mir || '').split(' ').filter(Boolean), n = +(im.dataset.n || 0);
  if (n < mir.length) { im.dataset.n = n + 1; im.src = String(im.getAttribute('src') || '').replace(/^https?:\/\/[^/]+/, mir[n]); return; }
  const d = document.createElement('div'); d.className = im.className; d.innerHTML = ico(I.note, im.classList.contains('mu-big') ? 64 : 20); im.replaceWith(d);
}
const art = (t, size, cls) => {
  const src = t && (size === 'l' ? t.l : size === 'm' ? t.m : t.s);
  return src ? '<img class="' + cls + '" src="' + esc(src) + '" data-mir="' + esc((t.mir || []).join(' ')) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '<div class="' + cls + '">' + ico(I.note, cls === 'mu-big' ? 64 : 20) + '</div>';
};
function rows(list, from) {   // from：这串歌属于哪个列表（点了就把它作为播放列表）
  const c = cur();
  return '<div class="mu-list">' + list.map((t, i) => '<div class="mu-row' + (c && c.id === t.id ? ' cur' : '') + '" data-act="row" data-from="' + esc(from) + '" data-i="' + i + '">' + art(t, 's', 'mu-art') +
    '<div class="mu-tx"><div class="mu-rt">' + esc(t.t) + '</div><div class="mu-rs">' + esc([t.a, t.d ? mmss(t.d) : ''].filter(Boolean).join(' · ')) + '</div></div>' +
    '<button type="button" class="mu-more" data-act="row-more" data-from="' + esc(from) + '" data-i="' + i + '" aria-label="更多">' + ico(I.more, 18) + '</button></div>').join('') + '</div>';
}
const skel = n => '<div class="mu-list">' + Array.from({ length: n || 6 }, () => '<div class="mu-skel"></div>').join('') + '</div>';
const msg = (title, sub, btn) => '<div class="mu-msg"><b>' + esc(title) + '</b>' + esc(sub || '') + (btn ? '<div>' + btn + '</div>' : '') + '</div>';

/* ---------- 页面栈和返回手势（和搜索一样：每进一层加一条浏览器历史） ---------- */
const top = () => M.stack[M.stack.length - 1];
function show() {
  const t = top(); if (!t) return;
  root.querySelectorAll('.mu-v').forEach(el => el.classList.toggle('on', el.dataset.v === t.v));
  if (t.v === 'home') renderHome(); else if (t.v === 'list') renderList(t); else if (t.v === 'now') renderNow(); else if (t.v === 'bili') renderBiliNow();
  placeBili();
  paintMini();
}
function go(v, d) {
  M.stack.push({ v: v, d: d || {} });
  try { history.pushState({ mu: M.stack.length }, '', location.href); } catch (e) { /* 没关系 */ }
  show();
}
function back() { if (history.state && history.state.mu) { try { history.back(); return; } catch (e) { /* 换下面 */ } } popTo(M.stack.length - 1); }
function popTo(n) { M.stack.length = Math.max(0, Math.min(n, M.stack.length)); if (!M.stack.length) { close(); return; } show(); }
function onPop(e) { if (!M.on) return false; const st = (e && e.state) || history.state; popTo((st && st.mu) || 0); return true; }
function open(v) {
  build(); ensureAudio(); restore();
  if (!M.on) { M.on = true; root.classList.add('on'); document.body.classList.add('mu-open'); go((v === 'bili' || (v === 'now' && M.bili)) && M.bili ? 'bili' : v === 'now' && cur() ? 'now' : 'home'); return; }   // 从迷你条点进来：只有“正在播放”这一层，返回就关掉
  if (v === 'now' && cur() && top().v !== 'now') go('now');
  if (v === 'bili' && M.bili && top().v !== 'bili') go('bili');
}
function close() { M.on = false; M.stack.length = 0; if (root) root.classList.remove('on'); document.body.classList.remove('mu-open'); placeBili(); paintMini(); }

/* ---------- 首页：搜索框、曲风、我喜欢 / 最近播放、热门 ---------- */
function renderHome() {
  if (!M.localLoaded) localList().then(() => { if (M.on && top() && top().v === 'home') renderHome(); });
  const g = M.genre || '';
  const nl = likes().length, rc = recent().length, lc = M.local.length;
  let h = '<div class="mu-quick">' +
    '<button type="button" data-act="likes">' + ico(I.heart, 18) + '我喜欢<b>' + (nl || '') + '</b></button>' +
    '<button type="button" data-act="recent">' + ico(I.clock, 18) + '最近播放<b>' + (rc || '') + '</b></button>' +
    '<button type="button" data-act="local">' + ico(I.note, 18) + '本地音乐<b>' + (lc || '') + '</b></button></div>';
  h += '<div class="mu-sec"><span>中文热搜 · 一键听歌</span><button type="button" data-act="import-local">导入本地音乐</button></div>';
  h += '<div class="mu-cn">' + CN_QUICK.map(w => '<button type="button" data-act="cn-q" data-q="' + esc(w) + '">' + esc(w) + '</button>').join('') + '</div>';
  const key = 'trend:' + g, L = M.lists[key];
  h += '<div class="mu-sec">海外独立音乐 · ' + esc((GENRES.find(x => x[0] === g) || GENRES[0])[1]) + '</div>';
  h += '<div class="mu-chips">' + GENRES.map(x => '<button type="button" class="mu-chip' + (g === x[0] ? ' act' : '') + '" data-act="genre" data-g="' + esc(x[0]) + '">' + esc(x[1]) + '</button>').join('') + '</div>';
  if (!L || L.loading) h += skel(6);
  else if (L.err) h += msg('没取到歌', L.err, '<button type="button" class="mu-btn pri" data-act="retry" data-k="' + esc(key) + '">重试</button>');
  else if (!L.items.length) h += msg('这一类暂时没有能直接听的歌', '换一类看看');
  else h += rows(L.items, key);
  h += '<div class="mu-from">独立音乐来自 <a href="https://audius.co" data-act="audius">Audius</a> · 本地音乐离线锁屏可连播</div>';
  R('home').innerHTML = h;
  if (!L) loadList(key);
}
async function loadList(key, more) {   // key：'trend:曲风' 热门 / 'q:搜索词' 搜索
  const L = M.lists[key] = more ? M.lists[key] : { items: [], loading: true, err: '', done: false };
  if (more) { if (L.loading || L.done) return; L.loading = true; L.more = true; }
  const my = ++M.seq, account = acct;
  let r = null, raw = 0, err = '';
  const PAGE = 30;
  try {
    let j;
    if (key.indexOf('trend:') === 0) { const g = key.slice(6); j = await au('/tracks/trending', Object.assign({ time: 'week', limit: 50 }, g ? { genre: g } : {})); }
    else j = await au('/tracks/search', { query: key.slice(2), limit: PAGE, offset: L.off || 0 });   // 位置按 Audius 给过的条数算（不是能播的条数）
    raw = ((j && j.data) || []).length; r = tracksOf(j);
  } catch (e) { err = (e && e.message) || '出错了'; }
  if (account !== acct) return;
  L.loading = false; L.more = false;
  if (err) { if (!more) L.err = err; else B.toast(err); }
  else {
    const seen = new Set(L.items.map(x => x.id));
    const add = r.filter(x => !seen.has(x.id));
    L.items = L.items.concat(add); L.off = (L.off || 0) + raw;
    L.done = key.indexOf('trend:') === 0 || raw < PAGE;   // 热门一次拿 50 首就够；搜索：Audius 给的不满一页才算到底（能播的少不算）
    if (!L.done && key.indexOf('q:') === 0 && L.items.length < 10 && (L.pages = (L.pages || 0) + 1) < 4) { L.loading = false; loadList(key, true); return; }   // 能播的太少：自动再取一页（最多几页）
  }
  void my;
  const t = M.on && top(); if (t && (t.v === 'home' || (t.v === 'list' && t.d.key === key))) show();
}

/* ---------- 列表页：搜索结果、我喜欢、最近播放 ---------- */
function search(q) {
  q = String(q || '').replace(/\s+/g, ' ').trim(); if (!q) return;
  const key = 'q:' + q.toLowerCase(), bkey = 'b:' + q.toLowerCase();
  if (!M.lists[key] || M.lists[key].err) delete M.lists[key];
  if (!M.lists[bkey] || M.lists[bkey].err) delete M.lists[bkey];
  const src = /[\u3400-\u9fff]/.test(q) ? 'bili' : 'au';   // 中文先看 B 站（Audius 几乎没有中文歌），别的先看 Audius；上面能换
  const t = top(), d = { key: key, bkey: bkey, title: q, q: q, src: src };
  if (t && t.v === 'list' && t.d.q) { t.d = d; show(); } else go('list', d);
}
function listOf(key) {
  if (key === 'likes') return { items: likes(), done: true };
  if (key === 'recent') return { items: recent(), done: true };
  if (key === 'local') return { items: M.local, done: true };
  return M.lists[key] || null;
}
function renderList(t) {
  if (t.d.q && t.d.src === 'bili') { renderBiliList(t); return; }
  const key = t.d.key;
  if (key === 'local' && !M.localLoaded) { localList().then(() => { if (M.on && top() && top().v === 'list' && top().d.key === 'local') show(); }); }
  const L = listOf(key);
  R('ltitle').textContent = key === 'likes' ? '我喜欢' : key === 'recent' ? '最近播放' : key === 'local' ? '本地音乐' : '搜「' + t.d.title + '」';
  const box = R('list'); let h = '';
  const impBar = key === 'local' ? '<div class="mu-impbar"><span>存在本机浏览器里，断网、锁屏也能稳定连播（支持 MP3 / M4A / WAV / FLAC）</span><button type="button" class="mu-btn pri" style="margin:0;flex-shrink:0" data-act="import-local">导入音乐</button></div>' : '';
  if (!L || (L.loading && !L.items.length)) { h = skel(8); if (!L) loadList(key); }
  else if (L.err && !L.items.length) h = msg('没搜到', L.err, '<button type="button" class="mu-btn pri" data-act="retry" data-k="' + esc(key) + '">重试</button>');
  else if (!L.items.length && key.indexOf('q:') === 0 && !L.done) h = msg('前面 ' + (L.off || 0) + ' 首都不能直接听', '要付费或关注才能听的歌已经去掉了；后面可能还有', '<button type="button" class="mu-btn pri" data-act="more-res" data-k="' + esc(key) + '"' + (L.more ? ' disabled' : '') + '>' + (L.more ? '正在找…' : '继续往后找') + '</button>');
  else if (!L.items.length) h = key === 'local' ? msg('还没有导入本地音乐', '点上方「导入音乐」，从手机文件里选几首歌，就能锁屏连播') : key === 'likes' ? msg('还没有喜欢的歌', '听歌时点 ♡ 就会存在这里') : key === 'recent' ? msg('还没听过歌', '') : msg('没找到能直接听的歌', 'Audius 是独立音乐人的曲库，很多大明星的歌没有；换个说法，或者用英文搜');
  else {
    h = '<div style="padding:4px 0 2px">' + rows(L.items, key) + '</div>';
    if (key.indexOf('q:') === 0) h += L.done ? '<div class="mu-from">没有更多了</div>' : '<div style="text-align:center"><button type="button" class="mu-btn" data-act="more-res" data-k="' + esc(key) + '"' + (L.more ? ' disabled' : '') + '>' + (L.more ? '正在加载…' : '加载更多') + '</button></div>';
  }
  box.innerHTML = (t.d.q ? srcTabs('au') : impBar) + h;
}
const srcTabs = (on) => '<div class="mu-src" role="tablist"><button type="button" role="tab" data-act="src" data-s="bili"' + (on === 'bili' ? ' class="on" aria-selected="true"' : '') + '>B 站 · 中文歌多</button><button type="button" role="tab" data-act="src" data-s="au"' + (on === 'au' ? ' class="on" aria-selected="true"' : '') + '>Audius · 独立音乐</button></div>';

/* ---------- B 站（中文歌）：服务器替手机搜，用 B 站官方播放器在 App 里放 ---------- */
const bimg = (x, cls) => {
  const sz = cls === 'mu-big' ? '@480w_480h_1c.jpg' : '@160w_160h_1c.jpg';
  return x && x.pic ? '<img class="' + cls + '" src="' + esc(x.pic + sz) + '" data-raw="' + esc(x.pic) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '<div class="' + cls + '">' + ico(I.note, cls === 'mu-big' ? 64 : 20) + '</div>';
};
const biliToLike = x => ({ id: 'bili:' + x.bv, src: 'bili', bv: x.bv, t: x.t, a: x.a || '', d: x.d || 0, pic: x.pic || '', s: x.pic ? x.pic + '@160w_160h_1c.jpg' : '', m: x.pic || '', l: x.pic || '' });
function brows(list, key) {
  const c = M.bili && M.bili.item;
  return '<div class="mu-list">' + list.map((x, i) => '<div class="mu-row' + (c && c.bv === x.bv ? ' cur' : '') + '" data-act="brow" data-k="' + esc(key) + '" data-i="' + i + '">' + bimg(x, 'mu-art') +
    '<div class="mu-tx"><div class="mu-rt">' + esc(x.t) + '</div><div class="mu-rs">' + esc([x.a, x.d ? mmss(x.d) : ''].filter(Boolean).join(' · ')) + '</div></div></div>').join('') + '</div>';
}
async function loadBili(key, q, more) {
  const L = M.lists[key] = more ? M.lists[key] : { items: [], loading: true, err: '', page: 0, pages: 1, done: false, q: q };
  if (more) { if (L.loading || L.done) return; L.loading = true; L.more = true; }
  const account = acct;
  const j = B.call ? await B.call({ op: 'bili', q: L.q, page: L.page + 1 }, 15000) : { ok: false, msg: '请先更新 App' };
  if (account !== acct) return;
  L.loading = false; L.more = false;
  if (!j || !j.ok) { const m = (j && j.msg) || '出错了'; if (!more) L.err = m; else B.toast(m); }
  else {
    const seen = new Set(L.items.map(x => x.bv)), got = (j.list || []).filter(x => x && x.bv && !seen.has(x.bv));
    L.items = L.items.concat(got); L.page++; L.pages = j.pages || 1; L.done = L.page >= L.pages || !got.length;
  }
  const t = M.on && top(); if (t && t.v === 'list' && t.d.bkey === key && t.d.src === 'bili') show();
}
function renderBiliList(t) {
  const key = t.d.bkey, L = M.lists[key];
  R('ltitle').textContent = '搜「' + t.d.title + '」';
  let h = '';
  if (!L || (L.loading && !L.items.length)) { h = skel(8); if (!L) loadBili(key, t.d.q); }
  else if (L.err && !L.items.length) h = msg('B 站没搜到', L.err, '<button type="button" class="mu-btn pri" data-act="bretry" data-k="' + esc(key) + '">重试</button>');
  else if (!L.items.length) h = msg('B 站没找到', '换个说法试试');
  else h = '<div style="padding:2px 0">' + brows(L.items, key) + '</div>' + (L.done ? '<div class="mu-from">没有更多了</div>' : '<div style="text-align:center"><button type="button" class="mu-btn" data-act="bmore" data-k="' + esc(key) + '"' + (L.more ? ' disabled' : '') + '>' + (L.more ? '正在加载…' : '加载更多') + '</button></div>') +
    '<div class="mu-from">音源来自 B 站</div>';
  R('list').innerHTML = srcTabs('bili') + h;
}
let bhost = null;
const biliSrc = bv => 'https://player.bilibili.com/player.html?isOutside=true&bvid=' + encodeURIComponent(bv) + '&p=1&autoplay=1&danmaku=0';
function playBili(list, i) {
  const x = list && list[i]; if (!x) return;
  M.playSeq++; M.wait = false;
  if (audio && !audio.paused) audio.pause();   // Audius 的歌先停，不叠在一起
  const start = Math.max(0, Math.min(i - 50, list.length - 100));
  M.bili = { list: list.slice(start, start + 100), i: i - start, item: x };
  if (typeof M.biliVid !== 'boolean') M.biliVid = true;
  addRecent(biliToLike(x));
  if (!bhost) { bhost = document.createElement('div'); bhost.id = 'mu-bili'; document.body.appendChild(bhost); }
  bhost.innerHTML = '<iframe referrerpolicy="no-referrer" scrolling="no" allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen title="B 站播放器" src="' + esc(biliSrc(x.bv)) + '"></iframe>';
  paintBiliRows();
  if (M.on && top() && top().v === 'bili') renderBiliNow(); else if (M.on) go('bili');
  paintMini();
  try { window.dispatchEvent(new CustomEvent('chatter-music')); } catch (e) { /* 应用页的小组件跟着变 */ }
}
function biliStep(d) { const b = M.bili; if (!b || b.list.length < 2) return; playBili(b.list, (b.i + d + b.list.length) % b.list.length); }
function stopBili() {
  if (!M.bili) return;
  M.bili = null;
  if (bhost) bhost.innerHTML = '';   // 别人的播放器没法暂停，只能拿掉
  placeBili(); paintMini(); paintBiliRows();
  if (M.on && top() && top().v === 'bili') back();
  try { window.dispatchEvent(new CustomEvent('chatter-music')); } catch (e) { /* 应用页的小组件跟着变 */ }
}
function paintBiliRows() { if (!root) return; const c = M.bili && M.bili.item; root.querySelectorAll('[data-act="brow"]').forEach(r => { const L = r.dataset.k === 'bnow' ? (M.bili || {}).list : (M.lists[r.dataset.k] || {}).items, it = L && L[+r.dataset.i]; r.classList.toggle('cur', !!(c && it && it.bv === c.bv)); }); }
function placeBili() {   // B 站的播放器一直留在页面里（挪位置会重新加载）：展开画面时盖在框上，默认收起时挪到屏幕外接着放
  if (!bhost) return;
  const slot = M.on && M.bili && M.biliVid && top() && top().v === 'bili' && root && R('slot');
  if (slot) {
    const r = slot.getBoundingClientRect(), bar = V('bili')?.querySelector('.mu-bar'), barBot = bar ? bar.getBoundingClientRect().bottom : 0;
    const topClip = barBot > 0 ? Math.max(0, barBot - r.top) : 0;
    if (barBot > 0 && r.bottom <= barBot) { bhost.style.left = '-9999px'; bhost.style.clipPath = ''; }
    else { bhost.style.left = r.left + 'px'; bhost.style.top = r.top + 'px'; bhost.style.width = r.width + 'px'; bhost.style.height = r.height + 'px'; bhost.style.clipPath = topClip > 0 ? 'inset(' + topClip + 'px 0 0 0)' : ''; }
  } else { bhost.style.left = '-9999px'; bhost.style.top = '0px'; bhost.style.width = '320px'; bhost.style.height = '180px'; bhost.style.clipPath = ''; }
}
addEventListener('resize', placeBili);
function renderBiliNow() {
  const b = M.bili, box = R('bili');
  if (!b) { box.innerHTML = msg('没有在放 B 站的歌', ''); placeBili(); return; }
  const x = b.item, liked = isLiked('bili:' + x.bv);
  box.innerHTML = (M.biliVid ? '<div class="mu-slot" data-r="slot"></div>' : bimg(x, 'mu-big')) +
    '<div class="mu-nt"><div class="mu-tx"><div class="mu-rt">' + esc(x.t) + '</div><div class="mu-rs">' + esc([x.a, x.d ? mmss(x.d) : ''].filter(Boolean).join(' · ')) + '</div></div>' +
    '<button type="button" class="mu-ib mu-like' + (liked ? ' on' : '') + '" data-act="blike" aria-label="' + (liked ? '取消喜欢' : '喜欢') + '">' + ico(liked ? I.heartOn : I.heart, 24) + '</button></div>' +
    '<div class="mu-ctl"><button type="button" class="mu-ib mu-side" data-act="bprev" aria-label="上一首"' + (b.list.length < 2 ? ' disabled' : '') + '>' + ico(I.prev, 28) + '</button>' +
    '<button type="button" class="mu-btn" style="margin:0" data-act="bvid">' + (M.biliVid ? '收起画面' : '展开播放器') + '</button>' +
    '<button type="button" class="mu-ib mu-side" data-act="bnext" aria-label="下一首"' + (b.list.length < 2 ? ' disabled' : '') + '>' + ico(I.next, 28) + '</button>' +
    '<button type="button" class="mu-ib mu-side" data-act="bsend" aria-label="发给好友">' + ico(I.send, 22) + '</button></div>' +
    '<div class="mu-state">' + (M.biliVid ? '点画面里的播放键即可开始；收起画面或离开这一页也会接着放。' : '如果手机没有自动出声，点“展开播放器”手动点一下播放键即可；离开这一页也会接着放。') + '</div>' +
    (b.list.length > 1 ? '<div class="mu-up"><div class="mu-sec">歌单队列</div>' + brows(b.list, 'bnow') + '</div>' : '') +
    '<div class="mu-from">音源与播放器来自 B 站 · <a href="' + esc('https://www.bilibili.com/video/' + x.bv) + '" data-act="bopen">去 B 站打开</a></div>';
  requestAnimationFrame(placeBili);
}

/* ---------- 播放 ---------- */
function ensureAudio() {
  if (audio) return audio;
  audio = document.createElement('audio');
  audio.id = 'mu-audio'; audio.preload = 'auto'; audio.setAttribute('playsinline', ''); audio.style.display = 'none';
  document.body.appendChild(audio);
  audio.addEventListener('play', () => { M.wait = false; if (M.bili) stopBili(); paint(); emitMusicEv('play'); });
  audio.addEventListener('playing', () => { M.wait = false; M.failRow = 0; paint(); emitMusicEv('playing'); });
  audio.addEventListener('pause', () => { M.wait = false; paint(); saveNow(); emitMusicEv('pause'); });   // 缓冲中点了暂停：不再一直显示“正在缓冲…”
  audio.addEventListener('waiting', () => { M.wait = true; paintState(); emitMusicEv('waiting'); });
  audio.addEventListener('ended', () => { emitMusicEv('ended'); onEnded(); });
  audio.addEventListener('error', () => { emitMusicEv('error'); onAudioError(); });
  audio.addEventListener('loadedmetadata', () => { if (M.resumeAt) { try { audio.currentTime = M.resumeAt; } catch (e) { /* 不支持就从头 */ } M.resumeAt = 0; } paintProg(); });
  audio.addEventListener('timeupdate', () => { paintProg(); if (Date.now() - (M.savedAt || 0) > 5000) saveSync(); });   // 放的时候每 5 秒记一次位置
  document.addEventListener('visibilitychange', () => { if (document.hidden && cur()) saveSync(); });   // 切到后台、锁屏：马上记下
  // 别的声音（语音消息、视频、通话）开始放：音乐先停，免得两个声音叠在一起（iPhone 上还可能让通话没声音）
  document.addEventListener('play', e => { const x = e.target; if (x !== audio && !x.muted && audio && !audio.paused) audio.pause(); }, true);   // 静音的视频（比如通话里自己的画面）不算
  setupSession();
  return audio;
}
function emitMusicEv(type) {
  try {
    const t = cur();
    const d = M.bili
      ? { type, src: 'bili', bv: (M.bili.item && M.bili.item.bv) || '', t: (M.bili.item && M.bili.item.t) || '', playing: true, waiting: false, currentTime: 0, duration: 0 }
      : { type, src: t ? (t.local ? 'local' : 'au') : '', id: (t && t.id) || '', t: (t && t.t) || '', playing: !!(audio && !audio.paused), waiting: !!M.wait, currentTime: (audio && Number.isFinite(audio.currentTime)) ? audio.currentTime : 0, duration: (audio && Number.isFinite(audio.duration)) ? audio.duration : ((t && t.d) || 0) };
    window.dispatchEvent(new CustomEvent('chatter-music-ev', { detail: d }));
  } catch (e) {}
}
function playAt(list, i, from) {
  M.restored = true;   // 把这串歌作为播放列表，从第 i 首开始放
  if (!list || !list[i]) return;
  const start = Math.max(0, Math.min(i - 100, list.length - 200));   // 播放列表最多 200 首：取所选这首前后的一段（以前只取前 200 首，第 201 首就放不了）
  M.q = list.slice(start, start + 200); M.i = i - start; M.order = null; M.nextUp = null; M.from = from || '';
  emitMusicEv('trackchange');
  startCur(true);
}
function startCur(autoplay, keepPos) {   // keepPos：重开 App 后第一次点播放，从上次的位置接着放
  const t = cur(); if (!t) return;
  const seq = ++M.playSeq;
  if (!keepPos) M.resumeAt = 0;
  ensureAudio();
  if (autoplay && M.bili) stopBili();
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {}
  revokeBlobUrl();
  M.wait = !!autoplay;
  if (t.src === 'local') {
    if (root && M.on && top() && top().v === 'now') renderNow(); else paint();
    localGetBlob(t.id).then(blob => {
      if (seq !== M.playSeq || !cur() || cur().id !== t.id) return;
      if (!blob) {
        M.wait = false; M.failRow = (M.failRow || 0) + 1; B.toast('这首本地音乐已被删除');
        M.q = M.q.filter(x => x && x.id !== t.id);
        if (M.q.length && M.failRow < 3) { M.i = Math.min(M.i, M.q.length - 1); startCur(autoplay); } else { M.failRow = 0; paint(); }
        return;
      }
      M.failRow = 0;
      const u = URL.createObjectURL(blob);
      M.blobUrl = u;
      audio.src = u;
      if (autoplay) { const p = audio.play(); if (p && p.catch) p.catch(err => { if (seq !== M.playSeq) return; M.wait = false; if (err && err.name === 'NotAllowedError') B.toast('点一下播放键开始播放'); paint(); }); }
      addRecent(t); setMeta(t); saveNow();
      paint();
    }).catch(() => { if (seq === M.playSeq) { M.wait = false; B.toast('读取本地音乐失败'); paint(); } });
    return;
  }
  audio.src = streamUrl(t.id);
  if (autoplay) { const p = audio.play(); if (p && p.catch) p.catch(err => { if (seq !== M.playSeq) return; M.wait = false; if (err && err.name === 'NotAllowedError') B.toast('点一下播放键开始播放'); paint(); }); }
  addRecent(t); setMeta(t); saveNow();
  if (root && M.on && top() && top().v === 'now') renderNow(); else paint();   // 换了歌：正在播放页整页换成新的这首
}
function toggle() {
  const t = cur(); if (!t) return;
  ensureAudio();
  if (M.wait && !audio.src) { M.playSeq++; M.wait = false; paint(); return; }
  if (!audio.src) { startCur(true, true); return; }
  if (audio.paused) { const p = audio.play(); if (p && p.catch) p.catch(() => { /* 没在点击里，系统不让放 */ }); } else audio.pause();
}
function nextIndex(dir) {
  const n = M.q.length; if (!n) return -1;
  if (M.mode === 'shuffle' && n > 1) {
    if (!M.order || M.order.length !== n) { const o = M.q.map((_, k) => k).filter(k => k !== M.i); for (let k = o.length - 1; k > 0; k--) { const r = Math.floor(Math.random() * (k + 1)); [o[k], o[r]] = [o[r], o[k]]; } M.order = [M.i].concat(o); }
    const p = M.order.indexOf(M.i); return M.order[(p + dir + n) % n];
  }
  return (M.i + dir + n) % n;
}
function takeNextUp() {   // 用户点过“下一首播放”的那首：不管是随机还是单曲循环，下一首都先放它（只放一次）
  const id = M.nextUp; M.nextUp = null;
  const k = id ? M.q.findIndex(x => x.id === id) : -1;
  if (k < 0) return -1;
  if (M.order) { const o = M.order.filter(x => x !== k), p = o.indexOf(M.i); o.splice(p + 1, 0, k); M.order = o; }   // 随机的顺序里挪到正在放的后面：之后接着原来的随机，不重复
  return k;
}
function step(dir, auto) {
  if (!M.q.length) return;
  if (dir < 0 && audio && audio.currentTime > 3) { seekTo(0); return; }   // 放了 3 秒以上点“上一首”：先回到这首开头
  const forced = dir > 0 ? takeNextUp() : -1;
  if (forced < 0 && auto && M.mode === 'one') { seekTo(0); audio.play().catch(() => { /* 系统不让就停着 */ }); return; }
  const k = forced >= 0 ? forced : nextIndex(dir); if (k < 0) return;
  M.i = k; startCur(true);
}
function onEnded() { step(1, true); }
function onAudioError() {   // 这首放不出来：说一声，自动换下一首（连续 3 首都不行就停下，免得一直转）
  const t = cur(); if (!t || !audio.src) return;
  M.wait = false; M.failRow++;
  if (M.failRow >= 3 || M.q.length < 2) { B.toast(t.src === 'local' ? '这首本地音频无法播放，可能格式不受当前设备支持' : '放不出来：可能是网络不好，或者 Audius 暂时连不上'); M.failRow = 0; paint(); return; }
  B.toast('“' + t.t + '”放不出来，换下一首');
  const k = nextIndex(1); if (k < 0) return; M.i = k; startCur(true);
}
function seekTo(frac) {   // frac：0~1；传 0 就是回到开头
  if (!audio) return;
  const d = isFinite(audio.duration) && audio.duration ? audio.duration : ((cur() && cur().d) || 0);
  try { audio.currentTime = d * Math.max(0, Math.min(1, frac)); } catch (e) { /* 还没加载好 */ }
  paintProg();
}

/* ---------- 锁屏、耳机线控、车载：系统的“正在播放” ---------- */
function setupSession() {
  const ms = navigator.mediaSession; if (!ms) return;
  const on = (k, f) => { try { ms.setActionHandler(k, f); } catch (e) { /* 这台设备不支持这个按钮 */ } };
  on('play', () => toggle()); on('pause', () => { if (audio && !audio.paused) audio.pause(); });
  on('previoustrack', () => step(-1)); on('nexttrack', () => step(1));
  on('seekto', d => { if (audio && d && isFinite(d.seekTime)) { try { audio.currentTime = d.seekTime; } catch (e) { /* 没关系 */ } } });
  on('seekbackward', d => { if (audio) audio.currentTime = Math.max(0, audio.currentTime - ((d && d.seekOffset) || 10)); });
  on('seekforward', d => { if (audio) audio.currentTime = audio.currentTime + ((d && d.seekOffset) || 10); });
}
function setMeta(t) {
  const ms = navigator.mediaSession; if (!ms || typeof window.MediaMetadata !== 'function') return;
  try {
    const aw = []; if (t.s) aw.push({ src: t.s, sizes: '150x150', type: 'image/jpeg' }); if (t.m) aw.push({ src: t.m, sizes: '480x480', type: 'image/jpeg' }); if (t.l) aw.push({ src: t.l, sizes: '1000x1000', type: 'image/jpeg' });
    ms.metadata = new window.MediaMetadata({ title: t.t, artist: t.a, album: t.src === 'local' ? 'Chatter · 本地音乐' : 'Chatter · Audius', artwork: aw });
  } catch (e) { /* 不支持就算了 */ }
}

/* ---------- 正在播放页 ---------- */
function renderNow() {
  const t = cur(), box = R('now');
  if (!t) { box.innerHTML = msg('还没有在放的歌', ''); return; }
  const md = MODES.find(x => x[0] === M.mode) || MODES[0];
  const up = [];
  const nu = M.nextUp && M.q.find(x => x.id === M.nextUp);
  if (nu && M.mode === 'shuffle') up.push(nu);
  for (let k = 1; k <= Math.min(8, M.q.length - 1); k++) { const j = M.mode === 'shuffle' ? null : (M.i + k) % M.q.length; if (j != null && M.q[j]) up.push(M.q[j]); }
  box.innerHTML = art(t, 'l', 'mu-big') +
    '<div class="mu-nt"><div class="mu-tx"><div class="mu-rt">' + esc(t.t) + '</div><div class="mu-rs">' + esc(t.a) + '</div></div><button type="button" class="mu-ib mu-like' + (isLiked(t.id) ? ' on' : '') + '" data-act="like" aria-label="喜欢">' + ico(isLiked(t.id) ? I.heartOn : I.heart, 24) + '</button></div>' +
    '<div class="mu-prog"><input type="range" min="0" max="1000" step="1" value="0" data-r="seek" aria-label="播放进度"><div class="mu-times"><span data-r="t0">0:00</span><span data-r="t1">' + esc(t.d ? mmss(t.d) : '') + '</span></div></div>' +
    '<div class="mu-ctl"><button type="button" class="mu-ib mu-side' + (M.mode !== 'list' ? ' on' : '') + '" data-act="mode" aria-label="' + esc(md[1]) + '">' + ico(md[2], 22) + '</button>' +
    '<button type="button" class="mu-ib" data-act="prev" aria-label="上一首">' + ico(I.prev, 30) + '</button>' +
    '<button type="button" class="mu-ib mu-pp" data-act="toggle" data-r="pp" aria-label="播放 / 暂停"></button>' +
    '<button type="button" class="mu-ib" data-act="next" aria-label="下一首">' + ico(I.next, 30) + '</button>' +
    (t.src === 'local' ? '' : '<button type="button" class="mu-ib mu-side" data-act="send" aria-label="发给好友">' + ico(I.send, 22) + '</button>') + '</div>' +
    '<div class="mu-state" data-r="state"></div>' +
    (up.length ? '<div class="mu-up"><div class="mu-sec">接下来</div>' + rows(up, 'up') + '</div>' : M.mode === 'shuffle' && M.q.length > 1 ? '<div class="mu-state">随机播放：' + M.q.length + ' 首里随便挑</div>' : '') +
    (t.src === 'local' ? '<div class="mu-from">本地音乐 · 离线锁屏可连播</div>' : '<div class="mu-from">来自 <a href="' + esc('https://audius.co' + (t.p || '')) + '" data-act="audius">Audius</a></div>');
  M.upList = up;
  paint();
}
function paintState() {
  if (!root) return;
  const s = R('state'); if (!s) return;
  s.textContent = M.wait ? '正在缓冲…' : '';
}
function paintProg() {
  const t = cur(); if (!t || !audio) return;
  const d = isFinite(audio.duration) && audio.duration ? audio.duration : t.d, c = (!audio.src && M.resumeAt) ? M.resumeAt : (audio.currentTime || 0), f = d ? Math.min(1, c / d) : 0;
  if (root && M.on && top() && top().v === 'now' && !M.seeking) {
    const sk = R('seek'); if (sk) sk.value = String(Math.round(f * 1000));
    const a = R('t0'), b = R('t1'); if (a) a.textContent = mmss(c); if (b && d) b.textContent = mmss(d);
  }
  if (mini) { const bar = mini.querySelector('i'); if (bar) bar.style.width = (f * 100).toFixed(1) + '%'; }
  try { if (navigator.mediaSession && navigator.mediaSession.setPositionState && d && isFinite(d)) navigator.mediaSession.setPositionState({ duration: d, position: Math.min(c, d), playbackRate: audio.playbackRate || 1 }); } catch (e) { /* 不支持就算了 */ }
}
function paint() {   // 播放 / 暂停按钮、列表里正在放的那首、迷你条
  const playing = audio && !audio.paused;
  if (root) {
    const pp = R('pp'); if (pp) pp.innerHTML = ico(playing ? I.pause : I.play, 32);
    root.querySelectorAll('.mu-row[data-from]').forEach(r => { const L = r.dataset.from === 'up' ? M.upList : (listOf(r.dataset.from) || {}).items, it = L && L[+r.dataset.i]; r.classList.toggle('cur', !!(it && cur() && it.id === cur().id)); });
    paintState();
  }
  try { if (navigator.mediaSession) navigator.mediaSession.playbackState = playing ? 'playing' : (cur() ? 'paused' : 'none'); } catch (e) { /* 不支持就算了 */ }
  paintMini();
  try { window.dispatchEvent(new CustomEvent('chatter-music')); } catch (e) { /* 应用页的小组件跟着变 */ }
}

function stopAudio() {
  clearTimeout(saveT);
  if (M.bili) stopBili();
  M.playSeq++;
  if (audio) { try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) {} }
  revokeBlobUrl();
  M.q = []; M.i = -1; M.order = null; M.nextUp = null; M.upList = [];
  M.wait = false; M.resumeAt = 0; M.failRow = 0;
  if (B.uid()) LSs(uidKey('ch2muNow'), null);
  try { if (navigator.mediaSession) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } } catch (e) {}
  if (mini) { mini.dataset.k = ''; mini.classList.remove('on'); }
  const im = root && root.querySelector('#mu-in-mini');
  if (im) { im.dataset.k = ''; im.classList.remove('on'); }
  if (root) root.classList.remove('has-mini');
  if (M.on && top() && top().v === 'now') back();
  paint();
}
function ensureInMini() {
  if (!root) return null;
  let im = root.querySelector('#mu-in-mini');
  if (!im) {
    im = document.createElement('div'); im.id = 'mu-in-mini'; im.setAttribute('role', 'button');
    im.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (b && b.dataset.act === 'mini-pp') { e.stopPropagation(); toggle(); return; }
      if (b && b.dataset.act === 'mini-next') { e.stopPropagation(); if (M.bili) biliStep(1); else step(1); return; }
      if (b && b.dataset.act === 'mini-close') { e.stopPropagation(); stopAudio(); return; }
      if (b && b.dataset.act === 'mini-stop') { e.stopPropagation(); stopBili(); return; }
      open(M.bili ? 'bili' : 'now');
    });
    im.addEventListener('error', e => { const ig = e.target; if (ig && ig.tagName === 'IMG') artFallback(ig); }, true);
    root.appendChild(im);
  }
  return im;
}
/* ---------- 迷你播放条：在主界面底部（聊天里不显示） ---------- */
function paintMini() {
  const t = cur();
  if (!mini) {
    if (!t && !M.bili) return;
    const nav = document.querySelector('#app-view .app-nav'); if (!nav) return;
    mini = document.createElement('div'); mini.id = 'mu-mini'; mini.setAttribute('role', 'button'); mini.setAttribute('aria-label', '正在播放，点开');
    nav.parentNode.insertBefore(mini, nav);
    mini.addEventListener('click', e => {
      const b = e.target.closest('[data-act]');
      if (b && b.dataset.act === 'mini-pp') { e.stopPropagation(); toggle(); return; }
      if (b && b.dataset.act === 'mini-next') { e.stopPropagation(); if (M.bili) biliStep(1); else step(1); return; }
      if (b && b.dataset.act === 'mini-stop') { e.stopPropagation(); stopBili(); return; }
      if (b && b.dataset.act === 'mini-close') { e.stopPropagation(); stopAudio(); return; }
      open(M.bili ? 'bili' : 'now');
    });
    mini.addEventListener('error', e => { const im = e.target; if (im && im.tagName === 'IMG') artFallback(im); }, true);
  }
  if (M.bili) {   // 在放 B 站的：显示它，能点回去、切下一首或停掉
    const x = M.bili.item, hasNext = M.bili.list && M.bili.list.length > 1, k = 'b|' + x.bv + '|' + (hasNext ? 1 : 0);
    const nextBtn = hasNext ? '<button type="button" class="mu-ib" data-act="mini-next" aria-label="下一首">' + ico(I.next, 20) + '</button>' : '';
    if (mini.dataset.k !== k) { mini.dataset.k = k; mini.innerHTML = bimg(x, 'mu-art') + '<div class="mu-tx"><div class="mu-rt">' + esc(x.t) + '</div><div class="mu-rs">B 站 · ' + esc(x.a || '') + '</div></div>' + nextBtn + '<button type="button" class="mu-ib" data-act="mini-stop" aria-label="停止">' + ico(I.x, 22) + '</button>'; }
    mini.classList.toggle('on', !M.on);
    if (root) {
      const im = ensureInMini();
      const curV = (top() || {}).v, showIn = M.on && (curV === 'home' || curV === 'list');
      if (im) {
        im.classList.toggle('on', !!showIn);
        if (showIn && im.dataset.k !== k) {
          im.dataset.k = k;
          im.innerHTML = bimg(x, 'mu-art') + '<div class="mu-tx"><div class="mu-rt">' + esc(x.t) + '</div><div class="mu-rs">B 站 · ' + esc(x.a || '') + '</div></div>' + nextBtn + '<button type="button" class="mu-ib" data-act="mini-stop" aria-label="关闭播放器">' + ico(I.x, 18) + '</button>';
        }
      }
      root.classList.toggle('has-mini', !!(im && showIn));
    }
    return;
  }
  if (!t) {
    mini.classList.remove('on');
    const im = root && root.querySelector('#mu-in-mini');
    if (im) im.classList.remove('on');
    if (root) root.classList.remove('has-mini');
    return;
  }
  const playing = audio && !audio.paused, tid = 'a|' + t.id;
  if (mini.dataset.k !== tid) {
    mini.dataset.k = tid;
    mini.innerHTML = art(t, 's', 'mu-art') + '<div class="mu-tx"><div class="mu-rt">' + esc(t.t) + '</div><div class="mu-rs">' + esc(t.a) + '</div></div>' +
      '<button type="button" class="mu-ib" data-act="mini-pp" aria-label="' + (playing ? '暂停' : '播放') + '">' + ico(playing ? I.pause : I.play, 24) + '</button>' +
      '<button type="button" class="mu-ib" data-act="mini-next" aria-label="下一首">' + ico(I.next, 20) + '</button>' +
      '<button type="button" class="mu-ib" data-act="mini-close" aria-label="关闭播放器">' + ico(I.x, 18) + '</button><i></i>';
  } else {
    const ppb = mini.querySelector('[data-act="mini-pp"]');
    if (ppb) { ppb.setAttribute('aria-label', playing ? '暂停' : '播放'); ppb.innerHTML = ico(playing ? I.pause : I.play, 24); }
  }
  mini.classList.toggle('on', !M.on);
  if (root) {
    const im = ensureInMini();
    const curV = (top() || {}).v;
    const showIn = M.on && (curV === 'home' || curV === 'list') && (t || M.bili);
    im.classList.toggle('on', !!showIn);
    root.classList.toggle('has-mini', !!showIn);
    if (showIn && im.dataset.k !== tid) {
      im.dataset.k = tid;
      im.innerHTML = art(t, 's', 'mu-art') + '<div class="mu-tx"><div class="mu-rt">' + esc(t.t) + '</div><div class="mu-rs">' + esc(t.a) + '</div></div>' +
        '<button type="button" class="mu-ib" data-act="mini-pp" aria-label="' + (playing ? '暂停' : '播放') + '">' + ico(playing ? I.pause : I.play, 24) + '</button>' +
        '<button type="button" class="mu-ib" data-act="mini-next" aria-label="下一首">' + ico(I.next, 20) + '</button>' +
        '<button type="button" class="mu-ib" data-act="mini-close" aria-label="关闭播放器">' + ico(I.x, 18) + '</button>';
    } else if (showIn) {
      const ppb = im.querySelector('[data-act="mini-pp"]');
      if (ppb) { ppb.setAttribute('aria-label', playing ? '暂停' : '播放'); ppb.innerHTML = ico(playing ? I.pause : I.play, 24); }
    }
  }
  paintProg();
}
function restore() {   // 重开 App：把上次的播放列表放回来（不自动播放，点了从上次的位置接着放）
  if (M.restored || !B.uid()) return; M.restored = true;
  const s = LSg(uidKey('ch2muNow'), null);
  if (!s || !Array.isArray(s.q) || !s.q[s.i]) return;
  M.q = s.q; M.i = s.i; M.mode = MODES.some(x => x[0] === s.mode) ? s.mode : 'list';
  M.resumeAt = +s.at || 0;   // 先不连 Audius（不花流量）：点播放时才去取，取到后跳到上次的位置
  ensureAudio(); setMeta(cur()); paint();
}

/* ---------- 点击 ---------- */
function playNext(t) {   // 把这首排到正在放的那首后面：先记住正在放的是哪首，再从列表里拿掉重复的、插进去
  if (!t || t.src === 'bili') return;
  restore();
  const c = cur(); if (!c) { playAt([t], 0); B.toast('开始播放“' + t.t + '”'); return; }
  if (c.id === t.id) { B.toast('正在放的就是这首'); return; }
  const q = M.q.filter(x => x.id !== t.id); let k = q.findIndex(x => x.id === c.id);
  if (k < 0) return;
  q.splice(k + 1, 0, t); if (q.length > 200) { if (k + 1 >= 200) { q.shift(); k--; } q.length = 200; } M.q = q; M.i = k; M.order = null; M.nextUp = t.id; saveNow();
  B.toast('下一首放“' + t.t + '”'); show();
}
function rowList(from) { return from === 'up' ? M.upList : (listOf(from) || {}).items; }
function trackActs(t, from, i) {
  const liked = isLiked(t.id);
  B.acts(t.t, [
    { label: liked ? '取消喜欢' : '喜欢', fn: () => { const on = toggleLike(t); B.toast(on ? '已加到“我喜欢”' : '已取消喜欢'); show(); } },
    t.src !== 'bili' && cur() && M.q.length ? { label: '下一首播放', fn: () => playNext(t) } : null,
    t.src === 'local' ? null : { label: '发给好友', fn: () => t.src === 'bili' ? B.forward('\u2063M\u2063' + JSON.stringify({ src: 'bili', bv: t.bv, t: t.t, a: t.a || '', art: t.pic || '', d: t.d || 0 }) + '\u2063https://www.bilibili.com/video/' + t.bv) : B.forward('\u2063M\u2063' + JSON.stringify({ src: 'au', id: t.id, t: t.t, a: t.a || '', art: t.m || t.s || '', d: t.d || 0, p: t.p || '' }) + '\u2063https://audius.co' + (t.p || '')) },
    t.src === 'local' ? { label: '删除这首本地音乐', fn: () => localDel(t.id) } : null,
    from === 'recent' ? { label: '从最近播放里删掉', fn: () => { LSs(uidKey('ch2muRecent'), recent().filter(x => x.id !== t.id)); show(); } } : null,
    { label: '取消', fn: null }
  ].filter(Boolean));
  void i;
}
function onClick(e) {
  const el = e.target.closest('[data-act]'); if (!el || !root.contains(el)) return;
  if (el.tagName === 'A' || e.target.closest('a')) e.preventDefault();
  const act = el.dataset.act;
  switch (act) {
    case 'back': back(); break;
    case 'clear': { const f = el.closest('.mu-field'), inp = f.querySelector('input'); inp.value = ''; f.classList.remove('has'); inp.focus(); break; }
    case 'genre': M.genre = el.dataset.g || ''; renderHome(); { const sc = V('home').querySelector('.mu-sc'); if (sc) sc.scrollTop = 0; } break;
    case 'retry': delete M.lists[el.dataset.k]; show(); break;
    case 'more-res': { const L0 = M.lists[el.dataset.k]; if (L0) L0.pages = 0; loadList(el.dataset.k, true); show(); break; }   // 用户自己点的：这次又可以自动多取几页
    case 'likes': go('list', { key: 'likes' }); break;
    case 'recent': go('list', { key: 'recent' }); break;
    case 'local': go('list', { key: 'local' }); break;
    case 'import-local': triggerLocalImport(); break;
    case 'cn-q': if (el.dataset.q) search(el.dataset.q); break;
    case 'row': { const L = rowList(el.dataset.from), i = +el.dataset.i, t = L && L[i]; if (!t) break;
      if (t.src === 'bili' && t.bv) {
        const bList = L.filter(x => x && x.src === 'bili' && x.bv).map(x => ({ bv: x.bv, t: x.t, a: x.a || '', d: x.d || 0, pic: x.pic || '' }));
        const bi = Math.max(0, bList.findIndex(x => x.bv === t.bv));
        playBili(bList.length ? bList : [{ bv: t.bv, t: t.t, a: t.a || '', d: t.d || 0, pic: t.pic || '' }], bi);
        break;
      }
      if (cur() && cur().id === t.id) { if (audio && audio.paused) toggle(); if (!top() || top().v !== 'now') go('now'); break; }
      if (el.dataset.from === 'up') { const k = M.q.findIndex(x => x.id === t.id); if (k >= 0) { M.i = k; startCur(true); } break; }
      const auList = L.filter(x => !x.src || x.src !== 'bili');
      const ai = Math.max(0, auList.findIndex(x => x.id === t.id));
      playAt(auList, ai, el.dataset.from); go('now'); break; }
    case 'row-more': e.stopPropagation(); { const L = rowList(el.dataset.from), t = L && L[+el.dataset.i]; if (t) trackActs(t, el.dataset.from, +el.dataset.i); } break;
    case 'toggle': toggle(); break;
    case 'prev': step(-1); break;
    case 'next': step(1); break;
    case 'mode': { const k = MODES.findIndex(x => x[0] === M.mode), n = MODES[(k + 1) % MODES.length]; M.mode = n[0]; M.order = null; saveNow(); B.toast(n[1]); renderNow(); break; }
    case 'like': { const on = toggleLike(cur()); B.toast(on ? '已加到“我喜欢”' : '已取消喜欢'); renderNow(); break; }
    case 'send': { const t = cur(); if (t) B.forward('\u2063M\u2063' + JSON.stringify({ src: 'au', id: t.id, t: t.t, a: t.a || '', art: t.m || t.s || '', d: t.d || 0, p: t.p || '' }) + '\u2063https://audius.co' + (t.p || '')); break; }
    case 'now-more': { const t = cur(); if (t) trackActs(t, 'now', M.i); break; }
    case 'audius': if (B.link) B.link(el.getAttribute('href'), 'Audius'); break;
    case 'src': { const t = top(); if (t && t.d.q) { t.d.src = el.dataset.s; show(); const sc = V('list').querySelector('.mu-sc'); if (sc) sc.scrollTop = 0; } break; }
    case 'bretry': delete M.lists[el.dataset.k]; show(); break;
    case 'bmore': { const L0 = M.lists[el.dataset.k]; if (L0) loadBili(el.dataset.k, L0.q, true); show(); break; }
    case 'brow': { const L = el.dataset.k === 'bnow' ? (M.bili || {}).list : (M.lists[el.dataset.k] || {}).items, i = +el.dataset.i, x = L && L[i]; if (!x) break;
      if (M.bili && M.bili.item.bv === x.bv) { if (top().v !== 'bili') go('bili'); break; }
      playBili(L, i); break; }
    case 'bprev': biliStep(-1); break;
    case 'bnext': biliStep(1); break;
    case 'bvid': M.biliVid = !M.biliVid; renderBiliNow(); break;
    case 'blike': { const x = M.bili && M.bili.item; if (x) { const on = toggleLike(biliToLike(x)); B.toast(on ? '已加到“我喜欢”' : '已取消喜欢'); renderBiliNow(); } break; }
    case 'bopen': { const x = M.bili && M.bili.item; if (x) { const u = 'https://www.bilibili.com/video/' + x.bv; if (B.link) B.link(u, x.t || 'B 站'); else window.open(u, '_blank', 'noopener'); } break; }
    case 'bsend': { const x = M.bili && M.bili.item; if (x) B.forward('\u2063M\u2063' + JSON.stringify({ src: 'bili', bv: x.bv, t: x.t, a: x.a || '', art: x.pic || '', d: x.d || 0 }) + '\u2063https://www.bilibili.com/video/' + x.bv); break; }
    case 'bili-stop': stopBili(); break;
  }
}

/* ---------- 换账号 ---------- */
function resetAccount() {
  acct++;
  stopBili(); if (bhost) { bhost.remove(); bhost = null; }
  M.playSeq++;
  if (audio) { try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (e) { /* 没关系 */ } }
  revokeBlobUrl();
  if (localDb) { try { localDb.close(); } catch (e) {} localDb = null; } localDbUid = ''; localDbP = null;
  M.q = []; M.i = -1; M.order = null; M.nextUp = null; M.lists = {}; M.restored = false; M.genre = ''; M.upList = []; M.resumeAt = 0; M.local = []; M.localLoaded = false; M.wait = false; M.failRow = 0; M.seeking = false;
  close();
  if (root) { root.remove(); root = null; }   // 页面整个拿掉、下次重建：搜索框、列表里不会留着上一个账号的东西
  if (mini) { mini.remove(); mini = null; }
  try { if (navigator.mediaSession) { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } } catch (e) { /* 不支持就算了 */ }
}

window.ChatterMusic = {
  open: open, onPop: onPop, isOpen: () => M.on, isBusy: () => !!(M.wait || M.bili || (audio && !audio.paused)), closeNow: close, resetAccount: resetAccount, restore: () => { restore(); },
  toggle: () => { if (M.bili) stopBili(); else toggle(); }, next: () => { if (M.bili) biliStep(1); else step(1); },
  pause: () => { const wasWait = M.wait; M.playSeq++; M.wait = false; if (audio && !audio.paused) audio.pause(); stopBili(); if (wasWait) paint(); },
  stop: stopAudio,   // 来电、打电话、录语音：B 站的没法暂停，只能停掉
  now: () => { if (M.bili) { const x = M.bili.item; return { t: x.t, a: 'B 站 · ' + (x.a || ''), rawA: x.a || '', art: x.pic ? x.pic + '@160w_160h_1c.jpg' : '', bv: x.bv || '', src: 'bili', playing: true, waiting: false, bili: true }; } const t = cur(); return t ? { id: t.id || '', t: t.t, a: t.a, art: t.s, d: t.d || 0, mir: t.mir || [], p: t.p || '', local: !!t.local, src: t.local ? 'local' : 'au', playing: !!(audio && !audio.paused), waiting: !!M.wait } : (M.wait ? { t: '', a: '', art: '', playing: false, waiting: true } : null); },
  getPlayback: () => {
    if (M.bili) { const x = M.bili.item || {}; return { src: 'bili', bv: x.bv || '', t: x.t || '', a: x.a || '', art: x.pic ? x.pic + '@160w_160h_1c.jpg' : '', playing: true, currentTime: 0, duration: 0, local: false }; }
    const t = cur();
    return t ? { src: t.local ? 'local' : 'au', id: t.id || '', t: t.t || '', a: t.a || '', art: t.s || '', playing: !!(audio && !audio.paused), currentTime: (audio && Number.isFinite(audio.currentTime)) ? audio.currentTime : 0, duration: (audio && Number.isFinite(audio.duration)) ? audio.duration : (t.d || 0), local: !!t.local } : null;
  },
  seekTo: (sec, expectedId) => { try { if (M.bili) return false; const t = cur(); if (expectedId && (!t || t.id !== expectedId)) return false; const s = Math.max(0, Number(sec) || 0); if (audio && audio.readyState >= 1 && Number.isFinite(audio.duration) && s < audio.duration) { M.resumeAt = 0; audio.currentTime = s; return true; } M.resumeAt = s; return true; } catch (e) {} return false; },
  _m: M, _toTrack: toTrack, _au: AU, _play: (list, i) => playAt(list, i), _next: t => playNext(t), _bili: (list, i) => playBili(list, i)
};
})();
