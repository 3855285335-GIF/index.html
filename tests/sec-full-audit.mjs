import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function extractFunc(src, sig) {
  const start = src.indexOf(sig);
  assert.notEqual(start, -1, `Function not found: ${sig}`);
  let depth = 0, inStr = null, escNext = false, started = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (escNext) { escNext = false; continue; }
    if (inStr) {
      if (ch === '\\') escNext = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${sig}`);
}

test('SEC-01 & SEC-02: Real esc(), linkify(), and mentionify() neutralize OWASP XSS & scheme injection payloads', () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  const escMatch = appSrc.match(/const esc = [^\n]+;/);
  const urlReMatch = appSrc.match(/const URL_RE = [^\n]+;/);
  assert.ok(escMatch && urlReMatch, 'esc and URL_RE must exist');

  const linkifyCode = appSrc.slice(appSrc.indexOf('function linkify('), appSrc.indexOf('\nfunction mentionsOf('));
  const mentionifyCode = extractFunc(appSrc, 'function mentionify(');

  const ctx = vm.createContext({
    navInviteButton: (id) => `<button data-nav-invite="${id}">nav</button>`
  });
  vm.runInContext([escMatch[0], urlReMatch[0], linkifyCode, mentionifyCode, 'globalThis._esc=esc; globalThis._linkify=linkify; globalThis._mentionify=mentionify;'].join('\n'), ctx);

  const xssPayloads = [
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(1)">',
    '<svg/onload=alert(1)>',
    '" onmouseover="alert(1)',
    "' onclick='alert(1)",
    'https://evil.com/"><script>alert(1)</script>',
    'javascript:alert(document.cookie)',
    'data:text/html,<script>alert(1)</script>'
  ];

  for (const p of xssPayloads) {
    const e = ctx._esc(p);
    assert.ok(!e.includes('<script') && !e.includes('<img') && !e.includes('<svg'), `esc() leaked tag for ${p}`);
    const l = ctx._linkify(p);
    assert.ok(!/<script|<img|<svg|<[^>]*\bon(?:error|load|mouseover|click)\s*=|href="javascript:|href="data:/i.test(l),
      `linkify() produced unsafe HTML for ${p}: ${l}`);
  }

  // Test mentionify with hostile mention name
  const hostileMention = ctx._mentionify('hi @<img src=x onerror=alert(1)> check https://example.com/a', [
    { acc: 'bad', name: '<img src=x onerror=alert(1)>' }
  ]);
  assert.ok(!/<img\b/i.test(hostileMention), `mentionify() leaked raw <img>: ${hostileMention}`);
  assert.ok(hostileMention.includes('rel="noopener noreferrer"'), 'linkify must enforce rel="noopener noreferrer"');
});

test('SEC-03: Real parseSafeHttpUrl() blocks javascript:, vbscript:, data:, file:, blob:, and mixed-case scheme smuggling', () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  const fnCode = extractFunc(appSrc, 'function parseSafeHttpUrl(');
  const ctx = vm.createContext({ URL });
  vm.runInContext(fnCode + '\nglobalThis._parse = parseSafeHttpUrl;', ctx);

  const blocked = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    '   javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    '//evil.example/protocol-relative'
  ];
  for (const u of blocked) {
    assert.equal(ctx._parse(u), null, `parseSafeHttpUrl must block: ${u}`);
  }
  assert.ok(ctx._parse('https://example.com/chat?id=1'), 'valid https URL must be allowed');
  assert.ok(ctx._parse('http://example.com/test'), 'valid http URL must be allowed');
});

test('SEC-04: Zero dangerous execution sinks (eval, new Function, document.write, wildcard postMessage) across web-candidate', () => {
  const webFiles = [
    'ci-isolated/web-candidate/app.js',
    'ci-isolated/web-candidate/chatter-native-bridge.js',
    'ci-isolated/web-candidate/music.js',
    'ci-isolated/web-candidate/search.js',
    'ci-isolated/web-candidate/navigation.js',
    'ci-isolated/web-candidate/sw.js',
    'ci-isolated/web-candidate/index.html',
    'ci-isolated/web-candidate/download.html',
    'ci-isolated/web-candidate/navigation.html'
  ];
  for (const rel of webFiles) {
    const src = read(rel);
    assert.doesNotMatch(src, /\beval\s*\(/, `${rel} must not call eval()`);
    assert.doesNotMatch(src, /\bnew\s+Function\s*\(/, `${rel} must not call new Function()`);
    assert.doesNotMatch(src, /\bdocument\.write\s*\(/, `${rel} must not call document.write()`);
    assert.doesNotMatch(src, /postMessage\([^)]*['"]\*['"]\s*\)/, `${rel} must not use wildcard postMessage targetOrigin`);
    assert.doesNotMatch(src, /href\s*=\s*['"]\s*javascript:/i, `${rel} must not contain href="javascript:"`);
  }
});

test('SEC-05 & SEC-06: Native bridge origin allowlist, fail-closed iOS rejection, and multi-account storage isolation', () => {
  const bridgeJs = read('ci-isolated/web-candidate/chatter-native-bridge.js');
  const androidBridge = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/ChatterBridge.kt');
  const androidSite = read('ci-isolated/mobile-android/src/main/java/io/github/chatter/shell/Site.kt');
  const iosPolicy = read('ci-isolated/mobile-ios/ChatterShell/ChatterSitePolicy.swift');
  const appSrc = read('ci-isolated/web-candidate/app.js');

  assert.match(bridgeJs, /ios_native_action_not_implemented/);
  assert.match(androidBridge, /isTrustedOrigin|trustedOrigin|Site\./);
  assert.match(androidSite, /fun trusted\(|Route\.INTERNAL/);
  assert.match(iosPolicy, /isAppOrigin|isTrusted|allowed/i);

  // Account-scoped keys & reset hooks
  assert.match(appSrc, /const pushKey = \(\) => ['"]ch2push:['"] \+ \(S\.uid \|\| ['"]['"]\)/);
  assert.match(appSrc, /const rmkKey = \(\) => ['"]ch2rmk:['"] \+ \(S\.uid \|\| ['"]['"]\)/);
  assert.match(appSrc, /const NAV_AUTH_KEY = ['"]ch2navAuth['"]/);
  assert.match(appSrc, /window\.__chatterClearNavHistory = function/);
  assert.match(appSrc, /function resetNativeNotifState\(\)/);
});

test('SEC-07 & SEC-08: Service Worker cache isolation (no auth/API caching, omit cross-origin credentials) & strict invite token regex', () => {
  const sw = read('ci-isolated/web-candidate/sw.js');
  const appSrc = read('ci-isolated/web-candidate/app.js');

  // SW must use credentials: 'omit' when caching cross-origin public media and must not cache auth headers
  assert.match(sw, /credentials:\s*'omit'/);
  assert.doesNotMatch(sw, /\/auth\/v1\/|\/rest\/v1\//, 'SW must not explicitly cache Supabase auth/rest API paths');
  assert.match(sw, /crypto\.subtle\.digest\(['"]SHA-256['"]/, 'SW must verify ch-manifest SHA-256 digests');

  // Strict 18-char hex group invite token validation
  assert.match(appSrc, /&k=\(\[0-9a-f\]\{18\}\)\/i/);
});
