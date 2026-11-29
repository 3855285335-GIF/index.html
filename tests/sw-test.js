// 使用本机页面和图片，检查真实浏览器中的程序缓存、离线登录和退出后的图库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');

const site = fs.mkdtempSync(path.join(os.tmpdir(), 'chatter-site-'));
fs.symlinkSync(path.resolve(__dirname, '..'), path.join(site, 'index.html'));
const port = 8765, root = 'http://127.0.0.1:' + port + '/index.html/';
const image = 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/bob/1_abcde.jpg.t';
const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
function serve() {
  return spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], { cwd: site, stdio: 'ignore' });
}
async function stop(server) {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, 'close');
  server.kill();
  await stopped;
}
async function run() {
  let server = serve(), browser;
  try {
    browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
    const ctx = await browser.newContext({ serviceWorkers: 'allow' });
    await ctx.addInitScript(() => { window.__TEST__ = true; });
    await ctx.route('https://**/*', r => r.abort());
    await ctx.routeWebSocket('**/*', socket => socket.close());
    let imgHits = 0, offline = false;
    await ctx.route(image + '**', r => {
      imgHits++;
      return offline ? r.abort() : r.fulfill({ status: 200, body: png, headers: { 'content-type': 'image/png', 'access-control-allow-origin': '*', 'cache-control': 'no-store' } });
    });
    const p = await ctx.newPage();
    const load = query => p.evaluate(url => new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
      img.src = url;
    }), image + query);

    await p.goto(root);
    await p.evaluate(() => navigator.serviceWorker.ready);
    await p.reload();
    await p.waitForFunction(() => navigator.serviceWorker.controller && window.__T);
    const assets = await p.evaluate(async () => (await (await caches.open('chatter-shell-v1')).keys()).map(r => r.url));
    assert.ok(assets.some(u => u.includes('app.js?v=')) && assets.some(u => u.includes('/vendor/supabase-')));
    assert.equal(await load('?r=1'), true);
    assert.deepEqual(await p.evaluate(async () => (await caches.keys()).filter(n => n.startsWith('chatter-img-'))), []);

    // 原库恢复会话和缓存账号资料，数据库与存储请求全在本地拦截。
    await p.evaluate(() => {
      const uid = '11111111-1111-4111-8111-111111111111';
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const user = { id: uid, aud: 'authenticated', email: 'fixture@example.invalid', user_metadata: {} };
      const token = [btoa('{"alg":"HS256"}'), btoa(JSON.stringify({ sub: uid, exp })), 'fixture'].join('.');
      localStorage.setItem('sb-uaoiqbxptnbrvkzjwguc-auth-token', JSON.stringify({ access_token: token, refresh_token: 'fixture', expires_at: exp, expires_in: 3600, token_type: 'bearer', user }));
      localStorage.setItem('ch2:' + uid, JSON.stringify({ me: { id: uid, account_id: 'fixture', nickname: '模拟账号' } }));
    });
    await p.reload();
    await p.waitForFunction(() => window.__T?.S.started && window.__T.S.me);
    const name = await p.evaluate(() => JSON.parse(localStorage.getItem('ch2imgSession')).name);
    assert.equal(await load('?r=2'), true);
    assert.ok(await p.evaluate(async ({ image, name }) => !!await caches.match(image, { cacheName: name }), { image, name }));
    const hits = imgHits;
    assert.equal(await load('?r=3'), true);
    assert.equal(imgHits, hits);

    await stop(server);
    offline = true;
    await p.reload();
    await p.waitForFunction(() => !!window.__T?.S.me);
    assert.equal(await load('?r=4'), true);
    assert.equal(imgHits, hits);
    await p.evaluate(async () => {
      localStorage.removeItem('sb-uaoiqbxptnbrvkzjwguc-auth-token');
      await window.__T.onAuth('SIGNED_OUT', null);
    });
    await p.waitForFunction(async n => !(await caches.has(n)), name);
    assert.equal(await load('?r=5'), false);
    assert.deepEqual(await p.evaluate(async () => (await caches.keys()).filter(n => n.startsWith('chatter-img-'))), []);
    server = serve();
    await p.reload();
    await p.waitForFunction(() => !!window.__T);
    console.log('通过：程序文件缓存、未登录联网看图、登录后复用图片、断网重开、退出删除图库、服务器恢复。');
  } finally {
    await stop(server);
    if (browser) await browser.close();
    fs.rmSync(site, { recursive: true, force: true });
  }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
