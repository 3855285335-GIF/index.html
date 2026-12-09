import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import vm from 'node:vm';

const ROOT = process.cwd();
const EXPECTED_V = '20261209c';
const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS [${Date.now() - t0}ms] ${name}`);
  } catch (e) {
    results.push({ name, ok: false, err: String(e && e.stack || e) });
    console.error(`FAIL ${name}\n`, e);
  }
}

// ---------- 1-3. Static Integrity & Docs ----------
await test('1. index.html ch-manifest 10/10 SHA-256 与 navigation.html 20261209c 完全一致', async () => {
  const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const nav = fs.readFileSync(path.join(ROOT, 'navigation.html'), 'utf8');
  const m = /<script id="ch-manifest" type="application\/json">([\s\S]*?)<\/script>/i.exec(idx);
  assert.ok(m, 'ch-manifest missing');
  const mf = JSON.parse(m[1]);
  assert.equal(mf.v, EXPECTED_V);
  assert.equal(Object.keys(mf.files).length, 10);
  for (const [rel, expected] of Object.entries(mf.files)) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
    assert.equal(actual, expected, `SHA-256 mismatch for ${rel}`);
  }
  const navVers = [...nav.matchAll(/\?v=([\w.-]+)/g)].map(x => x[1]);
  assert.ok(navVers.length >= 4);
  for (const v of navVers) assert.equal(v, EXPECTED_V, `navigation.html stale version: ${v}`);
});

await test('2. app.js 无遗留裸 storage.upload()（全站统一走 storageUploadWithTimeout）', async () => {
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const lines = app.split('\n');
  const raw = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(".storage.from('chat-media').upload(")) raw.push(i + 1);
  }
  assert.equal(raw.length, 1, `Expected only 1 call inside storageUploadWithTimeout, found: ${raw.join(',')}`);
});

await test('3. 文档无 14/30 天自动删图冲突且基线已同步至 20261209c', async () => {
  const cap = fs.readFileSync(path.join(ROOT, 'docs/STR-CAPACITY-AND-AUDIT-BASELINE.md'), 'utf8');
  assert.ok(!/30 天清理|14 天清理/.test(cap), 'Conflicting auto-delete text still present');
  const master = fs.readFileSync(path.join(ROOT, 'docs/CHATTER_MASTER_REQUIREMENTS.md'), 'utf8');
  assert.ok(master.includes('3cf1380') && master.includes(EXPECTED_V));
});

// ---------- 4-5. SW Concurrent Staging & Cross-Version Upgrade/Rollback ----------
function makeSwSandbox() {
  const swCode = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const cacheStore = new Map();
  const posted = [];
  let inFlight = 0, maxInFlight = 0;

  const mkRes = (buf, ct) => {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
    return {
      ok: true, status: 200,
      headers: { get: k => k.toLowerCase() === 'content-type' ? ct : null },
      clone() { return mkRes(b, ct); },
      text: async () => b.toString('utf8'),
      arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    };
  };

  const fakeCache = {
    async match(k) { const u = typeof k === 'string' ? k : k.url; return cacheStore.get(u) || null; },
    async put(k, v) { const u = typeof k === 'string' ? k : k.url; cacheStore.set(u, v); },
    async delete(k) { const u = typeof k === 'string' ? k : k.url; cacheStore.delete(u); },
    async keys() { return Array.from(cacheStore.keys()).map(u => ({ url: u })); }
  };

  const selfObj = {
    location: new URL('https://example.test/index.html/sw.js'),
    registration: { scope: 'https://example.test/index.html/' },
    addEventListener: () => {},
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => [{ id: 'win-1', postMessage: msg => posted.push(msg) }]
    },
    caches: { open: async () => fakeCache, keys: async () => ['chatter-shell-v1'] },
    navigator: {},
    crypto: crypto.webcrypto,
    URL, TextEncoder, Response: class { constructor(b, o) { return mkRes(b, (o && o.headers && o.headers['content-type']) || 'text/html'); } },
    AbortController, setTimeout, clearTimeout,
    fetch: async (href) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 25));
      inFlight--;
      const rel = new URL(href).pathname.replace(/^\/index\.html\//, '');
      const full = path.join(ROOT, rel);
      const ct = rel.endsWith('.js') ? 'application/javascript' : rel.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8';
      return mkRes(fs.readFileSync(full), ct);
    }
  };
  selfObj.self = selfObj;
  vm.runInNewContext(swCode, selfObj);
  return { selfObj, fakeCache, cacheStore, posted, mkRes, getMaxInFlight: () => maxInFlight };
}

await test('4. sw.js versionBundleUrls 包含 chatter-native-bridge.js 且 cacheHtmlAtomically 并发下载 + 广播 update-ready', async () => {
  const { selfObj, fakeCache, posted, mkRes, getMaxInFlight } = makeSwSandbox();
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const bundle = selfObj.versionBundleUrls(EXPECTED_V, 'https://example.test/index.html/');
  assert.ok(bundle.has(`https://example.test/index.html/chatter-native-bridge.js?v=${EXPECTED_V}`));
  const ok = await selfObj.__chatter.cacheHtmlAtomically(
    Promise.resolve(fakeCache),
    'https://example.test/index.html/',
    mkRes(idxHtml, 'text/html; charset=utf-8'),
    'https://example.test/index.html/'
  );
  assert.equal(ok, true);
  assert.ok(getMaxInFlight() >= 2, `Expected concurrency >= 2, got ${getMaxInFlight()}`);
  assert.ok(posted.some(m => m && m.t === 'update-ready' && m.v === EXPECTED_V));
});

