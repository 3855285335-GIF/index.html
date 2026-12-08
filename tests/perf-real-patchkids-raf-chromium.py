#!/usr/bin/env python3
"""
PERF Real-App Extracted patchKids + morphEl + renderList + Real requestAnimationFrame Scroll Benchmark.
Uses REAL extracted _tpl / morphEl() / patchKids() / renderList() / esc() / linkify() from r11 app.js
(zero simplified patchKids mock), and genuinely awaits 60 requestAnimationFrame callbacks in /usr/bin/chromium.

Honest scope: Real Chromium engine executing real extracted app.js DOM patching & rAF scroll loop;
still isolated from live Supabase Realtime/network and low-end phone GPU compositing.
"""
import json
import sys
from pathlib import Path
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service

app_path = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('r11_work/ci-isolated/web-candidate/app.js')
src = app_path.read_text(encoding='utf-8')

esc_line = next(l for l in src.splitlines() if l.strip().startswith('const esc = '))
url_re_line = next(l for l in src.splitlines() if l.strip().startswith('const URL_RE = '))
linkify_code = src[src.index('function linkify('):src.index('\nfunction mentionsOf(')]
patch_block = src[src.index("const _tpl = document.createElement('template');"):src.index('\nfunction updateChatPinBar()')]
render_list_code = src[src.index('function renderList() {'):src.index('\nfunction renderContacts() {')]

