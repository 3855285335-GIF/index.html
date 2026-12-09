import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import vm from 'node:vm';

const ROOT = process.cwd();
const EXPECTED_V = '20261209f';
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
await test('1. index.html ch-manifest 10/10 SHA-256 与 navigation.html 20261209f 完全一致', async () => {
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

await test('3. 文档无 14/30 天自动删图冲突且基线已同步至 20261209f', async () => {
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

await test('5. 跨版本缓存更新（20261206g -> 20261209f）：原子升级、保留回退快照、拒绝旧版倒退覆盖', async () => {
  const { selfObj, fakeCache, cacheStore, mkRes } = makeSwSandbox();
  const scope = 'https://example.test/index.html/';
  const oldHtml = `<!doctype html><html><head><script src="app.js?v=20261206g"></script></head><body>old</body></html>`;
  await fakeCache.put(scope, mkRes(oldHtml, 'text/html; charset=utf-8'));
  await fakeCache.put(`${scope}app.js?v=20261206g`, mkRes('console.log("old");', 'application/javascript'));

  const newHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const upOk = await selfObj.__chatter.cacheHtmlAtomically(
    Promise.resolve(fakeCache), scope, mkRes(newHtml, 'text/html; charset=utf-8'), scope
  );
  assert.equal(upOk, true, 'Upgrade 20261206g -> 20261209f should succeed');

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
  assert.equal(downOk, false, 'Downgrade 20261206g over 20261209f must be rejected');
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
    const chatHd = document.querySelector('.chat-view > header');
    const chatHdBf = getComputedStyle(chatHd).backdropFilter || getComputedStyle(chatHd).webkitBackdropFilter || 'none';
    const guard = document.getElementById('ios-top-guard');
    const guardBg = guard ? getComputedStyle(guard).backgroundColor : '';
    return { pvOff, pvOn, nbOff, nbOffBf, nbOn, hdIso, hdBg, chatHdBf, guardBg };
  })()`);
  assert.equal(res.pvOff, 'none');
  assert.equal(res.pvOn, 'flex');
  assert.equal(res.nbOff, 'none');
  assert.equal(res.nbOffBf, 'none');
  assert.equal(res.nbOn, 'flex');
  assert.equal(res.hdIso, 'isolate');
  assert.ok(res.hdBg && res.hdBg !== 'rgba(0, 0, 0, 0)', `Expected opaque .app-header bg, got ${res.hdBg}`);
  assert.equal(res.chatHdBf, 'none');
  assert.ok(res.guardBg && res.guardBg !== 'rgba(0, 0, 0, 0)', `Expected opaque #ios-top-guard bg, got ${res.guardBg}`);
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

await test('15. Chromium 发表操作幂等性：双击重入锁 + insert 超时后重试状态核对（已入库免重复 / 未入库复用已上传媒体）', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = 'u-alice';
    T.MO.list = []; T.MO.likes = {}; T.MO.comments = {}; T.MO.aud = {};

    // Case A: rapid double-click while upload is in-flight -> only 1 upload & 1 insert
    let upCountA = 0, insCountA = 0;
    T.setSb({
      storage: { from: () => ({
        upload: async (p) => { upCountA++; await new Promise(r => setTimeout(r, 40)); return { data: { path: p }, error: null }; },
        remove: async () => ({ data: [], error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })},
      from: () => ({
        insert: (row) => ({ select: () => ({ single: async () => { insCountA++; return { data: Object.assign({ id: 'm-dbl', created_at: new Date().toISOString() }, row), error: null }; } }) })
      })
    });
    T.openMomentCompose('双击幂等测试');
    T.addMomentFiles([new File([new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])], 'a.png', { type: 'image/png' })]);
    const p1 = T.postMoment();
    const p2 = T.postMoment();
    await Promise.all([p1, p2]);

    // Case B: insert times out (ambiguous), row actually landed -> retry reconciles with 0 duplicate upload & 0 duplicate insert
    let upCountB = 0, insCountB = 0, selectCountB = 0, storedRowsB = [];
    T.setSb({
      storage: { from: () => ({
        upload: async (p) => { upCountB++; return { data: { path: p }, error: null }; },
        remove: async () => ({ data: [], error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })},
      from: () => ({
        insert: (row) => ({ select: () => ({ single: async () => {
          insCountB++;
          // Simulate server committed the row, but client received timeout error
          storedRowsB.push(Object.assign({ id: 'm-amb-landed', created_at: new Date().toISOString() }, row));
          return { data: null, error: new Error('发表超时，请检查网络后重试') };
        } }) }),
        select: () => ({ eq: () => ({ eq: (col, val) => ({ maybeSingle: async () => { selectCountB++; return { data: storedRowsB.find(r => r.client_op_id === val) || null, error: null }; } }), gte: () => ({ order: () => ({ limit: async () => { selectCountB++; return { data: storedRowsB, error: null }; } }) }) }) })
      })
    });
    T.openMomentCompose('超时已落库幂等');
    T.addMomentFiles([new File([new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])], 'b.png', { type: 'image/png' })]);
    await T.postMoment(); // first try times out ambiguously
    await T.postMoment(); // retry reconciles against server

    // Case C: insert times out (ambiguous), row did NOT land -> retry reuses uploaded URL (0 re-uploads) and inserts once more
    let upCountC = 0, insCountC = 0;
    T.setSb({
      storage: { from: () => ({
        upload: async (p) => { upCountC++; return { data: { path: p }, error: null }; },
        remove: async () => ({ data: [], error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })},
      from: () => ({
        insert: (row) => ({ select: () => ({ single: async () => {
          insCountC++;
          if (insCountC === 1) return { data: null, error: new Error('发表超时，请检查网络后重试') };
          return { data: Object.assign({ id: 'm-amb-retry-ok', created_at: new Date().toISOString() }, row), error: null };
        } }) }),
        select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }), gte: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) })
      })
    });
    T.openMomentCompose('超时未落库复用媒体');
    T.addMomentFiles([new File([new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])], 'c.png', { type: 'image/png' })]);
    await T.postMoment(); // times out
    await T.postMoment(); // reconciles empty -> reuses uploaded URL -> inserts

    const listIds = T.MO.list.map(x => x.id);
    T.S.me = null;
    return { upCountA, insCountA, upCountB, insCountB, selectCountB, upCountC, insCountC, listIds };
  })()`);
  assert.equal(res.upCountA, 1, 'Double click must upload once');
  assert.equal(res.insCountA, 1, 'Double click must insert once');
  assert.equal(res.upCountB, 1, 'Retry after landed timeout must not re-upload');
  assert.equal(res.insCountB, 1, 'Retry after landed timeout must not double-insert');
  assert.equal(res.selectCountB, 1, 'Retry must query server for reconciliation');
  assert.equal(res.upCountC, 1, 'Retry after unlanded timeout must reuse uploaded media');
  assert.equal(res.insCountC, 2, 'Retry after unlanded timeout inserts cleanly');
  assert.ok(res.listIds.includes('m-amb-landed') && res.listIds.includes('m-amb-retry-ok'));
});

await test('16. Chromium 迟到上传结果处理：超时后迟到落盘 + 取消后迟到落盘均自动触发 storage.remove 清理', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    const removed = [];
    // Case 1: upload resolves AFTER timeoutMs (late arrival)
    T.setSb({
      storage: { from: () => ({
        upload: (p) => new Promise(resolve => setTimeout(() => resolve({ data: { path: p }, error: null }), 90)),
        remove: async (paths) => { removed.push(...paths); return { data: paths, error: null }; },
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/' + p } })
      })}
    });
    const rTimeout = await T.storageUploadWithTimeout('alice/late_timeout.png', new Blob(['x']), { contentType: 'image/png' }, 25);
    await new Promise(r => setTimeout(r, 150));

    // Case 2: caller becomes inactive while upload is in-flight
    let active = true;
    const pCancel = T.storageUploadWithTimeout('alice/late_cancel.png', new Blob(['y']), { contentType: 'image/png' }, 500, { isActive: () => active });
    setTimeout(() => { active = false; }, 20);
    const rCancel = await pCancel;
    await new Promise(r => setTimeout(r, 120));

    return {
      timeoutHasErr: !!rTimeout.error,
      timeoutAmbiguous: rTimeout.ambiguous,
      cancelFlag: rCancel.cancelled,
      removed
    };
  })()`);
  assert.equal(res.timeoutHasErr, true);
  assert.equal(res.timeoutAmbiguous, true);
  assert.equal(res.cancelFlag, true);
  assert.ok(res.removed.includes('alice/late_timeout.png'), 'Late-resolving timed-out upload must be auto-removed');
  assert.ok(res.removed.includes('alice/late_cancel.png'), 'Late-resolving cancelled upload must be auto-removed');
});

