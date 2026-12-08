#!/usr/bin/env python3
"""
Real Chromium (/usr/bin/chromium via Selenium) verification for NAV-R10-01 and navigation guard matrix.
Uses about:blank + document.write (exact equivalent of Playwright page.set_content used in gpt-r10-guard.py).
"""
import sys
import time
from pathlib import Path
from selenium import webdriver
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service

root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('.')
s = (root / 'ci-isolated/web-candidate/app.js').read_text(encoding='utf-8')

a = s[s.index('/* 顶部导航（统一 history.state 状态机'):s.index("setInterval(() => { try { if (!document.hidden && $('tab-me')")]
g = s[s.index('const needGuard = isStandaloneApp()'):s.index('// WebKit 能交给网页处理的左侧手势')]
b = s[s.index("window.addEventListener('popstate', (e) => {"):s.index("const box = $('chat-messages');", s.index("window.addEventListener('popstate', (e) => {"))]

html_base = (
    '<!doctype html><html><head><meta charset="utf-8">'
    '<style>main{height:300px;overflow:auto;overflow-anchor:none}.tab-panel{display:none;height:2000px}.tab-panel.active{display:block}</style>'
    '</head><body><main>'
    + ''.join(f'<div id="tab-{t}" class="tab-panel {"active" if t=="convs" else ""}">{t}</div>' for t in ['convs','me','contacts','moments','apps'])
    + '</main><nav class="app-nav"><button data-tab="convs"></button><button data-tab="me"></button><button data-tab="contacts"></button></nav>'
    + ''.join(f'<button id="{i}"></button>' for i in ['btn-top-moments','mo-back-convs','btn-me-tools','ap-back-me','priv-veil','form-sheet'])
    + '</body></html>'
)

def make_doc(standalone: bool):
    pre = (
        "const mem=new Map();"
        "Object.defineProperty(window,'sessionStorage',{value:{getItem:k=>mem.has(k)?mem.get(k):null,setItem:(k,v)=>mem.set(k,String(v)),removeItem:k=>mem.delete(k),clear:()=>mem.clear()},configurable:true});"
        + ("" if standalone else "Object.defineProperty(document,'referrer',{value:'https://example.com/',configurable:true});")
        + "window.__errs=[];window.addEventListener('error',e=>window.__errs.push(String(e.message||e)));"
        + "const $=id=>document.getElementById(id);"
        + "const S={uid:sessionStorage.getItem('fixtureUid')||'A',conv:null,call:null};"
        + "const peekUid=()=>S.uid;const GC={on:false};const VPV={busy:false};const P3Listen={minimize(){}};"
        + "let navPanel=null,lastChat=null,_moSeenT=0;"
        + f"const isStandaloneApp=()=>{'true' if standalone else 'false'};"
        + "const probeAccountService=()=>{},renderEnv=()=>{},grpInvitesLoad=()=>{},renderApps=()=>{},momentNotifyCheck=()=>{},paintMomentsHead=()=>{},applyMomentCover=()=>{},loadMyCover=()=>{},momentsLoad=()=>{},markMomentsSeen=()=>{},logErr=()=>{};"
    )
    tail = "\nwindow.__snap=()=>({tab:currentTabName,scroll:document.querySelector('main').scrollTop,state:history.state,len:history.length,id:navCurrentId,idx:navCurrentIdx,rev:navRevertPending,gen:navSessionGen});"
    code = (pre + '\n' + a + '\n' + g + '\n' + b + tail).replace('</script>', '<\\/script>')
    return html_base.replace('</body>', f'<script>{code}</script></body>')

opts = Options()
opts.binary_location = '/usr/bin/chromium'
opts.add_argument('--headless=new')
opts.add_argument('--no-sandbox')
opts.add_argument('--disable-dev-shm-usage')
opts.add_argument('--window-size=390,844')
driver = webdriver.Chrome(service=Service('/usr/bin/chromedriver'), options=opts)

failures = []

def run_case(name, standalone, fn):
    driver.get('about:blank')
    driver.execute_script('document.open(); document.write(arguments[0]); document.close();', make_doc(standalone))
    time.sleep(0.1)
    errs = driver.execute_script('return window.__errs')
    assert errs == [], f'JS errors: {errs}'
    def snap(): return driver.execute_script('return window.__snap()')
    def go(d): driver.execute_script(f'history.{d}()'); time.sleep(0.22)
    def op(t): driver.execute_script('window.__chOpenTab(arguments[0])', t)
    def scroll(n): driver.execute_script('document.querySelector("main").scrollTop = arguments[0]', n)
    def veil(on): driver.execute_script('document.getElementById("priv-veil").classList.toggle("on", arguments[0])', on)
    try:
        fn(snap, go, op, scroll, veil)
        print(f'PASS: {name}')
    except AssertionError as e:
        print(f'FAIL: {name} -> {e}')
        failures.append((name, str(e)))

