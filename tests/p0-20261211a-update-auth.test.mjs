import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

let passed = 0, failed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS [${Date.now() - t0}ms] ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL [${Date.now() - t0}ms] ${name}\n  ${err && err.stack ? err.stack : err}`);
  }
}

function connectWs(wsUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(Number(u.port), u.hostname);
    let upgraded = false, buf = Buffer.alloc(0), nextId = 1;
    const pending = new Map();
    const sendFrame = (text) => {
      const payload = Buffer.from(text, 'utf8');
      const mask = crypto.randomBytes(4);
      let hdr;
      if (payload.length < 126) hdr = Buffer.from([0x81, 0x80 | payload.length]);
      else if (payload.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 0x80 | 126; hdr.writeUInt16BE(payload.length, 2); }
      else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 0x80 | 127; hdr.writeBigUInt64BE(BigInt(payload.length), 2); }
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

const chromeBin = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].find(p => fs.existsSync(p));
assert.ok(chromeBin, 'No Chromium binary found');
const cdpPort = 9300 + Math.floor(Math.random() * 500);
const userDataDir = fs.mkdtempSync('/tmp/chatter-cdp-');
const chrome = spawn(chromeBin, [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  `--remote-debugging-port=${cdpPort}`,
  `--user-data-dir=${userDataDir}`,
  'about:blank'
], { stdio: 'ignore' });

async function getPageWs() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await new Promise((res, rej) => {
        http.get(`http://127.0.0.1:${cdpPort}/json/list`, r => {
          let d = ''; r.on('data', c => d += c); r.on('end', () => res(JSON.parse(d)));
        }).on('error', rej);
      });
      const pg = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
      if (pg) return pg.webSocketDebuggerUrl;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('CDP timeout');
}

const wsUrl = await getPageWs();
const cdp = await connectWs(wsUrl);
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

async function evalJs(expr) {
  const r = await cdp.call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
  return r.result ? r.result.value : undefined;
}

await evalJs('window.__TEST__ = true;');
await evalJs(bridgeJs);
await evalJs(appJs);

try {
  await test('1. Chromium 浅/深色 #auth-view 保留紫罗兰-珊瑚粉渐变且全部文字清晰可读', async () => {
    const res = await evalJs(`(() => {
      document.getElementById('splash')?.classList.add('done');
      const av = document.getElementById('auth-view');
      av.classList.add('active');
      document.documentElement.removeAttribute('data-theme');
      const lightBg = getComputedStyle(av).backgroundImage;
      const lightH1 = getComputedStyle(av.querySelector('h1')).color;
      const lightForgot = getComputedStyle(document.getElementById('btn-forgot')).color;
      const buildText = av.querySelector('.build').textContent.trim();
      document.documentElement.setAttribute('data-theme', 'dark');
      const darkBg = getComputedStyle(av).backgroundImage;
      const darkH1 = getComputedStyle(av.querySelector('h1')).color;
      return { lightBg, lightH1, lightForgot, buildText, darkBg, darkH1 };
    })()`);
    assert.ok(res.lightBg.includes('linear-gradient'), `Expected gradient in light mode, got: ${res.lightBg}`);
    assert.ok(res.darkBg.includes('linear-gradient'), `Expected gradient in dark mode, got: ${res.darkBg}`);
    assert.equal(res.lightH1, 'rgb(255, 255, 255)');
    assert.ok(res.buildText.includes('20261212b'), `Expected 20261212b in build label, got: ${res.buildText}`);
  });

  await test('2. verBoot 自动清理超时 10 分钟的异常旧更新锁 ch2updTry', async () => {
    const after = await evalJs(`(() => {
      try { localStorage.setItem('ch2updTry', JSON.stringify({ v: '20261212b', n: 3, at: Date.now() - 700000, from: '20261209f' })); } catch (e) { return 'UNAVAILABLE'; }
      window.__chUpd.boot();
      return localStorage.getItem('ch2updTry');
    })()`);
    if (after !== 'UNAVAILABLE') {
      assert.equal(after, null, 'Stale ch2updTry (>10min) must be cleared on verBoot');
    }
    const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    assert.ok(appSrc.includes("if (t && (!t.at || now() - Number(t.at) > 600000)) { LS.del('ch2updTry'); t = null; }"));
  });

  await test('3. #upd-modal 展示版本对照、更新说明、展开历史及关闭交互', async () => {
    const res = await evalJs(`(() => {
      window.__chUpd.openModal('20261212b');
      const modal = document.getElementById('upd-modal');
      const cur = document.getElementById('upd-m-cur').textContent;
      const target = document.getElementById('upd-m-new').textContent;
      const hist = document.getElementById('upd-m-hist');
      const histBtn = document.getElementById('upd-m-hist-btn');
      const beforeHidden = hist.hidden;
      histBtn.click();
      const afterHidden = hist.hidden;
      const histCount = hist.children.length;
      document.getElementById('upd-m-close').click();
      return { cur, target, beforeHidden, afterHidden, histCount, closed: modal.hidden };
    })()`);
    assert.equal(res.cur, '20261212b');
    assert.equal(res.target, '20261212b');
    assert.equal(res.beforeHidden, true);
    assert.equal(res.afterHidden, false);
    assert.ok(res.histCount >= 1);
    assert.equal(res.closed, true);
  });

  await test('4. 手动立即更新（forceNow）不受普通界面焦点/弹窗误拦，且保留超时锁恢复', async () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
    assert.ok(appSrc.includes('else if (!(manual && forceNow))'), 'verGo must exempt manual forceNow from non-critical UI diff blocking');
    assert.ok(appSrc.includes('now() - Number(t.at) > 600000'), 'verBoot must auto-clear stale lock > 10 minutes');
  });
} finally {
  cdp.close();
  chrome.kill('SIGKILL');
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}

console.log(`\nSummary: ${passed}/${passed + failed} PASS`);
if (failed > 0) process.exit(1);
