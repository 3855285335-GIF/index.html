const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const root = path.resolve(__dirname, '..');
  const origin = 'https://chatter-fixture.test';
  const messages = ['removed', 'kept'].map((id, i) => ({
    id, body: 'fixture-' + id, type: 'text', conv_key: 'bob::me',
    from_acc: 'bob', to_acc: 'me', created_at: new Date(1700000000000 + i).toISOString()
  }));
  const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
  try {
    const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
    await ctx.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/rest/v1/messages' && route.request().method() === 'GET') {
        return route.fulfill({ json: messages, headers: { 'access-control-allow-origin': '*' } });
      }
      if (url.origin !== origin) return route.abort();
      const file = path.resolve(root, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (!file.startsWith(root + path.sep)) return route.abort();
      try { return await route.fulfill({ path: file }); }
      catch { return route.abort(); }
    });
    await ctx.addInitScript(() => { window.__TEST__ = true; });
    const page = await ctx.newPage();
    await page.goto(origin);
    await page.waitForFunction(() => window.__T && document.querySelector('#auth-view.active'));
    await page.evaluate(async () => {
      await __T.getReady();
      await __T.sb.auth.getSession();
      __T.S.me = { account_id: 'me' };
      __T.S.uid = 'export-fixture';
      __T.S.profiles.bob = { account_id: 'bob', nickname: 'Bob' };
      __T.S.convs = [{ convKey: 'bob::me', peer_acc: 'bob' }];
      localStorage.setItem('ch2del:export-fixture', JSON.stringify(['removed']));
    });
    for (const all of [false, true]) {
      await page.locator('#btn-export').evaluate(b => b.click());
      const btn = page.locator('#as-items button').filter({ hasText: all ? /导出全部/ : /导出：/ });
      const next = page.waitForEvent('download', { timeout: 8000 });
      await btn.evaluate(b => b.click());
      const download = await next;
      assert.match(download.suggestedFilename(), all ? /\.json$/ : /\.html$/);
      const text = await fs.readFile(await download.path(), 'utf8');
      assert.ok(text.includes('fixture-kept'));
      assert.ok(!text.includes('fixture-removed'));
      if (all) assert.equal(JSON.parse(text).count, 1);
      console.log(all ? 'Chromium 全部聊天 JSON 下载通过' : 'Chromium 单聊 HTML 下载通过');
    }
  } finally { await browser.close(); }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