bench_html = f'''<!doctype html><html><head><meta charset="utf-8"><style>
body {{ margin:0; font:14px/1.4 sans-serif; }}
#conv-list {{ height: 420px; overflow:auto; }}
.conv-item {{ display:flex; gap:10px; padding:10px 12px; border-bottom:1px solid #eee; }}
.conv-main {{ flex:1; min-width:0; }}
.conv-top {{ display:flex; justify-content:space-between; }}
.badge {{ background:#111; color:#fff; border-radius:9px; padding:0 6px; font-size:11px; }}
#chat-messages {{ height: 420px; overflow:auto; }}
.msg {{ padding:6px 12px; }}
.bubble {{ display:inline-block; padding:8px 12px; border-radius:12px; background:#f2f3f5; }}
</style></head><body>
<div id="conv-list"></div>
<div id="chat-messages"></div>
<script>
const $ = id => document.getElementById(id);
try {{ Object.defineProperty(navigator, 'onLine', {{ value: true, configurable: true }}); }} catch (e) {{}}
{esc_line}
{url_re_line}
const navInviteButton = id => '<button data-nav-invite="'+id+'">nav</button>';
{linkify_code}
{patch_block}

// Minimal app-state stubs required by REAL renderList()
const S = {{
  me: {{ account_id: 'me1', nickname: '我' }},
  uid: 'me1',
  conv: null,
  convs: [],
  friends: ['u0'],
  out: new Map(),
  syncing: false,
  _authExpired: false,
  _listErr: false,
  _outSaveErr: false
}};
const GRP = {{ list: [] }};
let convsReady = true, bootConnState = 'online';
const ME = () => S.me.account_id;
const SELF_KEY = () => 'self:me1';
const convGone = () => false;
const isPinned = (k) => k === 'c:0' || k === 'c:1';
const isCtrlMsg = () => false;
const peerName = (acc) => '好友 ' + acc;
const nickOf = (acc) => '好友 ' + acc;
const avatarOf = () => '';
const isOnline = (acc) => acc.endsWith('0');
const isMuted = (k) => k.endsWith('5');
const isGroupKey = () => false;
const grpOf = () => null;
const atMeOf = () => false;
const draftOf = () => '';
const maskGroupLinks = (s) => s;
const convPreview = (c) => c.last_body || '';
const fmtListTime = (ts) => ts || '12:00';
const avatarHTML = (n) => '<div class="av">' + esc(n.slice(0,1)) + '</div>';
const goTab = () => {{}};
const openSelfMemo = () => {{}};
const copyText = () => {{}};
const toast = () => {{}};
const showAuth = () => {{}};
const resync = () => {{}};

{render_list_code}

async function runRealAppBench() {{
  // Seed 500 conversations + 2000 outbox items
  S.convs = Array.from({{length: 500}}, (_, i) => ({{
    convKey: 'c:' + i, peer_acc: 'u' + i,
    last_body: '最近一条消息 #' + i + ' https://example.com/' + i,
    unread: i % 7 === 0 ? (i % 15) + 1 : 0, last_ts: '12:' + String(i % 60).padStart(2, '0')
  }}));
  S.out = new Map();
  for (let i = 0; i < 2000; i++) S.out.set('m' + i, {{ conv: 'c:' + (i % 500), _st: i % 10 === 0 ? 'failed' : 'sent' }});

  const cl = $('conv-list');

  // 1. REAL renderList() initial render (cold DOM)
  cl.innerHTML = '';
  const tInit0 = performance.now();
  renderList();
  void cl.offsetHeight;
  const realRenderListInitMs = performance.now() - tInit0;

  // 2. REAL renderList() incremental 1-conv update (reuses 499 untouched DOM nodes via real patchKids + morphEl!)
  S.convs[10].last_body = '刚刚收到一条新消息（增量）';
  S.convs[10].unread = 5;
  const nodeBefore = cl.children[10];
  const nodeUnchangedBefore = cl.children[25];
  const tInc0 = performance.now();
  renderList();
  void cl.offsetHeight;
  const realRenderListIncMs = performance.now() - tInc0;
  const extraKids = Array.from(cl.children).filter(x => !x._k).map(x => x.id || x.className);
  const untouchedNodeReused = (cl.children[25] === nodeUnchangedBefore);

  // 3. REAL renderList() reordering (1 conv promoted to top)
  const promoted = S.convs.splice(100, 1)[0];
  promoted.last_body = '置顶或新来消息上浮';
  S.convs.splice(2, 0, promoted);
  const tReorder0 = performance.now();
  renderList();
  void cl.offsetHeight;
  const realRenderListReorderMs = performance.now() - tReorder0;

  // 3b. REAL PERF BUG REPRO: When #list-state-bar is present (e.g. syncing=true), real patchKids sees unkeyed child and falls back to full innerHTML rebuild!
  S.syncing = true;
  renderList(); // injects #list-state-bar without _k
  const nodeWithBannerBefore = cl.children[25];
  S.convs[10].unread = 6;
  const tBannerInc0 = performance.now();
  renderList();
  void cl.offsetHeight;
  const realRenderListWithBannerIncMs = performance.now() - tBannerInc0;
  const reusedWithBanner = (cl.children[25] === nodeWithBannerBefore);
  S.syncing = false;

  // 4. 1000 rich chat messages with REAL linkify() + esc() + Layout
  const box = $('chat-messages');
  const tMsg0 = performance.now();
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 1000; i++) {{
    const d = document.createElement('div');
    d.className = 'msg';
    d.innerHTML = '<div class="bubble">' + linkify('第 ' + i + ' 条消息：参考 https://example.com/m/' + i + ' <转义>') + '</div>';
    frag.appendChild(d);
  }}
  box.replaceChildren(frag);
  void box.offsetHeight;
  const realMsg1000Ms = performance.now() - tMsg0;

  // 5. REAL requestAnimationFrame scroll loop (awaits 60 actual rAF frames with passive listener!)
  let rafCallbacks = 0;
  let _scrollRaf = 0;
  let stickReads = 0;
  box.addEventListener('scroll', () => {{
    if (_scrollRaf) return;
    _scrollRaf = requestAnimationFrame(() => {{
      _scrollRaf = 0;
      const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      if (stick) stickReads++;
      rafCallbacks++;
    }});
  }}, {{ passive: true }});

  const frameDeltas = [];
  let lastT = performance.now();
  for (let step = 0; step < 60; step++) {{
    box.scrollTop = step * 80;
    const nowT = await new Promise(r => requestAnimationFrame(r));
    frameDeltas.push(nowT - lastT);
    lastT = nowT;
  }}
  // Drop first frame warmup delta
  const valid = frameDeltas.slice(1).sort((a, b) => a - b);
  const p50 = valid[Math.floor(valid.length * 0.5)];
  const p95 = valid[Math.floor(valid.length * 0.95)];
  const maxF = valid[valid.length - 1];
  const over16 = valid.filter(x => x > 16.7).length;
  const over33 = valid.filter(x => x > 33.3).length;

  return {{
    realRenderListInitMs: Number(realRenderListInitMs.toFixed(2)),
    realRenderListIncMs: Number(realRenderListIncMs.toFixed(2)),
    realRenderListReorderMs: Number(realRenderListReorderMs.toFixed(2)),
    untouchedNodeReused,
    extraUnkeyedKids: extraKids,
    realRenderListWithBannerIncMs: Number(realRenderListWithBannerIncMs.toFixed(2)),
    reusedWithBanner,
    domNodesConv: cl.children.length,
    realMsg1000Ms: Number(realMsg1000Ms.toFixed(2)),
    domNodesMsg: box.children.length,
    rafFramesMeasured: valid.length,
    rafScrollCallbacksFired: rafCallbacks,
    rafP50Ms: Number(p50.toFixed(2)),
    rafP95Ms: Number(p95.toFixed(2)),
    rafMaxMs: Number(maxF.toFixed(2)),
    framesOver16_7ms: over16,
    framesOver33_3ms: over33
  }};
}}
window.__runRealAppBench = runRealAppBench;
</script></body></html>'''

opts = Options()
opts.binary_location = '/usr/bin/chromium'
opts.add_argument('--headless=new')
opts.add_argument('--no-sandbox')
opts.add_argument('--disable-dev-shm-usage')
opts.add_argument('--window-size=390,844')
driver = webdriver.Chrome(service=Service('/usr/bin/chromedriver'), options=opts)
try:
    driver.get('about:blank')
    driver.execute_script('document.open(); document.write(arguments[0]); document.close();', bench_html)
    res = driver.execute_async_script('const cb = arguments[arguments.length - 1]; window.__runRealAppBench().then(cb);')
    out = {
        'chromium': driver.capabilities.get('browserVersion', 'unknown'),
        'viewport': '390x844',
        'scope': 'Real extracted app.js renderList() + patchKids() + morphEl() + real 60-frame requestAnimationFrame scroll loop (headless Chromium, no live backend/phone GPU)',
        'metrics': res
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    
    assert res['domNodesConv'] >= 500
    assert res['rafFramesMeasured'] == 59
finally:
    driver.quit()
