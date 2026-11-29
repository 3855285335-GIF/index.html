const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { makeEnv, UID, prof, ME } = require('./harness');

const scope = 'https://example.test/app/';
const photo = 'https://uaoiqbxptnbrvkzjwguc.supabase.co/storage/v1/object/public/chat-media/bob/photo.png';
const legacy = 'chatter-img-v1';
const shell = 'chatter-shell-v1';
const privatePreview = 'chatter-private-preview';
function storage() {
  const all = new Map();
  return {
    has: async name => all.has(name),
    keys: async () => [...all.keys()],
    delete: async name => all.delete(name),
    async open(name) {
      if (!all.has(name)) all.set(name, new Map());
      const data = all.get(name);
      return {
        match: async url => data.get(String(url))?.clone(),
        put: async (url, response) => data.set(String(url), response),
        keys: async () => [...data.keys()].map(url => ({ url }))
      };
    }
  };
}
function fixture(caches = storage(), saved = {}) {
  let message;
  const controller = {};
  const env = makeEnv({
    db: { profiles: [prof(ME)] },
    before(w) {
      for (const [key, value] of Object.entries(saved)) w.localStorage.setItem(key, value);
      w.Response = Response;
      w.caches = caches;
      Object.defineProperty(w.navigator, 'serviceWorker', { value: {
        controller, register: async () => ({}), addEventListener(type, callback) { if (type === 'message') message = callback; }
      } });
    },
    patch: src => src.replace('if (window.__TEST__) window.__T = {', 'if (window.__TEST__) window.__T = { logout, beKicked,')
  });
  let network = async () => new Response('图片');
  const handlers = {};
  const self = {
    location: new URL(scope), registration: { scope },
    clients: { get: async () => ({ postMessage(data, ports) { message({ data, ports, source: controller }); } }), claim() {} },
    addEventListener(type, fn) { handlers[type] = fn; }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../sw.js'), 'utf8'), {
    self, URL, MessageChannel, setTimeout, clearTimeout, caches, performance, fetch: (...args) => network(...args)
  });
  return {
    ...env, caches,
    activate() { let done; handlers.activate({ waitUntil(p) { done = p; } }); return done; },
    setNetwork(fn) { network = fn; },
    name: () => JSON.parse(env.w.localStorage.getItem('ch2imgSession'))?.name,
    read(url = photo, at = Date.now() + 1000) {
      let result;
      handlers.fetch({ request: { method: 'GET', destination: 'image', url, headers: new Headers() }, clientId: 'page',
        timeStamp: at - performance.timeOrigin, respondWith(p) { result = p; } });
      return result;
    }
  };
}
test('旧图库升级后删除，已登录账号离线重看自己的图片，退出后只移除自己的图库', async () => {
  const e = fixture(); try {
    const other = 'chatter-img-v2-11111111-1111-4111-8111-111111111111';
    for (const n of [legacy, shell, privatePreview, other]) await (await e.caches.open(n)).put(photo, new Response('保留'));
    await e.activate();
    assert.equal(await e.caches.has(legacy), false);
    await e.login();
    const current = e.name();
    assert.equal(await (await e.read()).text(), '图片');
    e.setNetwork(async () => { throw Error('离线'); });
    assert.equal(await (await e.read(photo + '?r=1')).text(), '图片');
    await e.T.logout();
    assert.equal(await e.caches.has(current), false);
    assert.deepEqual((await e.caches.keys()).sort(), [privatePreview, shell, other].sort());
    await assert.rejects(e.read(photo + '?r=2'), /离线/);
    assert.deepEqual((await e.caches.keys()).sort(), [privatePreview, shell, other].sort());
  } finally { e.close(); }
});
test('切换到第二个账号时，旧请求晚返回也不能写回；新账号离线读不到原图', async () => {
  const e = fixture(); try {
    await e.login();
    const old = e.name();
    let release, started;
    const loading = new Promise(resolve => { started = resolve; });
    e.setNetwork(async () => { started(); return new Promise(resolve => { release = () => resolve(new Response('旧账号图片')); }); });
    const pending = e.read();
    await loading;
    const boundary = Date.now() - 100;
    await e.T.onAuth('SIGNED_IN', { user: { id: '22222222-2222-4222-8222-222222222222' }, access_token: 'fixture' });
    const next = e.name();
    assert.ok(next && next !== old);
    release();
    await pending;
    assert.equal(await e.caches.has(old), false);
    e.setNetwork(async () => { throw Error('离线'); });
    await assert.rejects(e.read(photo, boundary), /离线/);
    assert.equal(await e.caches.has(next), false, '迟到的旧请求不曾建立新账号图库');
    await assert.rejects(e.read(), /离线/);
    assert.equal(await (await e.caches.open(next)).match(photo), undefined);
  } finally { e.close(); }
});
test('被其他设备退出后原图删除，同账号重登会换新图库', async () => {
  const e = fixture(); try {
    await e.login();
    const old = e.name();
    await e.read();
    e.T.beKicked();
    e.setNetwork(async () => { throw Error('离线'); });
    await assert.rejects(e.read(), /离线/);
    const deadline = Date.now() + 4000;
    while (await e.caches.has(old) && Date.now() < deadline) await new Promise(r => setTimeout(r, 30));
    assert.equal(await e.caches.has(old), false);
    await e.T.onAuth('SIGNED_IN', { user: { id: UID }, access_token: 'fixture' });
    assert.notEqual(e.name(), old);
    await assert.rejects(e.read(), /离线/);
  } finally { e.close(); }
});

test('图片删除受阻后，下一次打开补清旧图库，保留其他缓存', async () => {
  const e = fixture();
  let saved, old;
  const remove = e.caches.delete;
  try {
    await e.login();
    old = e.name();
    await e.read();
    await e.caches.open(privatePreview);
    e.caches.delete = async name => {
      if (name === old) throw Error('模拟设备暂时不能写入');
      return remove(name);
    };
    await e.T.logout();
    assert.equal(await e.caches.has(old), true);
    assert.equal(e.name(), undefined);
    saved = Object.fromEntries(Object.keys(e.w.localStorage).map(k => [k, e.w.localStorage.getItem(k)]));
  } finally { e.close(); }
  e.caches.delete = remove;
  const next = fixture(e.caches, saved);
  try {
    await next.T.getReady();
    assert.equal(await next.caches.has(old), false);
    assert.equal(await next.caches.has(privatePreview), true);
  } finally { next.close(); }
});
