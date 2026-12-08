import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function extractBlock(src, startAnchor, endAnchor) {
  const i = src.indexOf(startAnchor);
  assert.notEqual(i, -1, `Anchor not found: ${startAnchor}`);
  const j = src.indexOf(endAnchor, i);
  assert.notEqual(j, -1, `End anchor not found: ${endAnchor}`);
  return src.slice(i, j);
}

test('MOB-R5-01: Full Android Notification State Machine (MOB-R3-01..05 + MOB-R4-02/03/04) on REAL extracted app.js functions', async () => {
  const appJs = read('ci-isolated/web-candidate/app.js');

  const pushOnSrc = extractBlock(appJs, 'const NATIVE_NOTIF = {', '\nfunction pushWhy()');
  const pushEnableSrc = extractBlock(appJs, 'let _notifIntentEpoch = 0;', '\nasync function pushDisable(');
  const pushDisableSrc = extractBlock(appJs, 'async function pushDisable(', '\nlet _pushPvBusy = false;');
  const pushSyncSrc = extractBlock(appJs, 'async function pushSync() {', '\nasync function pushLogout(');
  const localNoteSrc = extractBlock(appJs, 'async function localNote(', "\n  if (notePerm() !== 'granted') return;");
  const openConvHookSrc = extractBlock(appJs, 'window.__chatterOpenConvById = function', '\nwindow.__chatterHandleNativeBack = function');

  const calls = { reqPerm: 0, notify: [], cleared: [], openedDm: [], openedGroup: [], goReq: 0, goLink: [], toasts: [] };
  let nativePerm = 'granted';
  let reqShouldTimeout = false;

  const S = { me: { account_id: 'acc_alice' }, uid: 'u1', v8: false, friends: ['acc_bob'], profiles: {}, convs: [{ convKey: 'g:grp1', peer_acc: 'grp1' }], requests: [], conv: null, peer: null };
  const GRP = { list: [{ id: 'grp1', name: 'TestGroup' }] };
  const PUSH = { busy: false };
  const lsStore = {};

  const ctx = {
    S, GRP, PUSH,
    ME: () => S.me && S.me.account_id,
    convKeyOf: (a, b) => [a, b].sort().join('::'),
    LS: { get: (k, d) => (k in lsStore ? lsStore[k] : d), set: (k, v) => { lsStore[k] = v; } },
    accountGeneration: 1,
    paintPush() {}, toast(m) { calls.toasts.push(m); }, logErr() {},
    pushKey: () => 'pk', pushSt: () => lsStore.pk || { on: 0, pv: true }, pushWhy: () => '', notePerm: () => 'default',
    hideMsgPreview: () => false,
    openChatWith(acc) { calls.openedDm.push(acc); S.peer = acc; S.conv = 'acc_alice::' + acc; },
    openConv(key, peer) { calls.openedGroup.push({ key, peer }); S.conv = key; S.peer = peer; },
    goRequests() { calls.goReq++; },
    goLink(u) { calls.goLink.push(u); },
    window: {
      __chatterNativeApi: {
        isAndroidNative: () => true,
        getNotificationState: async () => ({ permission: nativePerm, systemEnabled: true, offlinePushAvailable: false }),
        requestNotificationPermission: async () => { calls.reqPerm++; return reqShouldTimeout ? null : { permission: nativePerm, systemEnabled: true, offlinePushAvailable: false }; },
        openNotificationSettings: () => {},
        notifyLocal: async (opts) => { calls.notify.push(opts); return { posted: true }; },
        clearAccountNotifications: (acc) => calls.cleared.push(acc)
      }
    }
  };
  ctx.window.window = ctx.window;

  vm.runInNewContext(
    pushOnSrc + '\nglobalThis.pushOn = pushOn;\n' + pushEnableSrc + '\n' + pushDisableSrc + '\n' + pushSyncSrc + '\n' + localNoteSrc + '\n  return false;\n}\n' + openConvHookSrc,
    ctx
  );

  // MOB-R3-01 & 02: Enable -> pushOn() true -> pushSync() preserves on=1
  ctx.pushEnableClick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctx.pushOn(), true);
  await ctx.pushSync();
  assert.equal(lsStore.pk.on, 1);

  // MOB-R4-04: Timeout returning null MUST NOT overwrite on=1 to on=0 or set denied!
  reqShouldTimeout = true;
  ctx.pushEnableClick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lsStore.pk.on, 1, 'MOB-R4-04: timeout must preserve existing on=1');
  assert.equal(ctx.pushOn(), true, 'MOB-R4-04: timeout must not mark permission denied');

  // MOB-R4-02: pushDisable clears Android native notifications for ME()
  await ctx.pushDisable(false);
  assert.deepEqual(calls.cleared, ['acc_alice']);
  assert.equal(lsStore.pk.on, 0);

  // MOB-R3-03: OFF switch blocks ordinary message, keeps call=true
  assert.equal(await ctx.localNote('Bob', 'hi', 'm:acc_bob', null, false, false), false);
  assert.equal(await ctx.localNote('Bob', 'call', 'c:acc_bob', null, true, false), true);

  // MOB-R3-04 & 05: real goRequests, real goLink, Fail-Closed empty expectedAccountHash
  assert.equal(ctx.window.__chatterOpenConvById('r:acc_carol', 'acc_alice'), true);
  assert.equal(ctx.window.__chatterOpenConvById('c:acc_bob', 'acc_alice'), true);
  assert.equal(calls.goReq, 1);
  assert.deepEqual(calls.goLink, ['./#call=acc_bob']);
  assert.equal(ctx.window.__chatterOpenConvById('m:acc_bob', ''), false);
  assert.equal(ctx.window.__chatterOpenConvById('m:acc_bob', 'acc_alice'), true);
  assert.equal(ctx.window.__chatterOpenConvById('g:grp1', 'acc_alice'), true);
  assert.deepEqual(calls.openedGroup, [{ key: 'g:grp1', peer: null }]);
});

