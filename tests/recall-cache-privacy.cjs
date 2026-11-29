const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const harness = process.env.CHATTER_TEST_ROOT ? path.join(process.env.CHATTER_TEST_ROOT, 'tests/harness') : './harness';
const { makeEnv, sleep, prof, ME, UID } = require(harness);

const key = 'bob::me';
const gid = '30000000-0000-4000-8000-000000000001';
const group = 'g:' + gid;
const id = n => '20000000-0000-4000-8000-' + String(n).padStart(12, '0');
const row = (n, body, conv = key) => ({
  id: id(n), conv_key: conv, from_acc: 'bob', to_acc: conv === key ? ME : conv, type: 'text',
  body, created_at: new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString()
});
const cached = r => ({ ...r, conv: r.conv_key });
const state = rows => ({
  messages: rows, profiles: [prof(ME), prof('bob')],
  friendships: [{ owner_acc: ME, friend_acc: 'bob' }],
  chat_groups: [{ id: gid, name: '测试群', owner_acc: ME }],
  chat_group_members: [{ group_id: gid, account_id: ME }],
  conversations: [...new Set(rows.map(r => r.conv_key))].map(conv => {
    const last = rows.filter(r => r.conv_key === conv).at(-1);
    return { owner_acc: ME, peer_acc: conv === key ? 'bob' : conv, conv_key: conv,
      last_ts: last.created_at, last_body: last.body, unread: 0 };
  })
});
const hint = r => ({ id: r.id, from: 'bob', conv: key });
const recalled = r => ({ ...r, type: 'recalled', body: '' });
const offline = q => q.op === 'select' && q.table === 'messages' ? { data: null, error: { message: '模拟断网' } } : undefined;
function captureStorage(env) {
  const storage = env.w.localStorage;
  return Object.fromEntries(Object.keys(storage).map(k => [k, storage.getItem(k)]));
}
function restore(w, snapshot) {
  Object.entries(snapshot).forEach(([k, v]) => w.localStorage.setItem(k, v));
}
function rawDisk(env, uid, conv, value) {
  return new Promise((resolve, reject) => {
    const req = env.idb.open('chatter', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('msgs');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result, tx = db.transaction('msgs', value ? 'readwrite' : 'readonly'), store = tx.objectStore('msgs');
      const op = value ? store.put(value, uid + ':' + conv) : store.get(uid + ':' + conv);
      tx.oncomplete = () => { db.close(); resolve(op.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}
function assertRemoved(list, target, keep) {
  const m = list.find(item => item.id === target.id);
  assert.equal(m?.type, 'recalled');
  assert.equal(m.body, '');
  assert.ok(!m.cover && !m.mentions);
  assert.equal(list.find(item => item.id === keep.id)?.body, keep.body);
}
for (const fallback of [false, true]) {
  test('关聊天时核实撤回，离开时的旧写入和离线重启均保留撤回状态／' + (fallback ? '旧版本地存储' : '本机数据库'), async () => {
    const keep = row(1, '保留这一句'), target = row(2, '只用于测试的原文'), db = state([keep, target]);
    const before = w => { if (fallback) w.indexedDB = undefined; };
    const e = makeEnv({ db, before });
    let snapshot;
    try {
      await e.login(); await e.T.openConv(key, 'bob');
      const oldSnapshot = e.T.S.msgs.map(m => ({ ...m }));
      e.T.closeChat(); // 关闭时的延迟写入仍在队列里。
      db.messages[1] = recalled(target);
      await e.T.onFastRecall(hint(target));
      await sleep(15);
      assertRemoved(await e.T.msgCacheGet(key), target, keep);
      e.T.msgCacheSave(key, oldSnapshot);
      e.rtFire('INSERT', 'messages', target);
      e.rtFire('UPDATE', 'messages', { ...target, edited_at: target.created_at });
      e.rtFire('UPDATE', 'conversations', db.conversations[0]);
      e.T.renderList();
      const preview = e.w.document.querySelector('.conv-item[data-key="bob::me"] .preview');
      assert.equal(preview.textContent, '[已撤回]');
      assertRemoved(await e.T.msgCacheGet(key), target, keep);
      if (!fallback) assertRemoved(await rawDisk(e, UID, key), target, keep);
      snapshot = captureStorage(e);
      if (fallback) assertRemoved(JSON.parse(snapshot['ch2m:' + UID + ':' + key]), target, keep);
    } finally { e.close(); }
    const next = makeEnv({ db, idb: e.idb, before: w => { before(w); restore(w, snapshot); }, onQuery: offline });
    try {
      await next.login(); await next.T.openConv(key, 'bob');
      const chat = next.$('chat-messages').textContent;
      assert.ok(chat.includes(keep.body) && chat.includes('对方撤回了一条消息'));
      assert.ok(!chat.includes(target.body));
      assertRemoved(next.T.S.msgs, target, keep);
    } finally { next.close(); }
  });
}
test('群聊未打开时实时撤回，清除磁盘两种旧副本并保留同编号的其他账号和会话', async () => {
  const target = row(1, '群里的原文', group), keep = row(2, '晚发的新消息', group), list = [target, keep].map(cached);
  const legacyKey = 'ch2m:' + UID + ':' + group;
  const e = makeEnv({ db: state([target, keep]), before: w => w.localStorage.setItem(legacyKey, JSON.stringify(list)) });
  try {
    await rawDisk(e, UID, group, list);
    await rawDisk(e, 'other', group, list);
    await rawDisk(e, UID, key, [cached({ ...target, conv_key: key })]);
    await e.login(); await e.T.grpLoad(true);
    e.rtFire('UPDATE', 'messages', recalled(target));
    assertRemoved(JSON.parse(e.w.localStorage.getItem(legacyKey)), target, keep);
    assertRemoved(await rawDisk(e, UID, group), target, keep);
    assertRemoved(await e.T.msgCacheGet(group), target, keep);
    assert.equal((await rawDisk(e, 'other', group))[0].body, target.body);
    assert.equal((await e.T.msgCacheGet(key))[0].body, target.body);
    assert.equal(e.X.convPreview(e.T.S.convs.find(c => c.convKey === group)), keep.body);
  } finally { e.close(); }
});
test('无效广播和账号切换后才返回的撤回查询不能删除缓存', async () => {
  const target = row(1, '保留消息'), db = state([target]);
  let pending = false, release, account = ME;
  const e = makeEnv({ db, onQuery: q => {
    if (pending && q.table === 'messages' && q.single === 'maybe') return new Promise(resolve => { release = resolve; });
  }, onRpc: name => {
    if (account === 'bob' && name === 'bootstrap') return { data: { me: prof('bob'), friends: [prof(ME)], convs: [], peers: [], requests: [] }, error: null };
  } });
  try {
    await e.login(); await e.T.openConv(key, 'bob'); e.T.closeChat(); await sleep(15);
    await e.T.onFastRecall({ ...hint(target), type: 'recalled' });
    assert.equal((await e.T.msgCacheGet(key))[0].body, target.body);
    db.messages[0] = recalled(target);
    await e.T.onFastRecall({ ...hint(target), from: '未知账号' });
    await e.T.onFastRecall({ ...hint(target), conv: group });
    assert.equal((await e.T.msgCacheGet(key))[0].body, target.body);
    pending = true;
    const inFlight = e.T.onFastRecall(hint(target));
    await sleep(0); assert.equal(typeof release, 'function');
    account = 'bob';
    await e.T.onAuth('SIGNED_IN', { access_token: '模拟会话', user: { id: 'u-bob' } });
    e.T.msgCacheSave(key, [cached(target)]);
    release({ data: recalled(target), error: null }); await inFlight;
    assert.equal((await e.T.msgCacheGet(key))[0].body, target.body);
    assert.equal((await rawDisk(e, 'u-bob', key))[0].body, target.body);
  } finally { e.close(); }
});
test('同一账号两个标签页分别撤回，迟到的旧快照仍只保留未撤回的一句', async () => {
  const first = row(1, '第一句原文'), second = row(2, '第二句原文'), keep = row(3, '新消息');
  second.created_at = first.created_at; keep.created_at = first.created_at;
  const db = state([first, second, keep]), a = makeEnv({ db });
  const b = makeEnv({ db, idb: a.idb, before: w => {
    Object.defineProperty(w, 'localStorage', { value: a.w.localStorage });
  } });
  try {
    await a.login(); await b.login(); await a.T.openConv(key, 'bob'); await b.T.openConv(key, 'bob');
    const stale = b.T.S.msgs.map(m => ({ ...m }));
    db.messages[0] = recalled(first); await a.T.onFastRecall(hint(first));
    db.messages[1] = recalled(second); await b.T.onFastRecall(hint(second));
    // 另一个窗口的存储变更通知尚在排队，旧窗口开始写入旧版快照。
    a.T.closeChat(); b.T.msgCacheSave(key, stale);
    await sleep(15);
    const disk = await rawDisk(b, UID, key);
    assertRemoved(disk, first, keep); assertRemoved(disk, second, keep);
    const markers = Object.keys(a.w.localStorage).filter(k => k.startsWith('ch2mrecall:' + UID + ':'));
    assert.equal(markers.length, 2);
    for (const k of markers) b.w.dispatchEvent(new b.w.StorageEvent('storage', { key: k, newValue: a.w.localStorage.getItem(k) }));
    assertRemoved(b.T.S.msgs, first, keep); assertRemoved(b.T.S.msgs, second, keep);
    assert.ok(!b.$('chat-messages').textContent.includes(first.body));
    const conv = a.T.S.convs.find(c => c.convKey === key);
    assert.equal(a.X.convPreview(conv), keep.body, '同一时刻的最后一条仍然可见');
    a.T.msgCacheClear();
    await a.T.msgCacheGet(key);
    assert.equal(a.X.convPreview(conv), keep.body);
  } finally { b.close(); a.close(); }
});
for (const known of [false, true]) {
  test('仅本机删除最后一条后，冷列表的替代预览跟随前一条撤回／' + (known ? '已记来源' : '旧版无来源'), async () => {
    const keep = row(1, '保留更早的一句'), target = row(2, '前一句原文'), last = row(3, '最后一句仅在本机删除');
    const db = state([keep, target, last]), pvhKey = 'ch2pvh:' + UID;
    const e = makeEnv({ db, before: w => {
      w.localStorage.setItem('ch2del:' + UID, JSON.stringify([last.id]));
      w.localStorage.setItem(pvhKey, JSON.stringify({
        [key]: { t: Date.parse(last.created_at), p: target.body, ...(known ? { id: target.id } : {}) },
        [group]: { t: Date.parse(last.created_at), p: '另一个会话的预览' }
      }));
    } });
    try {
      await rawDisk(e, UID, key, [keep, target, last].map(cached));
      await e.login();
      const c = e.T.S.convs.find(x => x.convKey === key);
      assert.equal(e.X.convPreview(c), target.body);
      db.messages[1] = recalled(target); await e.T.onFastRecall(hint(target));
      assert.notEqual(e.X.convPreview(c), target.body);
      await rawDisk(e, UID, key); // 同一对象仓库的读事务排在撤回修正之后。
      const persisted = JSON.parse(e.w.localStorage.getItem(pvhKey));
      assert.equal(persisted[key].id, target.id);
      assert.equal(persisted[key].p, '[已撤回]');
      assert.equal(persisted[group].p, '另一个会话的预览');
      e.T.msgCacheClear();
      assert.equal(e.X.convPreview(c), '[已撤回]');
    } finally { e.close(); }
  });
}
test('已发出的聊天查询晚于撤回返回，旧网络行不会进入气泡或磁盘', async () => {
  const keep = row(1, '保留'), target = row(2, '查询起步时的旧原文'), db = state([keep, target]);
  let release;
  const e = makeEnv({ db, onQuery: q => {
    if (q.table === 'messages' && q.cols === '*' && q.order?.[0]?.c === 'created_at' && q.order[0].asc === false)
      return new Promise(resolve => { release = () => resolve({ data: [target, keep], error: null }); });
  } });
  try {
    await e.login(); const opened = e.T.openConv(key, 'bob');
    await sleep(0); assert.equal(typeof release, 'function');
    db.messages[1] = recalled(target); await e.T.onFastRecall(hint(target));
    release(); await opened;
    assertRemoved(e.T.S.msgs, target, keep);
    assert.ok(!e.$('chat-messages').textContent.includes(target.body));
    e.T.closeChat(); await sleep(15);
    assertRemoved(await rawDisk(e, UID, key), target, keep);
  } finally { e.close(); }
});
