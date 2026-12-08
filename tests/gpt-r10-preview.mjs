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

test('independent: preview privacy survives overlapping sync', async () => {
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

  let resolvePushSave = null; let serverPreview = null;
  let unsubCalls = 0;
  const rpcCalls = [];
  const fakeSub = { endpoint: 'https://push.example/ep1', unsubscribe: async () => { unsubCalls++; return true; } };
  const fakeReg = { pushManager: { getSubscription: async () => fakeSub }, getNotifications: async () => [] };

  const ctx = vm.createContext({
    window: { __chatterNativeApi: { isAndroidNative: () => false } },
    swReg: async () => fakeReg,
    swActive: async () => fakeReg,
    sb: { rpc: async (fn, args) => { rpcCalls.push({ fn, args }); return { error: null }; } },
    setBtnVal: () => {}, pushSave: (sub,pv) => new Promise(r => { resolvePushSave = () => { serverPreview=pv; r(); }; }),
    Promise, Object, JSON, Map, Date
  });
  vm.runInContext(snippets, ctx);

  // Seed enabled Web Push state with pvDirty=true so pushSync triggers pushSave
  vm.runInContext('LS.set(pushKey(), { on: 1, pv: true, pvDirty: true, ep: "https://push.example/ep1", at: 0 });', ctx);

  const older = vm.runInContext('pushSync()', ctx);
  for(let i=0;i<6;i++) await new Promise(r=>setImmediate(r));
  const resolveOlder = resolvePushSave;
  const newer = vm.runInContext('pushTogglePreview()', ctx);
  for(let i=0;i<6;i++) await new Promise(r=>setImmediate(r));
  assert.notEqual(resolvePushSave, resolveOlder);
  resolvePushSave(); await newer;
  resolveOlder(); await older;
  console.log('local', vm.runInContext('pushSt()',ctx), 'serverPreview', serverPreview);
  assert.equal(serverPreview, false, 'old sync must not restore visible preview after user hides it');
});
