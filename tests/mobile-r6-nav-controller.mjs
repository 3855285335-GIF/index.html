import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function extractNavAndPop(appJs) {
  const navStart = appJs.indexOf('/* 顶部导航（统一 history.state 状态机');
  const navEnd = appJs.indexOf("setInterval(() => { try { if (!document.hidden && $('tab-me')", navStart);
  assert.ok(navStart !== -1 && navEnd !== -1, 'Must locate real unified navigation block in app.js');
  const navBlock = appJs.slice(navStart, navEnd);

  const guardStart = appJs.indexOf('const needGuard = isStandaloneApp() ? true : !document.referrer;');
  const guardEnd = appJs.indexOf('// WebKit 能交给网页处理的左侧手势', guardStart);
  assert.ok(guardStart !== -1 && guardEnd !== -1, 'Must locate real root guard init block in app.js');
  const guardBlock = appJs.slice(guardStart, guardEnd);

  const popStart = appJs.indexOf("window.addEventListener('popstate', (e) => {");
  const popEnd = appJs.indexOf("const box = $('chat-messages');", popStart);
  assert.ok(popStart !== -1 && popEnd !== -1, 'Must locate real popstate handler in app.js');
  const popBlock = appJs.slice(popStart, popEnd);

  return { navBlock, guardBlock, popBlock };
}

function createBrowserEnv({ standalone = false, referrer = 'https://example.com/', uid = 'uid_a', initialHistory = null, initialPtr = 0, sharedSession = null } = {}) {
  const mkClassList = (init = []) => {
    const s = new Set(init);
    return {
      add: (...xs) => xs.forEach(x => s.add(x)),
      remove: (...xs) => xs.forEach(x => s.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) { if (s.has(x)) { s.delete(x); return false; } s.add(x); return true; }
        if (force) s.add(x); else s.delete(x);
        return !!force;
      },
      contains: (x) => s.has(x)
    };
  };
  const mkEl = (id, initClasses = [], dataset = {}) => ({
    id,
    classList: mkClassList(initClasses),
    dataset: { ...dataset },
    scrollTop: 0,
    onclick: null,
    click() { if (typeof this.onclick === 'function') this.onclick(); }
  });

  const tabs = ['convs', 'contacts', 'me', 'moments', 'apps'];
  const els = {
    'tab-convs': mkEl('tab-convs', ['tab-panel', 'active']),
    'tab-contacts': mkEl('tab-contacts', ['tab-panel']),
    'tab-me': mkEl('tab-me', ['tab-panel']),
    'tab-moments': mkEl('tab-moments', ['tab-panel']),
    'tab-apps': mkEl('tab-apps', ['tab-panel']),
    'btn-top-moments': mkEl('btn-top-moments'),
    'mo-back-convs': mkEl('mo-back-convs'),
    'btn-me-tools': mkEl('btn-me-tools'),
    'ap-back-me': mkEl('ap-back-me'),
    'priv-veil': mkEl('priv-veil'),
    'form-sheet': mkEl('form-sheet')
  };
  const navBtns = ['convs', 'contacts', 'me'].map(t => mkEl('nav-' + t, t === 'convs' ? ['active'] : [], { tab: t }));
  const mainEl = { scrollTop: 0 };

  const sessMap = sharedSession || new Map();
  const sessionStorage = {
    getItem: (k) => sessMap.has(k) ? sessMap.get(k) : null,
    setItem: (k, v) => sessMap.set(k, String(v)),
    removeItem: (k) => sessMap.delete(k)
  };

  const listeners = new Map();
  const histEntries = initialHistory
    ? initialHistory.map(st => ({ state: st ? JSON.parse(JSON.stringify(st)) : null }))
    : [{ state: null }];
  let histPtr = initialHistory ? initialPtr : 0;

  const history = {
    get state() { return histEntries[histPtr].state; },
    get length() { return histEntries.length; },
    get pointer() { return histPtr; },
    snapshot() { return { entries: histEntries.map(e => e.state ? JSON.parse(JSON.stringify(e.state)) : null), pointer: histPtr }; },
    pushState(state) {
      histEntries.splice(histPtr + 1);
      histEntries.push({ state: state ? JSON.parse(JSON.stringify(state)) : null });
      histPtr = histEntries.length - 1;
    },
    replaceState(state) {
      histEntries[histPtr] = { state: state ? JSON.parse(JSON.stringify(state)) : null };
    },
    back() {
      if (histPtr <= 0) return;
      histPtr--;
      const ev = { state: histEntries[histPtr].state };
      (listeners.get('popstate') || []).forEach(fn => fn(ev));
    },
    forward() {
      if (histPtr >= histEntries.length - 1) return;
      histPtr++;
      const ev = { state: histEntries[histPtr].state };
      (listeners.get('popstate') || []).forEach(fn => fn(ev));
    }
  };

  const windowObj = {
    innerWidth: 390,
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev) {
      (listeners.get(ev) || []).forEach(fn => fn({}));
    }
  };

  const S = { uid, conv: null, call: null, hist: false };
  const ctx = vm.createContext({
    window: windowObj,
    history,
    sessionStorage,
    location: { href: 'https://chatter.local/' },
    document: {
      referrer,
      querySelector: (sel) => sel === 'main' ? mainEl : null,
      querySelectorAll: (sel) => {
        if (sel === '.app-nav button') return navBtns;
        if (sel === '.tab-panel') return tabs.map(t => els['tab-' + t]);
        return [];
      }
    },
    isStandaloneApp: () => standalone,
    peekUid: () => S.uid,
    $: (id) => els[id] || null,
    S,
    GC: { on: false },
    VPV: { busy: false },
    P3Listen: { minimize() {} },
    navPanel: null,
    lastChat: null,
    _moSeenT: 0,
    backFromChat: () => {},
    closeChat: () => {},
    probeAccountService: () => {},
    renderEnv: () => {},
    grpInvitesLoad: () => {},
    renderApps: () => {},
    momentNotifyCheck: () => {},
    paintMomentsHead: () => {},
    applyMomentCover: () => {},
    loadMyCover: () => {},
    momentsLoad: () => {},
    markMomentsSeen: () => {},
    clearTimeout: () => {},
    setTimeout: () => 1,
    logErr: () => {},
    Date,
    Math,
    Map,
    JSON
  });

  const activeTab = () => tabs.find(t => els['tab-' + t].classList.contains('active'));
  return { ctx, windowObj, history, els, mainEl, activeTab, sessMap, S };
}

