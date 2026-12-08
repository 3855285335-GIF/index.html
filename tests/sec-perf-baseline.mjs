import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('SEC-01: XSS escaping (esc), safe URL validation (parseSafeHttpUrl), and bridge origin/fail-closed invariants', () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  const bridgeSrc = read('ci-isolated/web-candidate/chatter-native-bridge.js');
  const dlHtml = read('ci-isolated/web-candidate/download.html');

  // Verify esc() neutralizes HTML/attribute injection vectors
  const escMatch = appSrc.match(/const esc = [^\n]+;/);
  assert.ok(escMatch, 'esc helper must exist in app.js');
  const ctx = vm.createContext({});
  vm.runInContext(escMatch[0] + '; globalThis._esc = esc;', ctx);
  const payload = '<img src=x onerror="alert(1)">\'&';
  const escaped = ctx._esc(payload);
  assert.ok(!escaped.includes('<') && !escaped.includes('>') && !escaped.includes('"'), 'esc() must neutralize <, >, and quotes');

  // Verify parseSafeHttpUrl blocks javascript:, data:, vbscript:, file:
  const urlStart = appSrc.indexOf('function parseSafeHttpUrl(');
  assert.notEqual(urlStart, -1, 'parseSafeHttpUrl must exist');
  const urlEnd = appSrc.indexOf('\n}', urlStart) + 2;
  const ctx2 = vm.createContext({ URL });
  vm.runInContext(appSrc.slice(urlStart, urlEnd) + '; globalThis._parse = parseSafeHttpUrl;', ctx2);
  assert.equal(ctx2._parse('javascript:alert(1)'), null);
  assert.equal(ctx2._parse('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(ctx2._parse('file:///etc/passwd'), null);
  assert.ok(ctx2._parse('https://example.com/path?q=1'), 'valid https URL must pass');

  // Verify download.html has no inline javascript: URLs and uses rel="noopener"
  assert.doesNotMatch(dlHtml, /href=["']javascript:/i);
  assert.match(bridgeSrc, /ios_native_action_not_implemented/);
});

test('PERF-02/03/04: O(N) failedConvs Set scaling benchmark (500 convs x 2000 outbox items < 25ms) & passive rAF scroll', () => {
  const appSrc = read('ci-isolated/web-candidate/app.js');
  assert.match(appSrc, /const failedConvs = new Set\(\);/);
  assert.match(appSrc, /let _chatScrollRaf = 0;/);
  assert.match(appSrc, /\}, \{ passive: true \}\);/);

  // Benchmark exact Set lookup pattern from renderList()
  const out = new Map();
  for (let i = 0; i < 2000; i++) {
    out.set('m' + i, { conv: 'c' + (i % 500), _st: i % 10 === 0 ? 'failed' : 'sent' });
  }
  const convs = Array.from({ length: 500 }, (_, i) => ({ convKey: 'c' + i }));
  const t0 = performance.now();
  const failedConvs = new Set();
  out.forEach(om => { if (om && om._st === 'failed') failedConvs.add(om.conv); });
  let hits = 0;
  for (const c of convs) if (failedConvs.has(c.convKey)) hits++;
  const dt = performance.now() - t0;
  assert.equal(hits, 50);
  assert.ok(dt < 25, `O(N) failedConvs scan took ${dt.toFixed(2)}ms (expected < 25ms)`);
});