test('MOB-R5-02: NAV-R4-01..04 Unified Navigation (main scrollTop, priv-veil & locked-form guards, popstate, account reset)', () => {
  const appJs = read('ci-isolated/web-candidate/app.js');
  const hbSrc = extractBlock(appJs, 'window.__chatterHandleNativeBack = function', '\nboot();');

  let closeFormCalls = 0;
  let navBackCalls = 0;
  const makeEl = (active = false, locked = '0', on = false) => {
    const cls = new Set([...(active ? ['active'] : []), ...(on ? ['on'] : [])]);
    return { classList: { contains: (c) => cls.has(c), remove: (c) => cls.delete(c) }, dataset: { locked } };
  };
  const veil = makeEl(false, '0', true);
  const form = makeEl(true, '1', false);
  const els = { 'priv-veil': veil, 'form-sheet': form };

  const ctx = {
    $: (id) => els[id] || null,
    S: { call: null },
    GC: { on: false },
    closeForm() { closeFormCalls++; },
    document: { body: { classList: { contains: () => false } } },
    window: { __chatterNavBack() { navBackCalls++; return true; } }
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(hbSrc, ctx);

  // NAV-R4-03: priv-veil.on MUST block consuming nav history
  assert.equal(ctx.window.__chatterHandleNativeBack(), true);
  assert.equal(navBackCalls, 0);
  assert.equal(closeFormCalls, 0);

  // Remove priv-veil -> locked form-sheet (data-locked=1) MUST NOT call closeForm() or consume nav history!
  veil.classList.remove('on');
  assert.equal(ctx.window.__chatterHandleNativeBack(), true);
  assert.equal(closeFormCalls, 0, 'Locked form must not be closed by back');
  assert.equal(navBackCalls, 0);

  // Unlock form -> closes form without consuming tab history
  form.dataset.locked = '0';
  assert.equal(ctx.window.__chatterHandleNativeBack(), true);
  assert.equal(closeFormCalls, 1);
  assert.equal(navBackCalls, 0);

  // Verify real app.js hooks for main scrollTop, popstate NAV_HIST, mo-back-convs, account reset, nt-test, store-box aria-expanded
  assert.match(appJs, /const leavingScroll = sc \? sc\.scrollTop : 0;[\s\S]*NAV_SCROLL\.set\(navCurrentId, leavingScroll\)/);
  assert.match(appJs, /if \(S\.conv\) \{ S\.hist = false; closeChat\(\); return; \}\n    const st = \(e && e\.state\) \|\| history\.state;\n    if \(st && st\.chNavRoot === 1 && needGuard\)/);
  assert.match(appJs, /if \(\$\('mo-back-convs'\)\) \$\('mo-back-convs'\)\.onclick = \(\) => \{ if \(!window\.__chatterNavBack \|\| !window\.__chatterNavBack\(\)\) activateTab\('convs'\); \};/);
  assert.match(appJs, /S\.me = null; S\.uid = null; S\.token = null;\n  if \(typeof resetNativeNotifState === 'function'\) resetNativeNotifState\(\);\n  if \(window\.__chatterClearNavHistory\) window\.__chatterClearNavHistory\(\);/);
  assert.match(appJs, /Chatter 通知检测/);
  assert.match(appJs, /trigger\.setAttribute\('aria-expanded', 'true'\);[\s\S]*loadStore\(\);/);
});

test('MOB-R5-03: index.html versioned bridge ?v=20261209a, ch-manifest SHA-256, and MainActivity channel importance check', () => {
  const html = read('ci-isolated/web-candidate/index.html');
  const appBytes = fs.readFileSync(path.join(root, 'ci-isolated/web-candidate/app.js'));
  const brBytes = fs.readFileSync(path.join(root, 'ci-isolated/web-candidate/chatter-native-bridge.js'));
  const kt = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/MainActivity.kt');

  assert.match(html, /<script src="chatter-native-bridge\.js\?v=20261209a"><\/script>/);
  const m = html.match(/<script id="ch-manifest" type="application\/json">(.*?)<\/script>/);
  assert.ok(m);
  const manifest = JSON.parse(m[1]);
  assert.equal(manifest.v, '20261209a');
  assert.equal(manifest.files['app.js'], crypto.createHash('sha256').update(appBytes).digest('hex'));
  assert.equal(manifest.files['chatter-native-bridge.js'], crypto.createHash('sha256').update(brBytes).digest('hex'));
  assert.match(kt, /NotificationManager\.IMPORTANCE_NONE/);
});

test('MOB-R8-01: Full 9-Case Bidirectional Notification State Matrix (MOB-R6-01 + MOB-R7-01 + timeout/denied/switch/dup/pv) + 10/10 manifest files', async () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  const html = read('ci-isolated/web-candidate/index.html');
  const mainKt = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/MainActivity.kt');

  // 10/10 manifest files present & SHA-256 matched
  const m = html.match(/<script id="ch-manifest" type="application\/json">(.*?)<\/script>/);
  assert.ok(m);
  const manifest = JSON.parse(m[1]);
  assert.equal(Object.keys(manifest.files).length, 10);
  for (const [rel, expectedSha] of Object.entries(manifest.files)) {
    const abs = path.join(root, 'ci-isolated/web-candidate', rel);
    assert.ok(fs.existsSync(abs), `Manifest file missing: ${rel}`);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    assert.equal(actualSha, expectedSha, `SHA-256 mismatch for ${rel}`);
  }

  // MainActivity unified channel check + PERF-03 + resetStore aria
  assert.match(mainKt, /private fun isMessageChannelEnabled\(nm: NotificationManager\?\): Boolean/);
  assert.match(appSrc, /let _chatScrollRaf = 0;/);
  assert.match(extractBlock(appSrc, 'function resetStore()', '\nfunction stProtected('), /setAttribute\('aria-expanded', 'false'\)/);

  const snippets = [
    'const NATIVE_NOTIF = { checked: false, permission: "default", systemEnabled: false, channelEnabled: true, offlinePushAvailable: false };',
    'const PUSH = { busy: false };',
    'let accountGeneration = 1;',
    'const store = new Map();',
    'const LS = { get: (k, d) => store.has(k) ? JSON.parse(store.get(k)) : d, set: (k, v) => store.set(k, JSON.stringify(v)) };',
    'const S = { me: { account_id: "u1" }, v8: true };',
    'const ME = () => S.me && S.me.account_id;',
    'const pushKey = () => "ch2push:" + ME();',
    'const pushSt = () => LS.get(pushKey(), { on: 0, pv: true });',
    'const isNativeNotifAllowed = () => (NATIVE_NOTIF.permission === "granted" || NATIVE_NOTIF.permission === "legacy_granted") && NATIVE_NOTIF.systemEnabled !== false && NATIVE_NOTIF.channelEnabled !== false;',
    'const pushOn = () => !!pushSt().on && isNativeNotifAllowed();',
    'const toasts = []; const toast = (m) => toasts.push(m);',
    'const paintPush = () => {}; const logErr = () => {};',
    extractBlock(appSrc, 'let _notifIntentEpoch = 0;', '\nasync function pushDisable('),
    extractBlock(appSrc, 'async function pushDisable(', '\nlet _pushPvBusy = false;'),
    extractBlock(appSrc, 'async function pushSync()', '\nasync function pushLogout(')
  ].join('\n\n');

  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };

  function makeEnv() {
    const q = { enable: [], sync: [], clear: [] };
    let openSettingsCalls = 0;
    const ctx = vm.createContext({
      window: {
        __chatterNativeApi: {
          isAndroidNative: () => true,
          requestNotificationPermission: () => new Promise(r => q.enable.push(r)),
          getNotificationState: () => new Promise(r => q.sync.push(r)),
          clearAccountNotifications: () => new Promise(r => q.clear.push(r)),
          openNotificationSettings: () => { openSettingsCalls++; }
        }
      },
      Promise, Object, JSON, Map
    });
    vm.runInContext(snippets, ctx);
    return { ctx, q, getOpenSettings: () => openSettingsCalls };
  }

  // Case 1 (MOB-R6-01): pushSync starts -> pushEnableClick succeeds (granted) -> late pushSync returns denied
  {
    const { ctx, q } = makeEnv();
    const sp = vm.runInContext('pushSync()', ctx);
    vm.runInContext('pushEnableClick()', ctx);
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('pushOn()', ctx), true);
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
    q.sync.shift()({ permission: 'denied', appEnabled: false, channelEnabled: false, systemEnabled: false, offlinePushAvailable: false });
    await sp;
    assert.equal(vm.runInContext('NATIVE_NOTIF.permission', ctx), 'granted');
    assert.equal(vm.runInContext('pushOn()', ctx), true);
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
  }

  // Case 2 (MOB-R7-01): pushEnableClick starts -> pushSync starts while enable in flight -> enable resolves granted
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('pushEnableClick()', ctx);
    assert.equal(vm.runInContext('PUSH.busy', ctx), true);
    const sp = vm.runInContext('pushSync()', ctx);
    assert.equal(q.sync.length, 0, 'MOB-R7-01: passive pushSync must yield while active enable is busy');
    await sp;
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('PUSH.busy', ctx), false, 'MOB-R7-01: PUSH.busy MUST release to false');
    assert.equal(vm.runInContext('NATIVE_NOTIF.permission', ctx), 'granted', 'MOB-R7-01: permission MUST be granted');
    assert.equal(vm.runInContext('pushOn()', ctx), true, 'MOB-R7-01: pushOn() MUST be true');
  }

  // Case 3: pushEnableClick starts -> pushDisable preempts -> late enable resolves granted
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('pushEnableClick()', ctx);
    const dp = vm.runInContext('pushDisable(false)', ctx);
    assert.equal(vm.runInContext('PUSH.busy', ctx), false, 'pushDisable must release busy immediately');
    assert.equal(vm.runInContext('pushSt().on', ctx), 0);
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('pushSt().on', ctx), 0, 'late enable must not override newer pushDisable');
    q.clear.shift()({ ok: true });
    await dp;
    assert.equal(vm.runInContext('pushSt().on', ctx), 0);
  }

  // Case 4: pushDisable (slow ACK) -> pushEnableClick succeeds -> late disable ACK must not toast stale disable
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, nativeLocal: true });', ctx);
    const dp = vm.runInContext('pushDisable(false)', ctx);
    vm.runInContext('pushEnableClick()', ctx);
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    const toastCountAfterEnable = vm.runInContext('toasts.length', ctx);
    q.clear.shift()(null);
    await dp;
    assert.equal(vm.runInContext('toasts.length', ctx), toastCountAfterEnable, 'stale disable ACK must not emit toast after newer enable');
    assert.equal(vm.runInContext('pushOn()', ctx), true);
  }

  // Case 5: pushEnableClick timeout (null) preserves prior pref and releases PUSH.busy
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('LS.set(pushKey(), { on: 1, pv: false, nativeLocal: true });', ctx);
    vm.runInContext('pushEnableClick()', ctx);
    q.enable.shift()(null);
    await flush();
    if (q.sync.length) q.sync.shift()(null);
    await flush();
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
    assert.equal(vm.runInContext('pushSt().on', ctx), 1, 'timeout must preserve prior on=1');
    assert.equal(vm.runInContext('pushSt().pv', ctx), false, 'timeout must preserve prior pv=false');
  }

  // Case 6: pushEnableClick denied sets on=0 and releases PUSH.busy
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('pushEnableClick()', ctx);
    q.enable.shift()({ permission: 'denied', appEnabled: false, channelEnabled: false, systemEnabled: false, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
    assert.equal(vm.runInContext('pushSt().on', ctx), 0);
  }

  // Case 7: Account switch during in-flight pushEnableClick releases PUSH.busy and discards late granted
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('pushEnableClick()', ctx);
    vm.runInContext('accountGeneration++; resetNativeNotifState();', ctx);
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('NATIVE_NOTIF.checked', ctx), false);
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
  }

  // Case 8: Duplicate pushEnableClick while busy is ignored cleanly
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('pushEnableClick(); pushEnableClick();', ctx);
    assert.equal(q.enable.length, 1, 'duplicate enable click must not issue second permission prompt');
    q.enable.shift()({ permission: 'granted', appEnabled: true, channelEnabled: true, systemEnabled: true, offlinePushAvailable: false });
    await flush();
    assert.equal(vm.runInContext('PUSH.busy', ctx), false);
    assert.equal(vm.runInContext('pushOn()', ctx), true);
  }

  // Case 9: pushSync preserves concurrent pv toggle (true -> false) when turning off disabled channel
  {
    const { ctx, q } = makeEnv();
    vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, nativeLocal: true });', ctx);
    const sp = vm.runInContext('pushSync()', ctx);
    vm.runInContext('LS.set(pushKey(), { on: 1, pv: false, nativeLocal: true });', ctx);
    q.sync.shift()({ permission: 'granted', appEnabled: true, channelEnabled: false, systemEnabled: false, offlinePushAvailable: false });
    await sp;
    const st = vm.runInContext('pushSt()', ctx);
    assert.equal(st.on, 0);
    assert.equal(st.pv, false);
  }
});