test('NAV-R8-01: NAV-R7-01 (standalone root + priv-veil preserves forward stack) + rapid consecutive guarded pops', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'ci-isolated/web-candidate/app.js'), 'utf8');
  const { navBlock, guardBlock, popBlock } = extractNavAndPop(appJs);
  const env = createBrowserEnv({ standalone: true, referrer: '' });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, env.ctx);

  // Standalone starts with [chNavRoot, convs(chNavGuard=1)]
  assert.equal(env.history.length, 2);
  assert.equal(env.activeTab(), 'convs');

  // convs -> me -> back to convs (now 'me' sits in forward stack!)
  env.windowObj.__chOpenTab('me');
  assert.equal(env.activeTab(), 'me');
  env.history.back();
  assert.equal(env.activeTab(), 'convs');

  // NAV-R7-01: Enable priv-veil and swipe back (hits chNavRoot!) twice rapidly
  env.els['priv-veil'].classList.add('on');
  env.history.back();
  env.history.back();
  assert.equal(env.activeTab(), 'convs');
  assert.equal(env.history.pointer, 1, 'NAV-R7-01: pointer must rebound to convs without calling armGuard');

  // Unlock priv-veil -> forward MUST still reach 'me'!
  env.els['priv-veil'].classList.remove('on');
  env.history.forward();
  assert.equal(env.activeTab(), 'me', 'NAV-R7-01: forward entry (me) MUST survive priv-veil blocking back at chNavRoot!');
});

test('NAV-R8-02: NAV-R7-02 (trusted sessionStorage authority blocks stale-account reload) + zero 300px scroll leak', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'ci-isolated/web-candidate/app.js'), 'utf8');
  const { navBlock, guardBlock, popBlock } = extractNavAndPop(appJs);

  // Account A navigates convs -> me (300px) -> moments
  const envA = createBrowserEnv({ standalone: false, referrer: 'https://example.com/', uid: 'uid_a' });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, envA.ctx);
  envA.windowObj.__chOpenTab('me');
  envA.mainEl.scrollTop = 300;
  envA.windowObj.__chOpenTab('moments');

  // Switch to Account B -> clears nav history & writes new trusted auth to sessionStorage
  envA.S.uid = 'uid_b';
  envA.windowObj.__chatterClearNavHistory();
  assert.equal(envA.activeTab(), 'convs');
  assert.equal(envA.mainEl.scrollTop, 0);

  // Even if browser is sitting on Account A's old 'me' (300px) slot before scrubbing and reloads under Account B:
  const snap = envA.history.snapshot();
  // Pointer 1 still holds Account A's old { tab: 'me', scrollTop: 300 }
  const reloadEnv = createBrowserEnv({
    standalone: false,
    referrer: 'https://example.com/',
    uid: 'uid_b',
    initialHistory: snap.entries,
    initialPtr: 1,
    sharedSession: envA.sessMap
  });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, reloadEnv.ctx);

  assert.equal(reloadEnv.activeTab(), 'convs', 'NAV-R7-02: reload on stale Account A history slot MUST NOT restore old me tab');
  assert.equal(reloadEnv.mainEl.scrollTop, 0, 'NAV-R7-02: reload on stale Account A history slot MUST NOT restore 300px scroll');
});