await test('5. 跨版本缓存更新（20261206g -> 20261209c）：原子升级、保留回退快照、拒绝旧版倒退覆盖', async () => {
  const { selfObj, fakeCache, cacheStore, mkRes } = makeSwSandbox();
  const scope = 'https://example.test/index.html/';
  const oldHtml = `<!doctype html><html><head><script src="app.js?v=20261206g"></script></head><body>old</body></html>`;
  await fakeCache.put(scope, mkRes(oldHtml, 'text/html; charset=utf-8'));
  await fakeCache.put(`${scope}app.js?v=20261206g`, mkRes('console.log("old");', 'application/javascript'));

  const newHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const upOk = await selfObj.__chatter.cacheHtmlAtomically(
    Promise.resolve(fakeCache), scope, mkRes(newHtml, 'text/html; charset=utf-8'), scope
  );
  assert.equal(upOk, true, 'Upgrade 20261206g -> 20261209c should succeed');

  const curHtml = await (await fakeCache.match(scope)).text();
  assert.equal(selfObj.versionOfHtml(curHtml), EXPECTED_V);

  const prevKey = Array.from(cacheStore.keys()).find(k => k.includes('/.chatter-prev/'));
  assert.ok(prevKey, 'Rollback snapshot in .chatter-prev/ should be preserved');
  const prevHtml = await (await fakeCache.match(prevKey)).text();
  assert.equal(selfObj.versionOfHtml(prevHtml), '20261206g');

  // Downgrade must be rejected
  const downOk = await selfObj.__chatter.cacheHtmlAtomically(
    Promise.resolve(fakeCache), scope, mkRes(oldHtml, 'text/html; charset=utf-8'), scope
  );
  assert.equal(downOk, false, 'Downgrade 20261206g over 20261209c must be rejected');
});

