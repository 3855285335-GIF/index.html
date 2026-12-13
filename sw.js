/* Chatter 的后台小助手（service worker）：
   1) 收到推送时弹通知、点通知打开对应的聊天；
   2) 加速打开：带版本号的程序文件（app.js?v=…）和依赖库存在手机里，第二次打开不用再下载；
      页面本身先联网取，2.5 秒取不到才用手机里存的（所以新版本照样第一次打开就生效，网不好时也能秒开）；
   3) 聊天和朋友圈的图片存在手机里（最多 300 张），看过的图再打开不用重新下载。 */
const SW_BUILD = '8.6.24';
const SHELL = 'chatter-shell-v1', IMG_MAX = 300;
const IMG_PREFIX = 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/';

self.addEventListener('install', e => e.waitUntil((async () => {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 4000);
  try {
    const vendor = new URL('vendor/supabase-2.45.4.js', self.registration.scope);
    const request = new Request(vendor.href, { signal: controller.signal });
    const res = await fetch(request);
    const ct = (res && res.headers && res.headers.get('content-type')) || '';
    if (res && res.ok && /javascript|ecmascript/i.test(ct)) {
      await (await caches.open(SHELL)).put(request, res.clone());
    }
  } catch (x) { /* The shell can still load and cache the dependency on demand. */ }
  finally { clearTimeout(timer); }
  await self.skipWaiting();
})()));
const manifestCache = new Map();
self.addEventListener('activate', e => e.waitUntil((async () => {
  manifestCache.clear();
  try { const ks = await caches.keys(); await Promise.all(ks.filter(k => (/^chatter-shell-/.test(k) && k !== SHELL) || /^chatter-img-v\d+$/.test(k)).map(k => caches.delete(k))); } catch (x) {}   // 只清旧版本留下的缓存
  await self.clients.claim();
})()));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = req.url;
  if (url === new URL('manifest.webmanifest', self.registration.scope).href) {
    e.respondWith(launchManifest(req));
    return;
  }
  // 私有媒体签名链接严禁写入任何公共 Service Worker 缓存
  if (url.indexOf('/storage/v1/object/sign/') >= 0 || url.indexOf('/chat-media-private/') >= 0 || (url.indexOf('/storage/v1/') >= 0 && url.indexOf('token=') >= 0)) return;
  if (url.indexOf(IMG_PREFIX) === 0) {   // 图片（不碰视频/语音：它们要分段加载）
    if (req.destination === 'image' && !req.headers.get('range')) e.respondWith(imgFirst(req, e.clientId, e.clientId ? performance.timeOrigin + e.timeStamp : 0, e));
    return;
  }
  let u; try { u = new URL(url); } catch (x) { return; }
  if (u.origin !== self.location.origin) return;
  const scope = new URL(self.registration.scope);
  if (u.pathname.indexOf(scope.pathname) !== 0 || u.pathname.indexOf('/review/') >= 0) return;
  if (req.mode === 'navigate' && (u.pathname === scope.pathname || u.pathname === scope.pathname + 'index.html' || u.pathname === scope.pathname + 'navigation.html')) {
    const c = caches.open(SHELL);
    const isNavPage = u.pathname === scope.pathname + 'navigation.html';
    const reqV = isNavPage ? (u.searchParams.get('v') || '') : '';
    const exactNavKey = isNavPage && reqV ? (u.origin + u.pathname + '?v=' + encodeURIComponent(reqV)) : '';
    const key = isNavPage ? (exactNavKey || (u.origin + u.pathname)) : scope.href;
    if (isNavPage && reqV) {
      // 导航 iframe 明确带 ?v= 版本号请求时，必须验证命中缓存的 HTML 实际版本一致，绝不返回错配版本，并在缺失时给出可恢复引导页
      e.respondWith((async () => {
        let exactHit = null;
        try {
          const cache = await c;
          const cand = await cache.match(exactNavKey);
          if (cand) {
            const candV = versionOfHtml(await cand.clone().text());
            if (candV === reqV) {
              exactHit = cand;
              if (await isReleaseReady(cache, exactHit, u.href)) return exactHit;
            } else {
              try { await cache.delete(exactNavKey); } catch (dErr) {}
            }
          }
        } catch (x) {}
        const rawNet = fetch(req);
        const readyNet = rawNet.then(async r => {
          if (!r || !r.ok || !(r.headers.get('content-type') || '').includes('text/html')) return null;
          const html = await r.clone().text();
          const gotV = versionOfHtml(html);
          if (gotV !== reqV) return null;
          const ok = await cacheHtmlAtomically(c, exactNavKey, r.clone(), u.href);
          return ok ? r : null;
        }, () => null);
        e.waitUntil(readyNet.catch(() => {}));
        const res = await readyNet;
        if (res) return res;
        if (exactHit) return exactHit;
        return rawNet.then(async r => {
          if (r && r.ok && (r.headers.get('content-type') || '').includes('text/html')) {
            const gotV = versionOfHtml(await r.clone().text());
            if (gotV !== reqV) return navMismatchResponse(reqV, gotV);
          }
          return r;
        }, () => navMismatchResponse(reqV, ''));
      })());
      return;
    }
    const rawNet = fetch(req);
    const readyNet = rawNet.then(async r => {
      if (!r || !r.ok || !(r.headers.get('content-type') || '').includes('text/html')) return null;
      const ok = await cacheHtmlAtomically(c, key, r.clone(), u.href);
      return ok ? r : null;
    }, () => null);
    e.waitUntil(readyNet.catch(() => {}));
    e.respondWith(pageFirst(readyNet, rawNet, c, key, u));
    return;
  }
  const isRetry = u.searchParams.has('retry');
  if (u.searchParams.has('v') && e.clientId) {
    try { const cv = u.searchParams.get('v'); if (cv) clientVersions.set(e.clientId, cv); } catch (x) {}
  }
  // 不允许 ?retry 参数绕过完整性校验：强制走 fresh 联网拉取并执行同样的清单 SHA-256 与防投毒校验
  if (u.searchParams.has('v') || u.pathname.indexOf('/vendor/') >= 0) e.respondWith(keepFirst(req, e, isRetry));
});

