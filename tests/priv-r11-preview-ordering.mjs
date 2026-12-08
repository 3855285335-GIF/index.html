import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractBlock(src, startAnchor, endAnchor) {
  const i = src.indexOf(startAnchor);
  assert.notEqual(i, -1, `Anchor not found: ${startAnchor}`);
  const j = src.indexOf(endAnchor, i);
  assert.notEqual(j, -1, `End anchor not found: ${endAnchor}`);
  return src.slice(i, j);
}

function buildPushHarness(opts = {}) {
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
    extractBlock(appSrc, 'let _pushPvBusy = false;', '\nasync function pushSync()'),
    extractBlock(appSrc, 'async function pushSync()', '\nasync function pushLogout(')
  ].join('\n\n');

  const state = {
    serverPreview: null,
    saveLog: [],
    rpcCalls: [],
    unsubCalls: 0,
    pendingSaves: []
  };

  const fakeSub = {
    endpoint: 'https://push.example/ep1',
    unsubscribe: async () => { state.unsubCalls++; return true; }
  };
  const fakeReg = {
    pushManager: { getSubscription: async () => fakeSub },
    getNotifications: async () => []
  };

  const defaultPushSave = (sub, pv) => new Promise((resolve, reject) => {
    const entry = {
      sub,
      pv,
      resolve: () => { state.serverPreview = pv; state.saveLog.push({ pv, ok: true }); resolve(); },
      reject: (err) => { state.saveLog.push({ pv, ok: false }); reject(err || new Error('network error')); }
    };
    state.pendingSaves.push(entry);
    if (opts.autoResolve) setImmediate(() => entry.resolve());
  });

  const ctx = vm.createContext({
    window: { __chatterNativeApi: { isAndroidNative: () => false } },
    swReg: async () => fakeReg,
    swActive: async () => fakeReg,
    sb: { rpc: async (fn, args) => { state.rpcCalls.push({ fn, args }); return { error: null }; } },
    setBtnVal: () => {},
    pushSave: opts.pushSave || defaultPushSave,
    Promise, Object, JSON, Map, Date
  });
  vm.runInContext(snippets, ctx);
  return { ctx, state };
}

async function flushMicrotasks(n = 8) {
  for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r));
}

test('PRIV-R11-01: Overlapping pushSync(pv=true) -> pushTogglePreview(pv=false) serializes writes so server ALWAYS ends with pv=false', async () => {
  const { ctx, state } = buildPushHarness();
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: true, ep: "https://push.example/ep1", at: 0 });', ctx);

  // Start passive pushSync (sends pv=true)
  const syncPromise = vm.runInContext('pushSync()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 1, 'pushSync must have 1 in-flight pushSave');
  assert.equal(state.pendingSaves[0].pv, true);

  // User actively hides preview while pushSync is still in flight
  const togglePromise = vm.runInContext('pushTogglePreview()', ctx);
  await flushMicrotasks();
  // Serialization invariant: pushTogglePreview MUST wait for older pushSync write to settle before sending pv=false!
  assert.equal(state.pendingSaves.length, 1, 'active pushTogglePreview must queue behind in-flight passive pushSave to prevent out-of-order server overwrite');
  assert.equal(vm.runInContext('pushSt().pv', ctx), false, 'local intent must immediately record pv=false');
  assert.equal(vm.runInContext('pushSt().pvDirty', ctx), true, 'local pvDirty must stay true until server confirms');

  // Now older pushSync completes on server first -> server temporarily has true
  state.pendingSaves[0].resolve();
  await flushMicrotasks();

  // Now queued active pushTogglePreview sends pv=false AFTER older write settled!
  assert.equal(state.pendingSaves.length, 2, 'queued pushTogglePreview must now issue pushSave(pv=false)');
  assert.equal(state.pendingSaves[1].pv, false);
  state.pendingSaves[1].resolve();

  await Promise.all([syncPromise, togglePromise]);

  const local = vm.runInContext('pushSt()', ctx);
  assert.equal(state.serverPreview, false, 'server MUST end with pv=false');
  assert.equal(local.pv, false, 'local pv MUST be false');
  assert.equal(local.pvDirty, false, 'local pvDirty MUST be cleared after confirmed write');
  assert.deepEqual(state.saveLog.map(x => x.pv), [true, false], 'server write order must be strictly [true, false]');
});