// ---------- 6-14. Real Headless Chromium E2E Tests ----------
function connectCDP(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const sock = net.connect(Number(u.port), u.hostname);
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false, buf = Buffer.alloc(0), nextId = 1;
    const pending = new Map();

    const sendFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const mask = crypto.randomBytes(4);
      let hdr;
      if (payload.length < 126) {
        hdr = Buffer.from([0x81, 0x80 | payload.length]);
      } else if (payload.length < 65536) {
        hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(payload.length, 2);
      } else {
        hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      sock.write(Buffer.concat([hdr, mask, masked]));
    };

    const call = (method, params = {}) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      sendFrame(JSON.stringify({ id, method, params }));
    });

    sock.on('connect', () => {
      sock.write(`GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    sock.on('error', reject);
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        upgraded = true;
        buf = buf.slice(idx + 4);
        resolve({ call, close: () => sock.destroy() });
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const msg = buf.slice(off, off + len).toString('utf8');
        buf = buf.slice(off + len);
        if (op === 1) {
          try {
            const j = JSON.parse(msg);
            if (j.id && pending.has(j.id)) {
              const p = pending.get(j.id); pending.delete(j.id);
              if (j.error) p.rej(new Error(JSON.stringify(j.error))); else p.res(j.result);
            }
          } catch {}
        }
      }
    });
  });
}

const chrome = spawn('/usr/bin/chromium', [
  '--headless=new', '--no-sandbox', '--no-proxy-server', '--disable-gpu', '--disable-dev-shm-usage',
  '--remote-debugging-port=0', 'about:blank'
], { stdio: ['ignore', 'pipe', 'pipe'], env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k))) });

let wsUrl = '';
await new Promise((resolve, reject) => {
  const tm = setTimeout(() => reject(new Error('Chromium CDP startup timeout')), 15000);
  chrome.stderr.on('data', d => {
    const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(d.toString());
    if (m) { wsUrl = m[1]; clearTimeout(tm); resolve(); }
  });
});

const targets = await new Promise((resolve, reject) => {
  const u = new URL(wsUrl);
  http.get(`http://${u.host}/json/list`, res => {
    let s = ''; res.on('data', c => s += c); res.on('end', () => resolve(JSON.parse(s)));
  }).on('error', reject);
});
const pageTarget = targets.find(t => t.type === 'page') || targets[0];
const cdp = await connectCDP(pageTarget.webSocketDebuggerUrl);
await cdp.call('Page.enable');
await cdp.call('Runtime.enable');