// 安装标识、作用域和图标仍来自同一份 manifest，只按本机主题调整系统启动底色。
async function launchManifest(req) {
  let response, cache;
  try { cache = await caches.open(SHELL); } catch (e) {}
  try {
    response = await fetch(req);
    if (cache && response.ok) await cache.put(req, response.clone()).catch(() => {});
  } catch (err) {
    response = cache && await cache.match(req);
    if (!response) throw err;
  }
  if (!response.ok || !cache) return response;
  try {
    const pref = await cache.match(new URL('.chatter-launch-theme', self.registration.scope).href);
    if (!pref) return response;
    const theme = await pref.text();
    if (theme !== 'light' && theme !== 'dark') return response;
    const manifest = await response.clone().json();
    manifest.background_color = theme === 'dark' ? '#13121a' : '#f7f4ef';
    manifest.theme_color = manifest.background_color;
    return new Response(JSON.stringify(manifest), {
      headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' }
    });
  } catch (e) { return response; }
}

const clientVersions = new Map();
let commitQueue = Promise.resolve();
function verCmp(a, b) {
  if (!a || !b) return 0;
  return String(a).localeCompare(String(b), 'en', { numeric: true });
}
function versionOfHtml(html) {
  const s = String(html || '');
  const m = /(?:app|navigation)\.js\?v=([\w.-]+)/i.exec(s);
  return m ? m[1] : '';
}
function prevStableKeyOf(key) {
  try {
    const sc = (self.registration && self.registration.scope) || key;
    const u = new URL(key, sc);
    return new URL('.chatter-prev/' + encodeURIComponent(u.pathname) + '.html', sc).href;
  } catch (e) { return ''; }
}
function parseReleaseManifest(html) {
  try {
    const m = /<script\b[^>]*id=["']ch-manifest["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
    if (!m) return null;
    const j = JSON.parse(m[1]);
    if (!j || typeof j !== 'object' || typeof j.v !== 'string' || !j.files || typeof j.files !== 'object') return null;
    return j;
  } catch (e) { return null; }
}
async function sha256Hex(res) {
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.subtle.digest) return '';
    const buf = typeof res.arrayBuffer === 'function' ? await res.clone().arrayBuffer() : new TextEncoder().encode(await res.clone().text()).buffer;
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return ''; }
}
async function isValidAssetResponse(href, res, expectedHash) {
  try {
    if (!res || !res.ok) return false;
    const ct = (res.headers && res.headers.get('content-type')) || '';
    const ap = new URL(href).pathname;
    if (ap.endsWith('.js')) {
      if (!/javascript|ecmascript/i.test(ct)) return false;
      const body = await res.clone().text();
      if (!body || !body.trim() || /^\s*</.test(body)) return false;
      // 当清单提供了内容哈希时，强制按 SHA-256 校验字节完整性（同时拦截截断、语法破坏和静态服务器返回旧版内容）
      if (expectedHash) {
        const actual = await sha256Hex(res);
        if (!actual || actual !== expectedHash) return false;
      }
      return true;
    }
    if (ap.endsWith('.css')) {
      if (!/text\/css/i.test(ct)) return false;
      const body = await res.clone().text();
      if (!body || !body.trim() || /^\s*<(?:!doctype|html|head|body)/i.test(body)) return false;
      if (expectedHash) {
        const actual = await sha256Hex(res);
        if (!actual || actual !== expectedHash) return false;
      }
      return true;
    }
    if (ap.endsWith('.html')) {
      if (!/text\/html/i.test(ct)) return false;
      const body = await res.clone().text();
      if (!body || !/<\/html>\s*$/i.test(body)) return false;
      if (expectedHash) {
        const actual = await sha256Hex(res);
        if (!actual || actual !== expectedHash) return false;
      }
      return true;
    }
    return true;
  } catch (e) { return false; }
}
function requiredAssetsForHtml(html, baseHref) {
  // 返回 Map<urlHref, expectedSha256OrEmpty>：同时涵盖 HTML 直接引用与内嵌清单全部核心模块（含延迟加载模块）
  const out = new Map();
  extractVersionedRefs(html, baseHref).forEach(u => out.set(u, ''));
  const mf = parseReleaseManifest(html);
  const scopeBase = (self.registration && self.registration.scope) || baseHref;
  if (mf && mf.v && mf.files) {
    for (const [rel, hash] of Object.entries(mf.files)) {
      if (typeof rel !== 'string' || typeof hash !== 'string') continue;
      try {
        const suffix = rel === 'vendor/supabase-2.45.4.js' ? '' : ('?v=' + encodeURIComponent(mf.v));
        const u = new URL(rel + suffix, scopeBase);
        if (u.origin === self.location.origin) out.set(u.href, hash);
      } catch (e) {}
    }
  }
  return out;
}
function navMismatchResponse(reqV, gotV) {
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><title>导航版本已更新</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#13121a;color:#f2effa;font:15px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;padding:24px;box-sizing:border-box;text-align:center}.box{max-width:320px}.btn{margin-top:16px;padding:10px 20px;border:0;border-radius:12px;background:#5c53cc;color:#fff;font-size:15px;font-weight:600;cursor:pointer}</style></head>' +
    '<body><div class="box"><p>检测到应用已发布新版本，当前旧版导航资源已更新。</p><button class="btn" type="button" onclick="try{window.top.location.reload()}catch(e){location.reload()}">刷新更新到最新版本</button></div></body></html>';
  return new Response(html, { status: 409, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
function withSharedLock(fn) {
  const exec = () => (self.navigator && self.navigator.locks && typeof self.navigator.locks.request === 'function')
    ? self.navigator.locks.request('chatter-shell-commit', fn)
    : fn();
  const next = commitQueue.then(exec, exec);
  commitQueue = next.then(() => {}, () => {});
  return next;
}
async function lookupManifestEntry(c, href) {
  // 从当前稳定 HTML 与 .chatter-prev/ 回退快照的清单中查找该 URL 的预期哈希，同时返回当前活跃清单以便拦截旧 URL 版本投毒
  const out = { expectedHash: '', activeVer: '', activeSameRelHash: '' };
  try {
    const u = new URL(href);
    const reqV = u.searchParams.get('v') || '';
    const scopeUrl = (self.registration && self.registration.scope) || (u.origin + '/');
    const scopePath = new URL(scopeUrl).pathname;
    if (!u.pathname.startsWith(scopePath)) return out;
    const rel = u.pathname.slice(scopePath.length);
    const rootKeys = [scopeUrl, prevStableKeyOf(scopeUrl)];
    for (let idx = 0; idx < rootKeys.length; idx++) {
      const rk = rootKeys[idx];
      if (!rk) continue;
      const res = await c.match(rk);
      if (!res) { manifestCache.delete(rk); continue; }
      let mf = manifestCache.get(rk);
      if (!mf) {
        mf = parseReleaseManifest(await res.clone().text());
        if (mf && mf.v && mf.files) manifestCache.set(rk, mf);
      }
      if (!mf || !mf.v || !mf.files) continue;
      if (idx === 0) {
        out.activeVer = mf.v;
        if (typeof mf.files[rel] === 'string') out.activeSameRelHash = mf.files[rel];
      }
      if (typeof mf.files[rel] === 'string' && ((reqV && mf.v === reqV) || (!reqV && rel === 'vendor/supabase-2.45.4.js'))) {
        out.expectedHash = mf.files[rel];
        break;
      }
    }
  } catch (e) {}
  return out;
}
async function isReleaseReady(c, htmlRes, baseHref) {
  // 递归验证完整发布依赖图（含子页面 navigation.html -> vendor/leaflet/*），缺一不可
  try {
    if (!htmlRes || !htmlRes.ok) return false;
    const html = await htmlRes.clone().text();
    if (!html || !/<\/html>\s*$/i.test(html)) return false;
    const initial = requiredAssetsForHtml(html, baseHref);
    const queue = Array.from(initial.entries());
    const visited = new Set(initial.keys());
    while (queue.length) {
      const [href, hash] = queue.shift();
      const hit = await c.match(href);
      if (!hit || !await isValidAssetResponse(href, hit, hash)) return false;
      try {
        if (new URL(href).pathname.endsWith('.html')) {
          const subHtml = await hit.clone().text();
          for (const subHref of extractVersionedRefs(subHtml, href)) {
            if (!visited.has(subHref)) { visited.add(subHref); queue.push([subHref, '']); }
          }
        }
      } catch (e) {}
    }
    return true;
  } catch (e) { return false; }
}
async function pageFirst(readyNet, rawNet, cache, key, u) {
  let saved = null;
  try {
    const c = await cache;
    const scopeBase = (self.registration && self.registration.scope) || u.href;
    const candidates = [
      [key, u.href],
      [u.origin + u.pathname, u.href],
      [prevStableKeyOf(key), scopeBase]
    ];
    const seen = new Set();
    for (const [ck, cbase] of candidates) {
      if (!ck || seen.has(ck)) continue;
      seen.add(ck);
      const hit = await c.match(ck);
      if (hit && await isReleaseReady(c, hit, cbase)) { saved = hit; break; }
    }
  } catch (x) {}
  // 无任何依赖完整的本地缓存时，优先等就绪结果，失败再退回原始网络响应
  if (!saved) return readyNet.then(r => r || rawNet, () => rawNet);
  // 已有经依赖完整性验证的稳定缓存时，仅当新版全部资源校验落盘后才返回新版，否则稳妥回退稳定版本
  let timer;
  try {
    return await Promise.race([
      readyNet.then(r => (r && r.ok) ? r : saved, () => saved),
      new Promise(res => { timer = setTimeout(() => res(saved), 2500); })
    ]);
  } finally { clearTimeout(timer); }
}
function extractVersionedRefs(html, baseHref) {
  const refs = new Set();
  const re = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"']+[?&]v=[^"']+)["']/ig;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    try {
      const au = new URL(m[1], baseHref);
      if (au.origin === self.location.origin && !au.searchParams.has('retry')) refs.add(au.href);
    } catch (e) {}
  }
  return refs;
}
function versionBundleUrls(v, baseHref) {
  const out = new Set();
  if (!v) return out;
  const scopeBase = (self.registration && self.registration.scope) || baseHref;
  const names = ['app.js', 'music.js', 'search.js', 'navigation.html', 'navigation.js', 'navigation.css', 'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'chatter-native-bridge.js'];
  for (const name of names) {
    try {
      const u = new URL(name + '?v=' + encodeURIComponent(v), scopeBase);
      if (u.origin === self.location.origin) out.add(u.href);
    } catch (e) {}
  }
  return out;
}
function companionVersionedUrls(html, baseHref) {
  const v = versionOfHtml(html);
  return versionBundleUrls(v, baseHref);
}
function cacheHtmlAtomically(cacheP, key, htmlRes, baseHref, extraKeys) {
  // 串行化全部缓存提交与回收，杜绝并发竞态与旧版本覆盖新版本的版本倒退
  const run = async () => {
    try {
      const c = await cacheP;
      const html = await htmlRes.clone().text();
      if (!html || !/<\/html>\s*$/i.test(html)) return false;
      const nextVer = versionOfHtml(html);
      let prevRes = null, curVer = '';
      try {
        prevRes = await c.match(key);
        if (prevRes) curVer = versionOfHtml(await prevRes.clone().text());
      } catch (e) {}
      // 防版本倒退：已有更新的稳定版本在缓存中时，拒绝被较旧版本覆盖
      if (curVer && nextVer && verCmp(nextVer, curVer) < 0) return false;
      const reqs = requiredAssetsForHtml(html, baseHref);
      // 必须先确保新 HTML 引用的全部带版本号核心模块（含延迟加载模块）均通过哈希/内容验真并落盘
      // 队列化展开：若清单中包含子页面 HTML（如 navigation.html?v=...），同步传递校验并缓存其引用的带版本号静态资源（如 vendor/leaflet/*）
      const queue = Array.from(reqs.entries());
      const visited = new Set(reqs.keys());
      const fetched = [];
      let failed = false;
      const fetchAssetOnce = async (href, expectedHash) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          let tm = 0;
          try {
            if (ctl) tm = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, 15000);
            const ar = await fetch(href, ctl ? { cache: 'no-cache', signal: ctl.signal } : { cache: 'no-cache' });
            if (await isValidAssetResponse(href, ar, expectedHash)) return ar;
          } catch (e) {}
          finally { if (tm) clearTimeout(tm); }
        }
        return null;
      };
      const worker = async () => {
        while (!failed && queue.length) {
          const item = queue.shift();
          if (!item) break;
          const [href, expectedHash] = item;
          let assetRes = await c.match(href);
          if (assetRes && await isValidAssetResponse(href, assetRes, expectedHash)) {
            fetched.push(href);
          } else {
            if (assetRes) { try { await c.delete(href); } catch (e) {} }
            const ar = await fetchAssetOnce(href, expectedHash);
            if (!ar) { failed = true; return; }
            await c.put(href, ar.clone());
            assetRes = ar;
            fetched.push(href);
          }
          try {
            if (new URL(href).pathname.endsWith('.html')) {
              const subHtml = await assetRes.clone().text();
              for (const subHref of extractVersionedRefs(subHtml, href)) {
                if (!visited.has(subHref)) { visited.add(subHref); queue.push([subHref, '']); }
              }
            }
          } catch (e) {}
        }
      };
      const workers = [];
      const concurrency = Math.min(4, Math.max(1, queue.length));
      for (let wi = 0; wi < concurrency; wi++) workers.push(worker());
      await Promise.all(workers);
      if (failed) return false;
      // 升级到新版本前，把上一份完整稳定 HTML 存为回退快照，确保始终保留 1 份完整稳定回退版本
      if (prevRes && curVer && nextVer && verCmp(nextVer, curVer) > 0 && await isReleaseReady(c, prevRes, baseHref)) {
        const pk = prevStableKeyOf(key);
        if (pk) { try { await c.put(pk, prevRes.clone()); } catch (e) {} }
      }
      const allKeys = [key].concat(Array.isArray(extraKeys) ? extraKeys : []).filter(Boolean);
      const seenKeys = new Set();
      for (const k of allKeys) {
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        await c.put(k, htmlRes.clone());
      }
      // 统一以 scope.href 作为首页规范缓存键，顺手清掉旧版本可能遗留的 scope/index.html 重复副本
      try {
        const sc = self.registration && self.registration.scope;
        if (sc && seenKeys.has(sc) && !seenKeys.has(sc + 'index.html')) await c.delete(sc + 'index.html');
      } catch (e) {}
      manifestCache.clear();
      await pruneUnreferencedVersioned(c, fetched);
      if (nextVer && (!curVer || verCmp(nextVer, curVer) > 0)) {
        try {
          if (self.clients && self.clients.matchAll) {
            const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
            wins.forEach(w => { try { w.postMessage({ t: 'update-ready', v: nextVer }); } catch (e) {} });
          }
        } catch (e) {}
      }
      return true;
    } catch (x) { return false; }
  };
  return withSharedLock(run);
}
function askClientVersion(win) {
  return new Promise(resolve => {
    if (!win || typeof win.postMessage !== 'function' || typeof MessageChannel === 'undefined') { resolve(''); return; }
    const ch = new MessageChannel();
    let settled = false;
    const done = v => { if (settled) return; settled = true; clearTimeout(tm); try { ch.port1.close(); } catch (e) {} resolve(String(v || '')); };
    const tm = setTimeout(() => done(''), 600);
    ch.port1.onmessage = e => done(e && e.data && e.data.v);
    try { win.postMessage({ t: 'who-version' }, [ch.port2]); } catch (e) { done(''); }
  });
}
async function pruneUnreferencedVersioned(c, pinnedUrls) {
  try {
    const ks = await c.keys();
    const protectedUrls = new Set();
    if (Array.isArray(pinnedUrls)) pinnedUrls.forEach(u => { if (u) protectedUrls.add(u); });
    // 1) 保护所有仍在运行的活跃客户端窗口（SW 重启后主动向未知版本窗口询问；仍有未知版本窗口时安全中止清理）
    try {
      if (self.clients && self.clients.matchAll) {
        const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const aliveIds = new Set();
        let hasUnknownClient = false;
        for (const w of wins) {
          if (w && w.id) aliveIds.add(w.id);
          let wv = w && w.id ? clientVersions.get(w.id) : '';
          if (!wv && w) {
            wv = await askClientVersion(w);
            if (wv && w.id) clientVersions.set(w.id, wv);
          }
          if (wv) versionBundleUrls(wv, self.registration && self.registration.scope).forEach(u => protectedUrls.add(u));
          else hasUnknownClient = true;
        }
        for (const cid of Array.from(clientVersions.keys())) {
          if (!aliveIds.has(cid)) clientVersions.delete(cid);
        }
        if (hasUnknownClient) return;   // 存在版本未知的运行中窗口：宁可暂缓清理，绝不误删旧客户端所需资源
      }
    } catch (e) { return; }
    // 2) 仅从根入口 HTML（无 ?v= 的主页面/规范导航页及 .chatter-prev/ 回退快照）出发做可达性标记，
    //    绝不把带 ?v= 的旧版 navigation.html?v=old 当作根入口，防止废弃导航版本自我保护导致永不回收
    const markHtmlGraph = async (htmlText, refBase) => {
      const reqs = requiredAssetsForHtml(htmlText, refBase);
      const q = Array.from(reqs.keys());
      companionVersionedUrls(htmlText, refBase).forEach(u => { if (!reqs.has(u)) q.push(u); });
      const seen = new Set();
      while (q.length) {
        const href = q.shift();
        if (!href || seen.has(href)) continue;
        seen.add(href);
        protectedUrls.add(href);
        try {
          if (new URL(href).pathname.endsWith('.html')) {
            const sub = await c.match(href);
            if (sub) {
              const subTxt = await sub.clone().text();
              extractVersionedRefs(subTxt, href).forEach(sh => { if (!seen.has(sh)) q.push(sh); });
            }
          }
        } catch (e) {}
      }
    };
    for (const k of ks) {
      let ku; try { ku = new URL(k.url); } catch (e) { continue; }
      if (ku.origin !== self.location.origin) continue;
      if (ku.searchParams.has('v')) continue;   // 关键：带 ?v= 的子页面（如旧版 navigation.html?v=old）不是 GC 根！
      if (!ku.pathname.endsWith('/') && !ku.pathname.endsWith('.html')) continue;
      try {
        const res = await c.match(k);
        const ct = (res && res.headers && res.headers.get('content-type')) || '';
        if (!res || !/text\/html/i.test(ct)) continue;
        const text = await res.clone().text();
        const refBase = ku.pathname.indexOf('/.chatter-prev/') >= 0 ? ((self.registration && self.registration.scope) || k.url) : k.url;
        await markHtmlGraph(text, refBase);
      } catch (e) {}
    }
    for (const k of ks) {
      let ku; try { ku = new URL(k.url); } catch (e) { continue; }
      if (ku.origin !== self.location.origin || !ku.searchParams.has('v')) continue;
      if (!protectedUrls.has(ku.href)) await c.delete(k);
    }
  } catch (x) {}
}
async function keepFirst(req, evt, forceFresh) {   // 带版本号或 vendor 文件：按清单哈希验真，拒绝损坏脚本并防止新版内容投毒写入旧版本 URL
  let c, hit;
  try { c = await caches.open(SHELL); if (!forceFresh) hit = await c.match(req); } catch { return fetch(req); }
  const mfInfo = await lookupManifestEntry(c, req.url);
  if (!forceFresh && hit && await isValidAssetResponse(req.url, hit, mfInfo.expectedHash)) return hit;
  if (hit) { try { await c.delete(req); } catch (e) {} }
  const r = await fetch(req, { cache: 'no-cache' });
  const valid = await isValidAssetResponse(req.url, r, mfInfo.expectedHash);
  if (!valid) {
    return new Response('/* asset integrity check failed */', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  // 防版本投毒：若请求的是不在当前清单内的旧版本 ?v= URL，且静态服务器返回的字节恰好等于当前新版本的哈希，绝不写入旧 URL 缓存
  let poisoned = false;
  try {
    const reqV = new URL(req.url).searchParams.get('v') || '';
    if (reqV && !mfInfo.expectedHash && mfInfo.activeVer && reqV !== mfInfo.activeVer && mfInfo.activeSameRelHash) {
      const actualHash = await sha256Hex(r);
      if (actualHash && actualHash === mfInfo.activeSameRelHash) poisoned = true;
    }
  } catch (e) {}
  if (poisoned) {
    return new Response('/* version mismatch */', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  }
  try {
    await c.put(req, r.clone());
    const pruneJob = withSharedLock(() => pruneUnreferencedVersioned(c, [req.url]));
    if (evt && evt.waitUntil) evt.waitUntil(pruneJob);
    else await pruneJob;
  } catch (x) {}
  return r;
}
// 每次由发起请求的页面确认本次登录。后台进程休眠、重启后也无需沿用上次的账号。
async function clientImageCache(clientId, at) {
  if (!clientId) return null;
  const client = await self.clients.get(clientId);
  if (!client) return null;
  const name = await new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = value => { clearTimeout(timer); channel.port1.close(); resolve(value); };
    const timer = setTimeout(() => finish(''), 1500);
    channel.port1.onmessage = e => finish(e.data);
    try { client.postMessage({ t: 'image-cache', at }, [channel.port2]); } catch (e) { finish(''); }
  });
  if (typeof name !== 'string' || !/^chatter-img-v2-[0-9a-f-]{36}$/.test(name) || !await caches.has(name)) return null;
  const cache = await caches.open(name);
  if (await cache.match(new URL('.chatter-media-ready', self.registration.scope))) return cache;
  // has 与 open 之间正好退出：此名称已经作废，收走可能重新打开的空库。
  await caches.delete(name);
  return null;
}
let trimmingImgs = false;
async function imgFirst(req, clientId, at, evt) {
  let c, hit;
  const key = req.url.replace(/[?&]r=\d+$/, '');
  try { c = await clientImageCache(clientId, at); if (c) hit = await c.match(key); } catch {}
  if (!c) return fetch(req, { cache: 'no-store' });
  if (hit) return hit;
  let r;
  try { r = await fetch(req.url, { mode: 'cors', credentials: 'omit', cache: 'no-store' }); }
  catch (x) { return fetch(req, { cache: 'no-store' }); }   // 跨域取不了就按原样取（不存）
  if (r && r.ok) {
    try { await c.put(key, r.clone()); } catch (x) {}
    const task = trimImgs(c);
    if (evt && evt.waitUntil) evt.waitUntil(task); else await task;
  }
  return r;
}
async function trimImgs(c) {   // 超过 300 张就删最早存的（不依赖内存计数，防 SW 重启失效）
  if (trimmingImgs) return;
  trimmingImgs = true;
  try {
    const ks = (await c.keys()).filter(k => k.url.startsWith(IMG_PREFIX));
    for (let i = 0; i < ks.length - IMG_MAX; i++) await c.delete(ks[i]);
  } catch (x) {} finally { trimmingImgs = false; }
}

function readPush(e) {
  if (!e.data) return {};
  try { return e.data.json() || {}; } catch (x) { try { return { body: e.data.text() }; } catch (y) { return {}; } }
}

async function show(d) {
  d = d || {};
  const kind = d.kind || 'msg';
  const title = String(d.title || 'Chatter').slice(0, 80);
  const opt = {
    body: String(d.body || '你有一条新消息').slice(0, 240),
    tag: String(d.tag || 'chatter'), renotify: true,
    icon: 'icon-192.png', badge: 'badge-96.png',
    timestamp: d.ts || Date.now(),
    data: { url: d.url || './', kind, from: d.from || '' }
  };
  if (kind === 'call') { opt.requireInteraction = true; opt.vibrate = [600, 300, 600, 300, 600, 300, 600]; }   // 来电：一直留着、震久一点
  else opt.vibrate = [180];
  // 每次推送都一定要弹通知（苹果的规定：收到推送却不弹，会被系统收回推送权限）
  await self.registration.showNotification(title, opt);
  try {   // 告诉开着的页面：正看着这个聊天的话，页面会把通知收起来
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    list.forEach(c => { try { c.postMessage({ t: 'pushed', tag: opt.tag, kind, from: opt.data.from }); } catch (x) {} });
  } catch (x) {}
  if (self.navigator && self.navigator.setAppBadge) {   // 主屏幕图标上的未读数（iPhone 16.4+ / 部分安卓）；未传数字时显示红点
    try {
      if (d.badge != null) {
        if (+d.badge > 0) await self.navigator.setAppBadge(+d.badge);
        else if (self.navigator.clearAppBadge) await self.navigator.clearAppBadge();
      } else if (kind !== 'miss') {
        await self.navigator.setAppBadge();
      }
    } catch (x) {}
  }
}

async function openUrl(u) {
  const scope = new URL(self.registration.scope);
  let url = scope.href;
  try {
    const dest = new URL(u || './', scope);
    if (dest.origin === scope.origin && (dest.pathname === scope.pathname || dest.pathname === scope.pathname + 'index.html')) { const safeHash = /^#(c=|call=|req$|inv$|g=)/.test(dest.hash) ? dest.hash : ''; url = dest.origin + dest.pathname + safeHash; }
  } catch (x) {}
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of list) {
    try {
      const page = new URL(client.url);
      if (page.origin !== scope.origin || (page.pathname !== scope.pathname && page.pathname !== scope.pathname + 'index.html')) continue;
      await client.focus();
      client.postMessage({ t: 'open', url });
      return 'focus';
    } catch (x) { /* 窗口可能刚被系统回收，继续找能接收此次点击的窗口。 */ }
  }
  if (self.clients.openWindow) { await self.clients.openWindow(url); return 'open'; }
  return 'none';
}

self.addEventListener('push', e => { e.waitUntil(show(readPush(e))); });
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(openUrl((e.notification.data || {}).url));
});
// 系统换了推送地址：通知开着的页面重新登记（页面每次打开也会自己检查一遍）
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => list.forEach(c => { try { c.postMessage({ t: 'resub' }); } catch (x) {} })));
});
// 统一更新入口：页面检查更新时也必须通过 SW 执行原子化缓存提交，严禁绕过直接覆写 HTML
self.addEventListener('message', e => {
  const d = e && e.data;
  if (!d) return;
  if (d.t === 'client-version' && d.v && e.source && e.source.id) {
    const cv = String(d.v);
    clientVersions.set(e.source.id, cv);
    // 旧客户端（如卡在 20261205u 的设备）上报旧版本号时，复用既有 verCmp / versionOfHtml / cacheHtmlAtomically 后台预落盘，绝不强制刷新正在操作中的页面
    if (verCmp('20261209c', cv) > 0) {
      const preJob = (async () => {
        try {
          const scopeUrl = new URL('./', self.registration.scope).href;
          const r = await fetch(scopeUrl, { cache: 'no-cache', credentials: 'same-origin' });
          if (r && r.ok) {
            const html = await r.text();
            const nv = versionOfHtml(html);
            if (nv && verCmp(nv, cv) > 0) {
              const res = new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
              const ok = await cacheHtmlAtomically(caches.open(SHELL), scopeUrl, res, scopeUrl, []);
              if (ok && e.source && typeof e.source.postMessage === 'function') {
                try { e.source.postMessage({ t: 'update-ready', v: nv }); } catch (pe) {}
              }
            }
          }
        } catch (err) {}
      })();
      if (e.waitUntil) e.waitUntil(preJob);
    }
    return;
  }
  if (d.t !== 'stage-html') return;
  const port = e.ports && e.ports[0];
  try { if (port) port.postMessage({ ack: true }); } catch (x) {}
  const job = (async () => {
    let ok = false;
    try {
      const keys = Array.isArray(d.keys) && d.keys.length ? d.keys : [new URL(self.registration.scope).href];
      const res = new Response(String(d.html || ''), { headers: { 'content-type': 'text/html; charset=utf-8' } });
      ok = await cacheHtmlAtomically(caches.open(SHELL), keys[0], res, d.baseHref || keys[0], keys.slice(1));
    } catch (x) { ok = false; }
    try { if (port) port.postMessage({ ok: !!ok }); } catch (x) {}
  })();
  if (e.waitUntil) e.waitUntil(job);
});
self.__chatter = { show, openUrl, build: SW_BUILD, pageFirst, cacheHtmlAtomically, pruneUnreferencedVersioned, extractVersionedRefs, isValidAssetResponse, isReleaseReady, parseReleaseManifest, requiredAssetsForHtml, keepFirst, clientVersions };   // 给测试用