test('MOB-R8-02 (Web Push / PWA): pushSync awaiting pushSave -> user pushDisable (on=0) -> late pushSync MUST NOT write on=1 back and cleans up server registration', async () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  const snippets = [
    'const NATIVE_NOTIF = { checked: false, permission: "default", systemEnabled: false, channelEnabled: true, offlinePushAvailable: false };',
    'const PUSH = { busy: false };',
    'let accountGeneration = 1;',
    'const store = new Map();',
    'const LS = { get: (k, d) => store.has(k) ? JSON.parse(store.get(k)) : d, set: (k, v) => store.set(k, JSON.stringify(v)) };',
    'const S = { me: { account_id: "u1" }, uid: "u1", v8: true };',
    'const ME = () => S.me && S.me.account_id;',
    'const pushKey = () => "ch2push:" + ME();',
    'const pushSt = () => LS.get(pushKey(), { on: 0, pv: true });',
    'const notePerm = () => "granted";',
    'const now = () => Date.now();',
    'const toasts = []; const toast = (m) => toasts.push(m);',
    'const paintPush = () => {}; const logErr = () => {};',
    extractBlock(appSrc, 'let _notifIntentEpoch = 0;', '\nasync function pushDisable('),
    extractBlock(appSrc, 'async function pushDisable(', '\nlet _pushPvBusy = false;'),
    extractBlock(appSrc, 'async function pushSync()', '\nasync function pushLogout(')
  ].join('\n\n');

  let resolvePushSave = null;
  let unsubCalls = 0;
  const rpcCalls = [];
  const fakeSub = { endpoint: 'https://push.example/ep1', unsubscribe: async () => { unsubCalls++; return true; } };
  const fakeReg = { pushManager: { getSubscription: async () => fakeSub }, getNotifications: async () => [] };

  const ctx = vm.createContext({
    window: { __chatterNativeApi: { isAndroidNative: () => false } },
    swReg: async () => fakeReg,
    swActive: async () => fakeReg,
    sb: { rpc: async (fn, args) => { rpcCalls.push({ fn, args }); return { error: null }; } },
    pushSave: () => new Promise(r => { resolvePushSave = r; }),
    Promise, Object, JSON, Map, Date
  });
  vm.runInContext(snippets, ctx);

  // Seed enabled Web Push state with pvDirty=true so pushSync triggers pushSave
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: true, ep: "https://push.example/ep1", at: 0 });', ctx);

  // 1. Start passive Web pushSync (blocks inside pushSave)
  const syncP = vm.runInContext('pushSync()', ctx);
  for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
  assert.ok(resolvePushSave, 'pushSync must have entered pushSave');

  // 2. User explicitly disables notifications while pushSync is awaiting pushSave
  await vm.runInContext('pushDisable(false)', ctx);
  assert.equal(vm.runInContext('pushSt().on', ctx), 0, 'pushDisable must set on=0');
  assert.equal(unsubCalls, 1, 'pushDisable must unsubscribe browser push');

  // 3. Old pushSync pushSave now resolves!
  resolvePushSave();
  await syncP;

  // Verify on stays 0 (NEVER overwritten back to 1) AND cleanup push_remove was invoked!
  assert.equal(vm.runInContext('pushSt().on', ctx), 0, 'MOB-R8-02: late Web pushSync MUST NOT write on=1 back after pushDisable');
  const removeCalls = rpcCalls.filter(c => c.fn === 'push_remove');
  assert.ok(removeCalls.length >= 2, 'MOB-R8-02: stale pushSave completion must invoke compensating push_remove');
});