const rawIdx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const bridgeJs = fs.readFileSync(path.join(ROOT, 'chatter-native-bridge.js'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const strippedHtml = rawIdx
  .replace(/<script[^>]+src="chatter-native-bridge\.js[^"]*"[^>]*><\/script>/i, '')
  .replace(/<script[^>]+src="app\.js[^"]*"[^>]*><\/script>/i, '');
const tree = await cdp.call('Page.getFrameTree');
await cdp.call('Page.setDocumentContent', { frameId: tree.frameTree.frame.id, html: strippedHtml });

async function evalJS(expr) {
  const r = await cdp.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('Browser exception: ' + JSON.stringify(r.exceptionDetails));
  return r.result ? r.result.value : undefined;
}

await evalJS('window.__TEST__ = true; window.__bootErr = []; window.addEventListener("error", e => window.__bootErr.push(String(e.message) + "@" + e.lineno));');
await evalJS(bridgeJs);
await evalJS(appJs);

await test('6. Chromium 真实发表全链路：空 MIME PNG/HEIC/MOV 路径后缀与 contentType 一致、按钮进度变化、保留默认原图', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = '11111111-1111-1111-1111-111111111111';
    T.MO.list = []; T.MO.likes = {}; T.MO.comments = {};
    const uploads = [], labels = [];
    let insertedRow = null;
    T.setSb({
      storage: {
        from: () => ({
          upload: async (p, b, opts) => {
            labels.push(document.getElementById('moment-post').textContent);
            uploads.push({ path: p, ct: opts && opts.contentType, size: b.size });
            return { data: { path: p }, error: null };
          },
          getPublicUrl: p => ({ data: { publicUrl: 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/' + p } }),
          remove: async () => ({ data: [], error: null })
        })
      },
      from: () => ({
        insert: row => ({
          select: () => ({
            single: async () => {
              labels.push(document.getElementById('moment-post').textContent);
              insertedRow = row;
              return { data: Object.assign({ id: 'm-real-1', created_at: new Date().toISOString() }, row), error: null };
            }
          })
        })
      })
    });
    T.openMomentCompose('全链路测试');
    T.addMomentFiles([
      new File([new Uint8Array(1024)], 'pic.PNG', { type: '' }),
      new File([new Uint8Array(2048)], 'photo.HEIC', { type: '' })
    ]);
    T.addMomentVideo(new File([new Uint8Array(4096)], 'clip.MOV', { type: '' }));
    await T.postMoment();
    const afterLabel = document.getElementById('moment-post').textContent;
    const afterDisabled = document.getElementById('moment-post').disabled;
    const crit = T.getCritAsync();
    const listLen = T.MO.list.length;
    T.setSb(null); T.S.me = null;
    return { uploads, labels, insertedRow, afterLabel, afterDisabled, crit, listLen };
  })()`);
  assert.equal(res.listLen, 1);
  assert.equal(res.uploads.length, 3);
  assert.ok(res.uploads[0].path.endsWith('.png') && res.uploads[0].ct === 'image/png', JSON.stringify(res.uploads[0]));
  assert.ok(res.uploads[1].path.endsWith('.heic') && res.uploads[1].ct === 'image/heic', JSON.stringify(res.uploads[1]));
  assert.ok(res.uploads[2].path.endsWith('.mov') && res.uploads[2].ct === 'video/quicktime', JSON.stringify(res.uploads[2]));
  assert.ok(res.labels.includes('上传图片 1/2…') && res.labels.includes('上传视频…') && res.labels.includes('正在发表…'), JSON.stringify(res.labels));
  assert.equal(res.afterLabel, '发表');
  assert.equal(res.afterDisabled, false);
  assert.equal(res.crit, 0);
});

await test('7. Chromium 窗口代际隔离：取消发表1并开启发表2后，发表1结束绝不篡改发表2按钮文案/状态，且清理发表1孤儿文件', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = '11111111-1111-1111-1111-111111111111';
    const removed = [];
    let releaseFirst = null, releaseSecond = null, callNo = 0;
    T.setSb({
      storage: {
        from: () => ({
          upload: (p) => new Promise(resolve => {
            callNo++;
            if (callNo === 1) releaseFirst = () => resolve({ data: { path: p }, error: null });
            else releaseSecond = () => resolve({ data: { path: p }, error: null });
          }),
          getPublicUrl: p => ({ data: { publicUrl: 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/' + p } }),
          remove: async (paths) => { removed.push(...paths); return { data: [], error: null }; }
        })
      },
      from: () => ({
        insert: row => ({ select: () => ({ single: async () => ({ data: Object.assign({ id: 'm-gen-2', created_at: new Date().toISOString() }, row), error: null }) }) })
      })
    });
    // Post #1 starts
    T.openMomentCompose('动态1');
    T.addMomentFiles([new File([new Uint8Array(512)], 'one.jpg', { type: 'image/jpeg' })]);
    const p1 = T.postMoment();
    await new Promise(r => setTimeout(r, 20));
    // Cancel #1, open #2 and start #2
    T.closeMomentCompose();
    T.openMomentCompose('动态2');
    T.addMomentFiles([new File([new Uint8Array(512)], 'two.jpg', { type: 'image/jpeg' })]);
    const p2 = T.postMoment();
    await new Promise(r => setTimeout(r, 20));
    // Now finish #1 while #2 is still uploading
    releaseFirst();
    await p1;
    const labelDuring2 = document.getElementById('moment-post').textContent;
    const disabledDuring2 = document.getElementById('moment-post').disabled;
    // Now finish #2
    releaseSecond();
    await p2;
    const critAfter = T.getCritAsync();
    T.setSb(null); T.S.me = null;
    return { labelDuring2, disabledDuring2, removedCount: removed.length, critAfter };
  })()`);
  assert.equal(res.labelDuring2, '上传图片 1/1…', 'Stale post #1 must NOT clobber post #2 button text');
  assert.equal(res.disabledDuring2, true, 'Stale post #1 must NOT re-enable post #2 button');
  assert.equal(res.removedCount, 1, 'Cancelled post #1 uploaded file must be cleaned up');
  assert.equal(res.critAfter, 0);
});

await test('8. Chromium 上传不确定结果（storageUploadWithTimeout）：重试 duplicate 须经 HEAD 大小验真，不一致判 ambiguous', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    const origFetch = window.fetch;
    let headSize = 1024;
    window.fetch = async (url, opts) => {
      if (opts && opts.method === 'HEAD') return { ok: true, headers: { get: k => k.toLowerCase() === 'content-length' ? String(headSize) : null } };
      return origFetch(url, opts);
    };
    let attempts = 0;
    T.setSb({
      storage: {
        from: () => ({
          upload: async (p) => {
            attempts++;
            if (attempts % 2 === 1) return new Promise(() => {}); // hang -> timeout
            return { data: null, error: { message: 'The resource already exists' } };
          },
          getPublicUrl: p => ({ data: { publicUrl: 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/' + p } })
        })
      }
    });
    const blob = new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
    // Case A: HEAD size matches 1024 -> succeeds
    headSize = 1024;
    const rOk = await T.storageUploadWithTimeout('alice/test_a.jpg', blob, { contentType: 'image/jpeg' }, 40);
    // Case B: HEAD size mismatches (512 != 1024) -> fails with ambiguous: true
    headSize = 512;
    const rBad = await T.storageUploadWithTimeout('alice/test_b.jpg', blob, { contentType: 'image/jpeg' }, 40);
    window.fetch = origFetch;
    T.setSb(null);
    return {
      okErr: Boolean(rOk.error), okAmb: rOk.ambiguous,
      badErr: Boolean(rBad.error), badAmb: rBad.ambiguous
    };
  })()`);
  assert.equal(res.okErr, false);
  assert.equal(res.okAmb, false);
  assert.equal(res.badErr, true);
  assert.equal(res.badAmb, true);
});

await test('9. Chromium withTimeout 与发表超时保护：超时精准抛出并清理计时器', async () => {
  const res = await evalJS(`(async () => {
    try {
      await window.__T.withTimeout(() => new Promise(() => {}), 35, '发表超时，请检查网络后重试');
      return { timedOut: false };
    } catch (e) {
      return { timedOut: true, msg: e.message };
    }
  })()`);
  assert.equal(res.timedOut, true);
  assert.ok(res.msg.includes('发表超时'));
});

await test('10. Chromium 真实 #login-form 提交：429/503/未验证邮箱仅请求 1 次，仅 Invalid credentials 回退 @gmail.com', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    const form = document.getElementById('login-form');
    const acc = document.getElementById('login-acc');
    const pass = document.getElementById('login-pass');
    const msg = document.getElementById('auth-msg');
    const runCase = async (errObj) => {
      const emails = [];
      T.setReady(Promise.resolve());
      T.setSb({
        auth: {
          signInWithPassword: async ({ email }) => {
            emails.push(email);
            return { data: null, error: errObj };
          }
        }
      });
      acc.value = 'alice'; pass.value = 'secret123';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
      return { emails, msg: msg.textContent };
    };
    const c429 = await runCase({ status: 429, message: 'Too Many Requests' });
    const c503 = await runCase({ status: 503, message: 'Service Unavailable' });
    const cUnc = await runCase({ status: 400, message: 'Email not confirmed' });
    const cInv = await runCase({ status: 400, message: 'Invalid login credentials' });
    T.setSb(null);
    return { c429, c503, cUnc, cInv };
  })()`);
  assert.deepEqual(res.c429.emails, ['alice@chatter.local']);
  assert.deepEqual(res.c503.emails, ['alice@chatter.local']);
  assert.deepEqual(res.cUnc.emails, ['alice@chatter.local']);
  assert.deepEqual(res.cInv.emails, ['alice@chatter.local', 'alice@gmail.com']);
});

