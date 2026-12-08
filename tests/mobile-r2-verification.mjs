import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('R2-01: Complete CI isolation — zero files under android-shell/ and strict branch guards on every job', () => {
  if (fs.existsSync(path.join(root, '.git'))) {
    const diffOut = execFileSync('git', ['diff', '--name-only', 'HEAD~1', '--', 'android-shell'], { cwd: root, encoding: 'utf8' }).trim();
    assert.equal(diffOut, '', 'Must not modify android-shell/ in staging commits');
  } else {
    assert.equal(fs.existsSync(path.join(root, 'android-shell')), false, 'Must not place staging files in android-shell/');
  }
  const andCi = read('.github/workflows/staging-android-emulator-ci.yml');
  const iosCi = read('.github/workflows/staging-ios-simulator-ci.yml');
  assert.match(andCi, /ci-isolated\/mobile-android/);
  assert.match(andCi, /if:\s*github\.ref\s*==\s*'refs\/heads\/staging\/android-shell-ci'/);
  assert.match(andCi, /run-emulator-tests\.sh/);
  const emuSh = read('ci-isolated/mobile-android/scripts/run-emulator-tests.sh');
  assert.match(emuSh, /TEST_EXIT=\$\?[\s\S]*adb logcat/);
  assert.doesNotMatch(andCi, /CHATTER_ANDROID_SIGNING_PEM/);
  assert.match(iosCi, /ci-isolated\/mobile-ios/);
  assert.match(iosCi, /if:\s*github\.ref\s*==\s*'refs\/heads\/staging\/ios-shell-ci'/);
  assert.match(iosCi, /set \+e[\s\S]*TEST_EXIT=\$\{PIPESTATUS\[0\]\}[\s\S]*simctl io.*screenshot/);
});

test('R2-02: Android Debug loopback network security config & zero silent fallback to production URL', () => {
  const nsc = read('ci-isolated/mobile-android/src/debug/res/xml/network_security_config.xml');
  const dbgManifest = read('ci-isolated/mobile-android/src/debug/AndroidManifest.xml');
  const main = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/MainActivity.kt');
  assert.match(nsc, /cleartextTrafficPermitted="false"/);
  assert.match(nsc, /<domain includeSubdomains="false">127\.0\.0\.1<\/domain>/);
  assert.match(dbgManifest, /@xml\/network_security_config/);
  assert.match(main, /shouldInterceptRequest[\s\S]*!isLoopbackUrl/);
  assert.match(main, /Missing EXTRA_TEST_URL loopback fixture/);
});

test('R2-03: Android AND-03 per-request unique requestCode binding eliminates late-result race', () => {
  const chrome = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/BrowserChrome.kt');
  const raceTest = read('ci-isolated/mobile-android/src/test/java/io/github/chatter/shell/BrowserChromePickerRaceTest.kt');
  const main = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/MainActivity.kt');
  assert.match(chrome, /class PickerRequestRouter/);
  assert.match(chrome, /PICK_BASE = 21000/);
  assert.match(chrome, /codeToToken\[code\] = session\.token/);
  assert.match(main, /code in BrowserChrome\.PICK_BASE\.\.BrowserChrome\.PICK_MAX/);
  assert.match(raceTest, /lateResultFromOldRequestCodeCannotConsumeNewCallback/);
});

test('R2-04: Android AND-02 account-scoped PendingIntent, lockscreen visibility, web_ready & open_conv_ack', () => {
  const main = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/MainActivity.kt');
  const bridge = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/ChatterBridge.kt');
  assert.match(main, /val notifKey = "\$accountHash\|\$convId"\.hashCode\(\)/);
  assert.match(main, /EXTRA_OPEN_ACCOUNT/);
  assert.match(main, /Notification\.VISIBILITY_SECRET/);
  assert.match(main, /Notification\.VISIBILITY_PRIVATE/);
  assert.match(main, /if \(!webReadyConfirmed\) return/);
  assert.match(bridge, /"web_ready"/);
  assert.match(bridge, /"open_conv_ack"/);
});

test('R2-05: Android Emulator test proves fixture load, natural reveal without clearConcealImmediate, and real pressBack', () => {
  const emu = read('ci-isolated/mobile-android/src/androidTest/java/io/github/chatter/shell/ChatterShellEmulatorTest.kt');
  assert.match(emu, /waitForWebReady/);
  assert.match(emu, /device\.pressBack\(\)/);
  assert.doesNotMatch(emu, /act\.clearConcealImmediate\(\)/);
});

test('R2-06: iOS Debug blocks production fallback, includes XCUITest, and never fakes unimplemented ok=true', () => {
  const app = read('ci-isolated/mobile-ios/ChatterShell/ChatterApp.swift');
  const wv = read('ci-isolated/mobile-ios/ChatterShell/ChatterWebView.swift');
  const uiTest = read('ci-isolated/mobile-ios/ChatterShellUITests/ChatterShellUITests.swift');
  const yml = read('ci-isolated/mobile-ios/project.yml');
  assert.match(app, /Missing CHATTER_TEST_URL loopback fixture/);
  assert.match(wv, /ios_native_action_not_implemented/);
  assert.match(uiTest, /IOS_BRIDGE_READY/);
  assert.match(yml, /ChatterShellUITests:/);
  assert.match(yml, /NSAllowsLocalNetworking: YES/);
});

