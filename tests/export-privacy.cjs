const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv, sleep, iso, prof, UID, ME } = require('./harness');

const conv = 'bob::me';
const cutoff = Date.UTC(2026, 0, 1);
const row = (id, at = cutoff + 10) => ({
  id, conv_key: conv, from_acc: 'bob', to_acc: ME, body: id, type: 'text', created_at: iso(at)
});

function fixture(options = {}) {
  const files = [];
  const me = prof(ME);
  const c = { owner_acc: ME, peer_acc: 'bob', conv_key: conv, convKey: conv, last_ts: iso(cutoff + 10) };
  const env = makeEnv({
    db: { profiles: [me, prof('bob')], conversations: [c],
      messages: [row('hidden-message'), row('before-clear', cutoff), row('visible-message')] },
    before(w) {
      const set = (key, value) => w.localStorage.setItem(key, JSON.stringify(value));
      set('ch2:' + UID, { me, convs: [c] });
      set('ch2del:' + UID, ['hidden-message']);
      set('ch2clr:' + UID, { [conv]: cutoff });
      set('ch2del:another-user', ['visible-message']);
      const urls = new Map();
      w.URL.createObjectURL = blob => {
        const url = 'blob:fixture-' + urls.size;
        urls.set(url, blob);
        return url;
      };
      w.HTMLAnchorElement.prototype.click = function () {
        if (this.download) files.push(urls.get(this.href));
      };
    },
    ...options
  });
  return { env, files };
}

function exportViaMenu(env, all) {
  env.$('btn-export').click();
  const buttons = [...env.$('as-items').querySelectorAll('button')];
  const b = buttons.find(b => all ? b.textContent.includes('导出全部') : b.textContent.startsWith('导出：'));
  assert.ok(b, '从“我”的菜单进入导出');
  b.click();
}

async function waitFor(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail('等待导出超时');
}

function content(env, file) {
  const reader = new env.w.FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

for (const all of [false, true]) {
  test('还没打开聊天且初始化未返回时，' + (all ? '全部 JSON' : '单聊 HTML') + ' 只导出可见消息', async () => {
    const { env, files } = fixture({ onRpc: name => name === 'bootstrap' ? new Promise(() => {}) : undefined });
    try {
      await env.login();
      assert.equal(env.T.S.conv, null);
      exportViaMenu(env, all);
      await waitFor(() => files.length);
      const text = await content(env, files[0]);
      assert.match(text, /visible-message/);
      assert.doesNotMatch(text, /hidden-message|before-clear/);
      if (all) assert.equal(JSON.parse(text).count, 1);
    } finally { env.close(); }
  });

  test((all ? '全部' : '单聊') + '导出期间退出，迟到的数据不会生成文件', async () => {
    let complete;
    const { env, files } = fixture({ onQuery: q => q.table === 'messages' && (q.range || q.limit === 1000)
      ? new Promise(resolve => { complete = resolve; }) : undefined });
    try {
      await env.login();
      exportViaMenu(env, all);
      await waitFor(() => complete);
      await env.T.onAuth('SIGNED_OUT', null);
      complete({ data: [row('old-account')], error: null });
      await sleep(90);
      assert.equal(files.length, 0);
    } finally { env.close(); }
  });
}

test('导出时本机的删除名单已损坏，保留源数据并停止生成文件', async () => {
  const { env, files } = fixture();
  try {
    await env.login();
    env.w.localStorage.setItem('ch2del:' + UID, '{');
    exportViaMenu(env, true);
    await waitFor(() => files.length || env.toasts.some(t => t.includes('导出失败')));
    assert.equal(files.length, 0);
    assert.equal(env.w.localStorage.getItem('ch2del:' + UID), '{');
  } finally { env.close(); }
});

test('本机累计删除超过 3000 条后，重开导出仍排除最早的一条', async () => {
  const { env } = fixture();
  let stored;
  try {
    env.w.localStorage.setItem('ch2del:' + UID, JSON.stringify([
      'hidden-message', ...Array.from({ length: 2999 }, (_, i) => 'removed-' + i)
    ]));
    await env.login();
    await env.T.openConv(conv, 'bob');
    env.T.menuAct('visible-message', 'del');
    stored = env.w.localStorage.getItem('ch2del:' + UID);
    assert.ok(JSON.parse(stored).includes('visible-message'));
  } finally { env.close(); }
  const next = fixture();
  try {
    next.env.w.localStorage.setItem('ch2del:' + UID, stored);
    await next.env.login();
    exportViaMenu(next.env, true);
    await waitFor(() => next.files.length);
    const exported = JSON.parse(await content(next.env, next.files[0]));
    assert.equal(exported.count, 0);
  } finally { next.env.close(); }
});

for (const all of [false, true]) {
  test((all ? '全部 JSON' : '单聊 HTML') + ' 导出期间收到已撤回更新，旧查询不能导出原文', async () => {
    let finish;
    const { env, files } = fixture({ onQuery: q => q.table === 'messages' && (q.range || q.limit === 1000)
      ? new Promise(resolve => { finish = resolve; }) : undefined });
    try {
      await env.login();
      const stale = row('recently-recalled');
      exportViaMenu(env, all);
      await waitFor(() => finish);
      env.rtFire('UPDATE', 'messages', { ...stale, type: 'recalled', body: '' });
      finish({ data: [stale, row('visible-message')], error: null });
      await waitFor(() => files.length);
      const text = await content(env, files[0]);
      if (all) {
        const revoked = JSON.parse(text).messages.find(m => m.id === stale.id);
        assert.equal(revoked.conv_key, conv);
        assert.equal(revoked.type, 'recalled');
        assert.equal(revoked.body, '');
      } else {
        assert.doesNotMatch(text, /recently-recalled/);
        assert.match(text, /撤回/);
      }
      assert.match(text, /visible-message/);
    } finally { env.close(); }
  });
}