test('PRIV-R11-02: Failure compensation — failed pushTogglePreview(pv=false) retains pv=false & pvDirty=true so next pushSync retries and hides preview on server', async () => {
  const { ctx, state } = buildPushHarness();
  state.serverPreview = true;
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: false, ep: "https://push.example/ep1", at: Date.now() });', ctx);

  // User toggles preview off, but network fails
  const togglePromise = vm.runInContext('pushTogglePreview()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 1);
  assert.equal(state.pendingSaves[0].pv, false);
  state.pendingSaves[0].reject(new Error('network timeout'));
  await togglePromise;

  const afterFail = vm.runInContext('pushSt()', ctx);
  assert.equal(afterFail.pv, false, 'user hide-preview choice must survive network error');
  assert.equal(afterFail.pvDirty, true, 'pvDirty must remain true after failure so compensation runs');
  assert.equal(state.serverPreview, true, 'server still had old value before retry');

  // Subsequent pushSync compensates and brings server into consistency
  const syncPromise = vm.runInContext('pushSync()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 2);
  assert.equal(state.pendingSaves[1].pv, false);
  state.pendingSaves[1].resolve();
  await syncPromise;

  const afterRetry = vm.runInContext('pushSt()', ctx);
  assert.equal(state.serverPreview, false, 'compensating pushSync must commit pv=false to server');
  assert.equal(afterRetry.pv, false);
  assert.equal(afterRetry.pvDirty, false);
});

test('PRIV-R11-03: pushDisable during in-flight pushSync still compensates push_remove without stalling', async () => {
  const { ctx, state } = buildPushHarness();
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: true, ep: "https://push.example/ep1", at: 0 });', ctx);

  const syncPromise = vm.runInContext('pushSync()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 1);

  const disablePromise = vm.runInContext('pushDisable(true)', ctx);
  await disablePromise;

  // Older pushSync finishes late -> must NOT restore on=1 and must call push_remove
  state.pendingSaves[0].resolve();
  await syncPromise;

  assert.equal(vm.runInContext('pushSt().on', ctx), 0);
  const removeCalls = state.rpcCalls.filter(c => c.fn === 'push_remove');
  assert.ok(removeCalls.length >= 2, 'both pushDisable and late pushSync compensation must call push_remove');
});

test('PRIV-R11-04: Account switch during in-flight pushTogglePreview isolates new account and resets write queue', async () => {
  const { ctx, state } = buildPushHarness();
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: false, ep: "https://push.example/ep1", at: Date.now() });', ctx);

  const toggleU1 = vm.runInContext('pushTogglePreview()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 1);

  // Switch to u2 while u1 pushTogglePreview is stuck
  vm.runInContext('accountGeneration++; S.me = { account_id: "u2" }; S.uid = "u2"; resetNativeNotifState();', ctx);
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: true, ep: "https://push.example/ep1", at: 0 });', ctx);

  // u2 pushSync must NOT be blocked by u1 stuck write!
  const syncU2 = vm.runInContext('pushSync()', ctx);
  await flushMicrotasks();
  assert.equal(state.pendingSaves.length, 2, 'u2 write chain must not stall behind u1 in-flight write');

  // Resolve u1 late -> must NOT touch u2 LS or call push_remove on u2
  state.pendingSaves[0].resolve();
  await toggleU1;
  assert.equal(state.rpcCalls.filter(c => c.fn === 'push_remove').length, 0, 'u1 late settle must not remove u2 push registration');

  state.pendingSaves[1].resolve();
  await syncU2;
  assert.equal(vm.runInContext('pushSt().on', ctx), 1);
  assert.equal(vm.runInContext('pushSt().pv', ctx), true);
});