try:
    # Exact GPT NAV-R10-01 mid_switch
    def case_mid_switch(snap, go, op, scroll, veil):
        op('me'); op('moments'); go('back')
        driver.execute_script('S.uid="B";window.__chatterClearNavHistory()')
        veil(True); go('forward')
        st = snap()
        assert st['state']['idx'] == st['idx'] and st['state']['gen'] == st['gen'], \
            f"guard must restore current physical slot on first visit to stale slot (state={st['state']} memIdx={st['idx']} memGen={st['gen']})"
        veil(False); go('forward')
        fwd = snap()
        assert fwd['tab'] == 'convs' and fwd['state']['gen'] == fwd['gen'] and fwd['state']['idx'] == 2, f"bad scrub forward: {fwd}"
        go('back')
        bk = snap()
        assert bk['state']['idx'] == 1, f"bad back center: {bk}"
        veil(True); go('forward')
        gf = snap()
        assert gf['state']['idx'] == 1 and gf['state']['gen'] == gf['gen'], f"bad guarded forward: {gf}"
        veil(False)

    # Exact GPT NAV-R10-01 mid_switch BACK to stale slot under priv-veil
    def case_mid_switch_back_guard(snap, go, op, scroll, veil):
        op('me'); op('moments'); go('back')
        driver.execute_script('S.uid="B";window.__chatterClearNavHistory()')
        veil(True); go('back')
        st = snap()
        assert st['state']['idx'] == st['idx'] and st['state']['gen'] == st['gen'], \
            f"guard must restore current physical slot on first back to stale slot (state={st['state']} memIdx={st['idx']} memGen={st['gen']})"
        veil(False)

    # Standalone (PWA) stale root guard under priv-veil
    def case_pwa_stale_guard(snap, go, op, scroll, veil):
        op('me'); op('apps')
        driver.execute_script('S.uid="B";window.__chatterClearNavHistory()')
        go('back'); go('back')
        veil(True); go('back')
        st = snap()
        assert st['state'] and st['state'].get('chNav') == 1 and st['state'].get('gen') == st['gen'], \
            f"standalone stale root guard must bounce back to chNav slot: {st}"
        veil(False); go('forward')
        fwd = snap()
        assert fwd['tab'] == 'convs' and fwd['state']['gen'] == fwd['gen'], f"forward after unlock failed: {fwd}"

    # Duplicate scrubbed slots unique ID & 300px scroll isolation
    def case_duplicate_scroll(snap, go, op, scroll, veil):
        op('me'); op('apps')
        driver.execute_script('S.uid="B";sessionStorage.setItem("fixtureUid","B");window.__chatterClearNavHistory()')
        s0 = snap(); go('back'); s1 = snap(); go('back'); s2 = snap()
        assert len({s0['id'], s1['id'], s2['id']}) == 3, f"IDs not unique: {s0['id']}, {s1['id']}, {s2['id']}"
        scroll(300); go('forward')
        s1_after = snap()
        assert s1_after['scroll'] == 0, f"300px scroll leaked: {s1_after}"

    # Normal navigation + 500px scroll restore
    def case_normal(snap, go, op, scroll, veil):
        op('me'); scroll(500); op('moments'); go('back')
        bk = snap()
        assert bk['tab'] == 'me' and bk['scroll'] == 500, f"expected me@500: {bk}"
        go('forward')
        fw = snap()
        assert fw['tab'] == 'moments', f"expected moments: {fw}"

    run_case('NAV-R10-01 mid_switch first-visit forward guard', False, case_mid_switch)
    run_case('NAV-R10-01 mid_switch first-visit back guard', False, case_mid_switch_back_guard)
    run_case('NAV-R10-01 pwa_stale_guard', True, case_pwa_stale_guard)
    run_case('NAV-R9-01 duplicate scrubbed slots scroll isolation', False, case_duplicate_scroll)
    run_case('NAV-R8 normal 500px scroll restore', False, case_normal)
finally:
    driver.quit()

if failures:
    print(f'FAILED {len(failures)} case(s)')
    sys.exit(1)
print('ALL 5 REAL CHROMIUM NAVIGATION CASES PASSED!')