test('NAV-R8-03: Reload boundaries — unsaved scroll persisted on pagehide, mid-history standalone reload preserves forward stack, and unique IDs after reload', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'ci-isolated/web-candidate/app.js'), 'utf8');
  const { navBlock, guardBlock, popBlock } = extractNavAndPop(appJs);

  // Standalone PWA: convs -> me -> moments -> back to me -> scroll me to 420px -> pagehide -> RELOAD in middle of history!
  const env1 = createBrowserEnv({ standalone: true, referrer: '', uid: 'uid_a' });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, env1.ctx);
  env1.windowObj.__chOpenTab('me');
  env1.windowObj.__chOpenTab('moments');
  const momentsId = env1.history.state.id;
  env1.history.back(); // now at 'me' (mid-history, 'moments' is ahead!)
  assert.equal(env1.activeTab(), 'me');
  env1.mainEl.scrollTop = 420; // unsaved scroll right before refresh!
  env1.windowObj.dispatch('pagehide');

  const snap = env1.history.snapshot();
  const env2 = createBrowserEnv({
    standalone: true,
    referrer: '',
    uid: 'uid_a',
    initialHistory: snap.entries,
    initialPtr: snap.pointer,
    sharedSession: env1.sessMap
  });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, env2.ctx);

  // 1. Unsaved 420px scroll restored on reload
  assert.equal(env2.activeTab(), 'me', 'mid-history reload must stay on me');
  assert.equal(env2.mainEl.scrollTop, 420, 'unsaved 420px scroll persisted on pagehide must restore on reload');

  // 2. Standalone non-root reload did NOT fire armGuard() -> forward stack ('moments') is 100% intact!
  env2.history.forward();
  assert.equal(env2.activeTab(), 'moments', 'standalone non-root reload MUST preserve forward stack (moments)');
  env2.history.back();
  assert.equal(env2.activeTab(), 'me');

  // 3. New tab pushed after mid-history reload gets strictly unique ID > momentsId!
  env2.windowObj.__chOpenTab('contacts');
  assert.ok(env2.history.state.id > momentsId, `new nav id (${env2.history.state.id}) must strictly exceed prior maxId (${momentsId})`);
});

test('NAV-R9-01 (NAV-R8-01): Scrubbing multiple stale old-account history slots preserves unique IDs, distinct monotonic idx, and isolated scrollTop', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'ci-isolated/web-candidate/app.js'), 'utf8');
  const { navBlock, guardBlock, popBlock } = extractNavAndPop(appJs);

  const env = createBrowserEnv({ standalone: false, referrer: 'https://example.com/', uid: 'uid_a' });
  vm.runInContext(navBlock + '\n' + guardBlock + '\n' + popBlock, env.ctx);

  // Account A creates 3 history slots: convs (0) -> me (1) -> moments (2)
  env.windowObj.__chOpenTab('me');
  env.windowObj.__chOpenTab('moments');

  // Switch to Account B at slot 2
  env.S.uid = 'uid_b';
  env.windowObj.__chatterClearNavHistory();
  const slot2State = env.history.state;

  // Back to stale slot 1 -> gets unique id & negative idx, then user scrolls slot 1 to 300px
  env.history.back();
  const slot1State = env.history.state;
  env.mainEl.scrollTop = 300;

  // Back to stale slot 0 -> gets ANOTHER unique id & strictly smaller negative idx
  env.history.back();
  const slot0State = env.history.state;
  assert.equal(env.mainEl.scrollTop, 0, 'slot 0 must start at scrollTop=0');

  // Assert ALL 3 slots have strictly distinct IDs AND strictly increasing idx!
  const ids = new Set([slot0State.id, slot1State.id, slot2State.id]);
  assert.equal(ids.size, 3, `NAV-R8-01: all 3 scrubbed/current slots must have unique IDs, got [${slot0State.id}, ${slot1State.id}, ${slot2State.id}]`);
  assert.ok(slot0State.idx < slot1State.idx && slot1State.idx < slot2State.idx, `NAV-R8-01: idx must be strictly increasing, got [${slot0State.idx}, ${slot1State.idx}, ${slot2State.idx}]`);

  // Forward to slot 1 -> restores 300px; forward to slot 2 -> MUST be 0px (NOT 300px!)
  env.history.forward();
  assert.equal(env.mainEl.scrollTop, 0, 'slot 1 had skipSaveLeaving when leaving to stale slot 0, or isolated');
  env.mainEl.scrollTop = 300;
  env.history.forward();
  assert.equal(env.mainEl.scrollTop, 0, 'NAV-R8-01: forwarding from scrolled slot 1 (300px) to slot 2 MUST NOT leak 300px into slot 2!');
});