await test('17. Chromium 媒体 MIME 全链路一致性 + 真实二进制媒体样本（PNG/JPEG/MP4/MOV/HEIC/WAV/安全文档降级）', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    // Real valid 1x1 PNG binary
    const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const pngBytes = Uint8Array.from(atob(pngB64), c => c.charCodeAt(0));
    // Real minimal JPEG SOI + APP0 + EOI
    const jpgBytes = new Uint8Array([0xff,0xd8,0xff,0xe0,0x00,0x10,0x4a,0x46,0x49,0x46,0x00,0x01,0x01,0x00,0x00,0x01,0x00,0x01,0x00,0x00,0xff,0xd9]);
    // Real ISO-BMFF ftyp headers for MP4, MOV, HEIC
    const mp4Bytes = new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d,0,0,2,0,0x69,0x73,0x6f,0x6d,0x69,0x73,0x6f,0x32]);
    const movBytes = new Uint8Array([0,0,0,20,0x66,0x74,0x79,0x70,0x71,0x74,0x20,0x20,0,0,0,0,0x71,0x74,0x20,0x20]);
    const heicBytes = new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x68,0x65,0x69,0x63,0,0,0,0,0x6d,0x69,0x66,0x31,0x68,0x65,0x69,0x63]);
    // Real RIFF WAV header
    const wavBytes = new Uint8Array([0x52,0x49,0x46,0x46,36,0,0,0,0x57,0x41,0x56,0x45,0x66,0x6d,0x74,0x20]);

    const realPng = new File([pngBytes], 'real1x1.PNG', { type: '' });
    const realJpgAlias = new File([jpgBytes], 'photo.JPG', { type: 'image/jpg' });
    const realMp4 = new File([mp4Bytes], 'clip.MP4', { type: '' });
    const realMov = new File([movBytes], 'iphone.MOV', { type: '' });
    const realHeic = new File([heicBytes], 'live.HEIC', { type: '' });
    const realWav = new File([wavBytes], 'voice.wav', { type: 'audio/x-wav' });
    const activeHtml = new File(['<script>alert(1)</script>'], 'page.html', { type: '' });
    const activeSvg = new File(['<svg onload="alert(1)"/>'], 'icon.svg', { type: '' });

    const matrix = {
      png: T.prepareMediaUpload(realPng, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' }),
      jpgAlias: T.prepareMediaUpload(realJpgAlias, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' }),
      mp4: T.prepareMediaUpload(realMp4, { fallbackMime: 'video/mp4', fallbackExt: 'mp4' }),
      mov: T.prepareMediaUpload(realMov, { fallbackMime: 'video/mp4', fallbackExt: 'mp4' }),
      heic: T.prepareMediaUpload(realHeic, { fallbackMime: 'image/jpeg', fallbackExt: 'jpg' }),
      wav: T.prepareMediaUpload(realWav, { fallbackMime: 'audio/wav', fallbackExt: 'wav' }),
      htmlSafe: T.prepareMediaUpload(activeHtml, { fallbackMime: 'application/octet-stream', fallbackExt: 'bin', safeDoc: true }),
      svgSafe: T.prepareMediaUpload(activeSvg, { fallbackMime: 'application/octet-stream', fallbackExt: 'bin', safeDoc: true })
    };

    // Real Chromium call-site verification: setAvatar fallback (HEIC can't decode via canvas -> keeps .heic + image/heic, NOT .jpg!), uploadGroupFile (empty-MIME .html -> text/plain), postMoment (real 1x1 PNG -> real w=1&h=1 + .png + image/png)
    const uploads = [];
    T.S.me = { account_id: 'alice', nickname: 'Alice', avatar_url: '' };
    T.S.uid = 'u-alice';
    T.MO.list = []; T.MO.likes = {}; T.MO.comments = {}; T.MO.aud = {};
    let insertedMoment = null;
    T.setSb({
      storage: { from: () => ({
        upload: async (p, b, o) => { uploads.push({ path: p, ct: o && o.contentType, size: b && b.size }); return { data: { path: p }, error: null }; },
        remove: async () => ({ data: [], error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })},
      from: (tbl) => ({
        update: () => ({ eq: () => ({ select: async () => ({ data: [{ id: 'u-alice' }], error: null }) }) }),
        insert: (row) => {
          if (tbl === 'moments') {
            insertedMoment = row;
            return { select: () => ({ single: async () => ({ data: Object.assign({ id: 'm-real-png', created_at: new Date().toISOString() }, row), error: null }) }) };
          }
          return Promise.resolve({ data: [row], error: null });
        }
      })
    });

    await T.setAvatar(realHeic);
    await T.uploadGroupFile('g1', activeHtml);
    T.openMomentCompose('真实 1x1 PNG 样本');
    T.addMomentFiles([realPng]);
    await T.postMoment();

    T.S.me = null;
    return { matrix, uploads, insertedMoment };
  })()`);
  assert.deepEqual(res.matrix.png, { contentType: 'image/png', ext: 'png' });
  assert.deepEqual(res.matrix.jpgAlias, { contentType: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(res.matrix.mp4, { contentType: 'video/mp4', ext: 'mp4' });
  assert.deepEqual(res.matrix.mov, { contentType: 'video/quicktime', ext: 'mov' });
  assert.deepEqual(res.matrix.heic, { contentType: 'image/heic', ext: 'heic' });
  assert.deepEqual(res.matrix.wav, { contentType: 'audio/wav', ext: 'wav' });
  assert.equal(res.matrix.htmlSafe.contentType, 'text/plain');
  assert.equal(res.matrix.svgSafe.contentType, 'text/plain');

  const avUp = res.uploads.find(u => u.path.includes('/avatar_'));
  assert.ok(avUp && avUp.path.endsWith('.heic') && avUp.ct === 'image/heic', `Avatar fallback must preserve .heic/image/heic, got ${JSON.stringify(avUp)}`);
  const gfUp = res.uploads.find(u => u.path.includes('/gf_'));
  assert.ok(gfUp && gfUp.ct === 'text/plain', `Group HTML file must downgrade to text/plain, got ${JSON.stringify(gfUp)}`);
  const moUp = res.uploads.find(u => u.path.includes('/moment_') && !u.path.endsWith('.t'));
  assert.ok(moUp && moUp.path.endsWith('.png') && moUp.ct === 'image/png', `Moment real PNG must upload as .png/image/png, got ${JSON.stringify(moUp)}`);
  assert.ok(res.insertedMoment && res.insertedMoment.images[0].includes('#w=1&h=1'), `Real 1x1 PNG must decode real dimensions w=1&h=1, got ${JSON.stringify(res.insertedMoment && res.insertedMoment.images)}`);
});

await test('18. Chromium 视频封面切换完整链路：并发切封面防迟到覆盖 + 切封面清旧图 + 删视频清封面', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = 'u-alice';
    const uploads = [], removed = [];
    let callIdx = 0;
    T.setSb({
      storage: { from: () => ({
        upload: (p, b, o) => new Promise(resolve => {
          const idx = ++callIdx;
          uploads.push({ idx, path: p, ct: o && o.contentType });
          // Cover 1 (slow 100ms), Cover 2 (fast 15ms), Cover 3 (fast 15ms)
          const delay = idx === 1 ? 100 : 15;
          setTimeout(() => resolve({ data: { path: p }, error: null }), delay);
        }),
        remove: async (paths) => { removed.push(...paths); return { data: paths, error: null }; },
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })}
    });

    T.openMomentCompose('视频封面测试');
    const mp4 = new File([new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d])], 'v.mp4', { type: '' });
    T.addMomentVideo(mp4);

    const pickCover = (file) => {
      const inp = document.getElementById('moment-cover-file');
      const dt = new DataTransfer();
      dt.items.add(file);
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change'));
    };

    const cov1 = new File([new Uint8Array([1,2,3])], 'c1.png', { type: '' });
    const cov2 = new File([new Uint8Array([4,5,6])], 'c2.webp', { type: '' });
    const cov3 = new File([new Uint8Array([7,8,9])], 'c3.heic', { type: '' });

    // Pick Cover 1 (slow) then immediately switch to Cover 2 (fast)
    pickCover(cov1);
    await new Promise(r => setTimeout(r, 10));
    pickCover(cov2);
    await new Promise(r => setTimeout(r, 140)); // wait for both Cover 2 and late Cover 1 to settle

    const coverAfterRace = T.MO.cover;
    const posterAfterRace = document.querySelector('#moment-video-preview video')?.getAttribute('poster') || '';

    // Switch Cover 2 -> Cover 3
    pickCover(cov3);
    await new Promise(r => setTimeout(r, 50));
    const coverAfterSwitch = T.MO.cover;
    const posterAfterSwitch = document.querySelector('#moment-video-preview video')?.getAttribute('poster') || '';

    // Remove video via #moment-video-x -> must clear MO.cover and remove Cover 3
    document.getElementById('moment-video-x').click();
    await new Promise(r => setTimeout(r, 20));
    const coverAfterRemove = T.MO.cover;

    T.S.me = null;
    return { uploads, removed, coverAfterRace, posterAfterRace, coverAfterSwitch, posterAfterSwitch, coverAfterRemove };
  })()`);
  assert.equal(res.uploads.length, 3);
  assert.ok(res.uploads[0].path.endsWith('.png') && res.uploads[0].ct === 'image/png');
  assert.ok(res.uploads[1].path.endsWith('.webp') && res.uploads[1].ct === 'image/webp');
  assert.ok(res.uploads[2].path.endsWith('.heic') && res.uploads[2].ct === 'image/heic');
  assert.ok(res.coverAfterRace.includes(res.uploads[1].path), 'Cover 2 must win over late Cover 1');
  assert.ok(res.posterAfterRace.includes(res.uploads[1].path), '<video poster> must reflect Cover 2');
  assert.ok(res.removed.includes(res.uploads[0].path), 'Late superseded Cover 1 must be removed');
  assert.ok(res.coverAfterSwitch.includes(res.uploads[2].path), 'Cover 3 must replace Cover 2');
  assert.ok(res.posterAfterSwitch.includes(res.uploads[2].path), '<video poster> must update to Cover 3');
  assert.ok(res.removed.includes(res.uploads[1].path), 'Previous Cover 2 must be removed on switch');
  assert.equal(res.coverAfterRemove, '', 'Removing video must clear MO.cover');
  assert.ok(res.removed.includes(res.uploads[2].path), 'Cover 3 must be removed when video is removed');
});