test('R2-07: Real RC2 web-candidate integration — blur toggle sends 2nd bridge msg, real closeMenu/backFromChat, account-checked open_conv', async () => {
  const html = read('ci-isolated/web-candidate/index.html');
  const appJs = read('ci-isolated/web-candidate/app.js');
  const bridgeJs = read('ci-isolated/web-candidate/chatter-native-bridge.js');

  assert.match(html, /<script src="chatter-native-bridge\.js(\?v=[0-9a-z]+)?"><\/script>/);
  assert.match(appJs, /window\.__chatterNativeApi\.syncBlurToNative\(on\)/);
  assert.match(appJs, /window\.__chatterNativeApi\.setManualVeil\(!!on\)/);
  assert.match(appJs, /window\.__chatterNativeApi\.clearAccountNotifications/);
  assert.match(appJs, /window\.__chatterOpenConvById\s*=/);

  const posted = [];
  const makeEl = (id, active = false) => {
    const cls = new Set(active ? ['active'] : []);
    return {
      id,
      classList: { contains: (c) => cls.has(c), remove: (c) => cls.delete(c), add: (c) => cls.add(c) }
    };
  };
  const bodyCls = new Set(['chat-open']);
  const menu = makeEl('msg-menu', true);
  const backdrop = makeEl('msg-menu-backdrop', true);
  const els = { 'msg-menu': menu, 'msg-menu-backdrop': backdrop };

  const bridgeObj = {
    onmessage: null,
    postMessage(raw) { posted.push(JSON.parse(raw)); }
  };

  let openedChat = null;
  const sandbox = {
    window: {
      chatterNativeBridge: bridgeObj,
      closeMenu() { backdrop.classList.remove('active'); menu.classList.remove('active'); },
      backFromChat() { bodyCls.delete('chat-open'); },
      __chatterOpenConvById(convId, expectedAcct) {
        if (expectedAcct && expectedAcct !== 'acct_alice') return false;
        openedChat = convId;
        return true;
      }
    },
    document: {
      readyState: 'complete',
      body: { classList: { contains: (c) => bodyCls.has(c) } },
      getElementById: (id) => els[id] || null
    },
    localStorage: { getItem: () => 'false' },
    setTimeout,
    clearTimeout
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(bridgeJs, sandbox);

  // Initial boot sends sync_privacy_blur(false) + web_ready
  assert.equal(posted[0].type, 'sync_privacy_blur');
  assert.equal(posted[0].enabled, false);
  assert.equal(posted[1].type, 'web_ready');

  // Subsequent toggle MUST send a 2nd sync_privacy_blur(true)
  sandbox.window.__chatterNativeApi.syncBlurToNative(true);
  const blurMsgs = posted.filter((m) => m.type === 'sync_privacy_blur');
  assert.equal(blurMsgs.length, 2);
  assert.equal(blurMsgs[1].enabled, true);

  // Real RC2 back chain: closes BOTH menu AND backdrop, then closes body.chat-open
  assert.equal(sandbox.window.__chatterHandleNativeBack(), true);
  assert.equal(menu.classList.contains('active'), false);
  assert.equal(backdrop.classList.contains('active'), false);
  assert.equal(sandbox.window.__chatterHandleNativeBack(), true);
  assert.equal(bodyCls.has('chat-open'), false);
  assert.equal(sandbox.window.__chatterHandleNativeBack(), false);

  // Account mismatch open_conv MUST NOT open or ack; matching account opens & acks
  bridgeObj.onmessage({ data: JSON.stringify({ type: 'open_conv', convId: 'conv_99', accountHash: 'acct_bob' }) });
  assert.equal(openedChat, null);
  assert.equal(posted.filter((m) => m.type === 'open_conv_ack').length, 0);

  bridgeObj.onmessage({ data: JSON.stringify({ type: 'open_conv', convId: 'conv_99', accountHash: 'acct_alice' }) });
  assert.equal(openedChat, 'conv_99');
  assert.equal(posted.filter((m) => m.type === 'open_conv_ack').length, 1);
});

test('R2-08: iOS bridge honestly rejects unimplemented actions instead of faking ok=true', async () => {
  const bridgeJs = read('ci-isolated/web-candidate/chatter-native-bridge.js');
  const sandbox = {
    window: {
      webkit: { messageHandlers: { chatterNative: { postMessage() {} } } }
    },
    document: { readyState: 'complete', getElementById: () => null },
    localStorage: { getItem: () => 'false' },
    setTimeout,
    clearTimeout
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(bridgeJs, sandbox);

  const res = await sandbox.window.__chatterNativeApi.getNotificationState();
  assert.equal(res.ok, false);
  assert.equal(res.supported, false);
  assert.equal(res.reason, 'ios_native_action_not_implemented');
});