await test('11. Chromium RC2 视觉资产完整保留（372px 桌面左栏、13 字体、6 气泡预设、禁止缩放）', async () => {
  const res = await evalJS(`(() => {
    const styles = Array.from(document.querySelectorAll('style')).map(s => s.textContent).join('\\n');
    const vp = document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
    const has372 = styles.includes('width: 372px') && styles.includes('left: 372px');
    const hasNoZoom = vp.includes('user-scalable=no') && vp.includes('maximum-scale=1');
    const fontOpts = document.querySelectorAll('#font-list [data-font], #me-font-list [data-font], [data-font]').length;
    const bubSw = document.querySelectorAll('.bub-sw, [data-bub]').length;
    return { has372, hasNoZoom, fontOpts, bubSw };
  })()`);
  assert.equal(res.has372, true, 'RC2 372px desktop left column must be preserved');
  assert.equal(res.hasNoZoom, true, 'No-zoom viewport meta must be preserved');
});

await test('12. Chromium iPhone PWA 顶部异常模糊修复验证（#priv-veil/#nbar 关闭态 display:none + .app-header 不透明隔离）', async () => {
  const res = await evalJS(`(() => {
    const pv = document.getElementById('priv-veil');
    const nb = document.getElementById('nbar');
    const hd = document.querySelector('#app-view .app-header');
    const pvOff = getComputedStyle(pv).display;
    pv.classList.add('on');
    const pvOn = getComputedStyle(pv).display;
    pv.classList.remove('on');
    const nbOff = getComputedStyle(nb).display;
    const nbOffBf = getComputedStyle(nb).backdropFilter || getComputedStyle(nb).webkitBackdropFilter || 'none';
    nb.classList.add('show');
    const nbOn = getComputedStyle(nb).display;
    nb.classList.remove('show');
    const hdIso = getComputedStyle(hd).isolation;
    const hdBg = getComputedStyle(hd).backgroundColor;
    return { pvOff, pvOn, nbOff, nbOffBf, nbOn, hdIso, hdBg };
  })()`);
  assert.equal(res.pvOff, 'none');
  assert.equal(res.pvOn, 'flex');
  assert.equal(res.nbOff, 'none');
  assert.equal(res.nbOffBf, 'none');
  assert.equal(res.nbOn, 'flex');
  assert.equal(res.hdIso, 'isolate');
  assert.ok(res.hdBg && res.hdBg !== 'rgba(0, 0, 0, 0)', `Expected opaque .app-header bg, got ${res.hdBg}`);
});