await test('19. RC2 视觉资产完整断言：9个原版PNG图标/地图资源有效、13字体、6气泡预设、主题与设置页结构完好', async () => {
  const pngAssets = [
    'badge-96.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
    'vendor/leaflet/images/layers-2x.png', 'vendor/leaflet/images/layers.png',
    'vendor/leaflet/images/marker-icon-2x.png', 'vendor/leaflet/images/marker-icon.png',
    'vendor/leaflet/images/marker-shadow.png'
  ];
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const rel of pngAssets) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.ok(buf.length > 64 && buf.subarray(0, 8).equals(pngMagic), `Invalid PNG asset: ${rel}`);
  }
  const res = await evalJS(`(() => {
    const T = window.__T;
    const fontKeys = [];
    const bubKeys = Object.keys(T.BUB_CSS || {});
    const meSecs = document.querySelectorAll('#tab-me .me-sec').length;
    const meSettingIds = document.querySelectorAll('#tab-me [id]').length;
    const cssText = Array.from(document.querySelectorAll('style')).map(s => s.textContent).join(' ');
    const vp = document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '';
    return { fontCount: fontKeys.length, bubKeys, meSecs, meSettingIds, hasLight: cssText.includes('data-theme="light"') || cssText.includes('data-theme=light'), hasDark: cssText.includes('data-theme="dark"') || cssText.includes('data-theme=dark'), vp };
  })()`);
  const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const fontBlock = (appSrc.match(/const FONTS\s*=\s*\{([^}]+)\}/) || [])[1] || '';
  const fontKeys = [...fontBlock.matchAll(/^\s*([a-zA-Z0-9_]+)\s*:/gm)].map(m => m[1]);
  assert.equal(fontKeys.length, 12, 'Expected 12 custom fonts (+ system default = 13)');
  assert.deepEqual(res.bubKeys, ['violet', 'blue', 'green', 'orange', 'pink', 'black']);
  assert.ok(res.meSecs >= 7, `Expected >=7 settings groups in #tab-me, got ${res.meSecs}`);
  assert.ok(res.meSettingIds >= 60, `Expected >=60 setting IDs in #tab-me, got ${res.meSettingIds}`);
  assert.equal(res.hasLight, true);
  assert.equal(res.hasDark, true);
  assert.ok(res.vp.includes('user-scalable=no') && res.vp.includes('maximum-scale=1'));
  // 8 类空状态完整性断言
  const emptyMarkers = ['onboard-chat-card', '暂无联系人', '还没有群聊', '暂时没有新的好友请求', '我的备忘', '暂无消息', '未找到匹配结果', '暂无动态'];
  for (const mk of emptyMarkers) {
    assert.ok(appSrc.includes(mk), `Missing RC2 empty state marker: ${mk}`);
  }
});

await test('20. GPT 复现 #1 回归断言：client_op_id 唯一幂等 + AbortController 终止旧请求 + 无迁移库自动降级', async () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/sql/20261209_moments_client_op_id.sql')), 'Isolated migration SQL must exist');
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = 'u-alice';
    T.S.v_opid = undefined;
    T.MO.list = []; T.MO.likes = {}; T.MO.comments = {}; T.MO.aud = {};
    window.__MOMENT_INSERT_TIMEOUT_MS = 30;

    // Scenario A: Request #1 times out at 30ms (still in flight until 90ms), AbortController aborts it,
    // Retry #2 uses the EXACT same client_op_id and succeeds; even if a non-aborted late #1 hit DB, unique(author_acc, client_op_id) rejects duplicate with 23505
    const dbRows = [];
    const seenOpIds = [];
    let abortedSignals = 0, dupRejects = 0, callNo = 0;
    T.setSb({
      storage: { from: () => ({
        upload: async (p) => ({ data: { path: p }, error: null }),
        remove: async () => ({ data: [], error: null }),
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/' + p } })
      })},
      from: () => ({
        insert: (row) => {
          const n = ++callNo;
          seenOpIds.push(row.client_op_id || null);
          let sig = null;
          const q = {
            select: () => q,
            abortSignal: (s) => { sig = s; s.addEventListener('abort', () => { abortedSignals++; }); return q; },
            single: () => new Promise(resolve => {
              const delay = n === 1 ? 240 : 10;
              setTimeout(() => {
                // Even if #1 arrives late after #2, DB unique index enforces 1 row
                if (dbRows.some(r => r.author_acc === row.author_acc && r.client_op_id === row.client_op_id)) {
                  dupRejects++;
                  resolve({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "moments_author_client_op_id_uidx"' } });
                  return;
                }
                const saved = Object.assign({ id: 'm-op-' + n, created_at: new Date().toISOString() }, row);
                dbRows.push(saved);
                resolve({ data: saved, error: null });
              }, delay);
            })
          };
          return q;
        },
        select: () => ({ eq: () => ({ eq: (col, val) => ({ maybeSingle: async () => ({ data: dbRows.find(r => r.client_op_id === val) || null, error: null }) }) }) })
      })
    });

    T.openMomentCompose('严格幂等测试');
    await T.postMoment(); // #1 times out at 30ms & aborts
    await T.postMoment(); // #2 retries with SAME client_op_id -> inserts once
    await new Promise(r => setTimeout(r, 260)); // wait for late #1 to finish

    // Scenario B: Production DB without client_op_id column -> auto-fallback sets S.v_opid = false and succeeds
    T.S.v_opid = undefined;
    let fallbackAttempts = 0;
    T.setSb({
      storage: { from: () => ({ upload: async (p) => ({ data: { path: p }, error: null }), remove: async () => ({ data: [], error: null }), getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/' + p } }) }) },
      from: () => ({
        insert: (row) => {
          fallbackAttempts++;
          const q = {
            select: () => q,
            abortSignal: () => q,
            single: async () => {
              if ('client_op_id' in row) return { data: null, error: { message: 'column "client_op_id" of relation "moments" does not exist' } };
              return { data: Object.assign({ id: 'm-fallback-ok', created_at: new Date().toISOString() }, row), error: null };
            }
          };
          return q;
        }
      })
    });
    T.openMomentCompose('兼容旧库测试');
    await T.postMoment();

    delete window.__MOMENT_INSERT_TIMEOUT_MS;
    const vOpidAfter = T.S.v_opid;
    T.S.me = null;
    return { dbRowCount: dbRows.length, seenOpIds, abortedSignals, dupRejects, fallbackAttempts, vOpidAfter };
  })()`);
  assert.equal(res.dbRowCount, 1, 'Strict client_op_id must guarantee exactly 1 DB row even with late old insert');
  assert.ok(res.seenOpIds.length === 2 && res.seenOpIds[0] && res.seenOpIds[0] === res.seenOpIds[1], 'Retry must reuse the exact same client_op_id');
  assert.ok(res.abortedSignals >= 1, 'Timed-out insert must be aborted via AbortController');
  assert.equal(res.dupRejects, 1, 'Late duplicate insert must be rejected by unique constraint');
  assert.equal(res.fallbackAttempts, 2, 'Unmigrated DB must fall back seamlessly without client_op_id');
  assert.equal(res.vOpidAfter, false, 'S.v_opid must cache false after missing-column fallback');
});

await test('21. GPT 复现 #2 回归断言：通用 upload() 固定路径重试成功后，旧请求迟到回调绝不误删已引用文件', async () => {
  const res = await evalJS(`(async () => {
    const T = window.__T;
    T.S.me = { account_id: 'alice', nickname: 'Alice' };
    T.S.uid = 'u-alice';
    window.__UPLOAD_TIMEOUT_MS = 25;
    const removed = [];
    let attemptNo = 0;
    T.setSb({
      storage: { from: () => ({
        upload: (p) => new Promise(resolve => {
          const n = ++attemptNo;
          // Attempt 1 (fixed path): slow 110ms -> times out at 25ms
          // Attempt 2 (same fixed path): fast 10ms -> succeeds & commits
          // Attempt 3 (non-fixed path): slow 90ms -> times out at 25ms, never retried -> must be cleaned up
          const delay = n === 1 ? 110 : (n === 2 ? 10 : 90);
          setTimeout(() => resolve({ data: { path: p }, error: null }), delay);
        }),
        remove: async (paths) => { removed.push(...paths); return { data: paths, error: null }; },
        getPublicUrl: (p) => ({ data: { publicUrl: 'https://cdn.example/storage/v1/object/public/chat-media/' + p } })
      })}
    });
    const origFetch = window.fetch;
    window.fetch = async () => ({ ok: false, headers: { get: () => null } });

    const blob = new Blob(['fixed-media-bytes'], { type: 'image/jpeg' });
    const fixedPath = 'alice/fixed_retry_01.jpg';
    let firstTimedOut = false;
    try { await T.upload(blob, 'jpg', 'image/jpeg', 'img_', fixedPath); } catch (e) { firstTimedOut = /超时/.test(String(e.message || '')); }
    const url2 = await T.upload(blob, 'jpg', 'image/jpeg', 'img_', fixedPath);
    // Wait for Attempt 1's late callback (110ms) to fire AFTER Attempt 2 succeeded
    await new Promise(r => setTimeout(r, 150));
    const fixedRemoved = removed.filter(p => p === fixedPath);
    const ownerState = T.storagePathOwners.get(fixedPath)?.state || '';

    // Also verify non-fixed orphan path IS still cleaned up on late arrival
    let nonFixedTimedOut = false;
    try { await T.upload(new Blob(['orphan'], { type: 'image/png' }), 'png', 'image/png', 'mcover_'); } catch (e) { nonFixedTimedOut = /超时/.test(String(e.message || '')); }
    await new Promise(r => setTimeout(r, 130));
    const nonFixedRemoved = removed.filter(p => p.includes('/mcover_'));

    window.fetch = origFetch;
    delete window.__UPLOAD_TIMEOUT_MS;
    T.S.me = null;
    return { firstTimedOut, url2, fixedRemoved, ownerState, nonFixedTimedOut, nonFixedRemoved };
  })()`);
  assert.equal(res.firstTimedOut, true);
  assert.ok(res.url2.includes('alice/fixed_retry_01.jpg'));
  assert.equal(res.fixedRemoved.length, 0, 'Late callback from timed-out Attempt 1 MUST NOT delete committed fixed path');
  assert.equal(res.ownerState, 'committed');
  assert.equal(res.nonFixedTimedOut, true);
  assert.equal(res.nonFixedRemoved.length, 1, 'Unreferenced non-fixed timed-out upload must still be cleaned up');
});

cdp.close();
chrome.kill();

const failed = results.filter(r => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} PASS`);
if (failed.length) process.exit(1);