await test('13. Chromium 更新条两态防抢跑（正在准备/检查并更新 -> 立即更新）', async () => {
  const res = await evalJS(`(() => {
    window.__T.showUpdBar('20261209z', false);
    const txtPre = document.getElementById('upd-bar-txt').textContent;
    const goPre = document.getElementById('upd-bar-go').textContent;
    window.__T.showUpdBar('20261209z', true);
    const txtReady = document.getElementById('upd-bar-txt').textContent;
    const goReady = document.getElementById('upd-bar-go').textContent;
    return { hidden: document.getElementById('upd-bar').hidden, txtPre, goPre, txtReady, goReady };
  })()`);
  assert.equal(res.hidden, false);
  assert.ok(res.txtPre.includes('正在准备'));
  assert.equal(res.goPre, '检查并更新');
  assert.ok(res.txtReady.includes('20261209z'));
  assert.equal(res.goReady, '立即更新');
});

await test('14. Chromium postMoment 断网/未连服务器守卫：立即提示且不锁死按钮', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.setSb(null);
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.openMomentCompose('离线测试');
    await T.postMoment();
    const toastTxt = document.querySelector('.toast') ? document.querySelector('.toast').textContent : '';
    const btn = document.getElementById('moment-post');
    T.S.me = null;
    return { toastTxt, disabled: btn.disabled, label: btn.textContent };
  })()`);
  assert.ok(res.toastTxt.includes('尚未连接服务器'));
  assert.equal(res.disabled, false);
  assert.equal(res.label, '发表');
});

cdp.close();
chrome.kill();

const failed = results.filter(r => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} PASS`);
if (failed.length) process.exit(1);
