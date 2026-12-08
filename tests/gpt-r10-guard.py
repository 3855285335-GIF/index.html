from pathlib import Path
from playwright.sync_api import sync_playwright
s=Path('ci-isolated/web-candidate/app.js').read_text(); a=s[s.index('/* 顶部导航（统一 history.state 状态机'):s.index("setInterval(() => { try { if (!document.hidden && $('tab-me')")]; g=s[s.index('const needGuard = isStandaloneApp()'):s.index('// WebKit 能交给网页处理的左侧手势')]; b=s[s.index("window.addEventListener('popstate', (e) => {"):s.index("const box = $('chat-messages');",s.index("window.addEventListener('popstate', (e) => {"))];
html='''<style>main{height:300px;overflow:auto;overflow-anchor:none}.tab-panel{display:none;height:2000px}.tab-panel.active{display:block}</style><main>'''+''.join(f'<div id="tab-{t}" class="tab-panel {"active" if t=="convs" else ""}">{t}</div>' for t in ['convs','me','contacts','moments','apps'])+'''</main><nav class="app-nav"><button data-tab="convs"></button><button data-tab="me"></button><button data-tab="contacts"></button></nav>'''+''.join(f'<button id="{i}"></button>' for i in ['btn-top-moments','mo-back-convs','btn-me-tools','ap-back-me','priv-veil','form-sheet'])
pre='''const $=id=>document.getElementById(id); const S={uid:sessionStorage.getItem("fixtureUid")||"A",conv:null,call:null}; const peekUid=()=>S.uid;const GC={on:false}; const VPV={busy:false};const P3Listen={minimize(){}};let navPanel=null,lastChat=null,_moSeenT=0; const isStandaloneApp=()=>location.pathname.endsWith('/pwa.html'); const probeAccountService=()=>{},renderEnv=()=>{},grpInvitesLoad=()=>{},renderApps=()=>{},momentNotifyCheck=()=>{},paintMomentsHead=()=>{},applyMomentCover=()=>{},loadMyCover=()=>{},momentsLoad=()=>{},markMomentsSeen=()=>{},logErr=()=>{};'''
with sync_playwright() as p:
 browser=p.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox','--disable-dev-shm-usage'],timeout=7000)
 for case in ('mid_switch',):
  page=browser.new_page(viewport={'width':390,'height':844}); page.on('pageerror',lambda e:print('PAGE ERROR',e));
  script=pre.replace("location.pathname.endsWith('/pwa.html')",str(case.startswith('pwa')).lower())
  if not case.startswith('pwa'): script="Object.defineProperty(document,'referrer',{value:'https://example.com/'});"+script
  page.set_content(html+'<script>'+"const mem=new Map();Object.defineProperty(window,'sessionStorage',{value:{getItem:k=>mem.get(k)||null,setItem:(k,v)=>mem.set(k,v)}});"+script+a+g+b+'</script>')
  def snap():return page.evaluate('({tab:currentTabName,scroll:document.querySelector("main").scrollTop,state:history.state,len:history.length,id:navCurrentId,idx:navCurrentIdx,rev:navRevertPending})')
  def go(dir):page.evaluate(f'history.{dir}()');page.wait_for_timeout(220)
  def op(t):page.evaluate('(t)=>window.__chOpenTab(t)',t)
  def scroll(n):page.locator('main').evaluate('(e,n)=>e.scrollTop=n',n)
  def veil(on):page.locator('#priv-veil').evaluate('(e,on)=>e.classList.toggle("on",on)',on)
  if case=='normal':op('me');scroll(500);op('moments');go('back');print(case,'back',snap());go('forward');print(case,'forward',snap())
  elif case=='guard':op('me');op('moments');go('back');veil(True);go('back');veil(False);go('forward');print(case,snap())
  elif case=='account':op('me');op('apps');scroll(300);page.evaluate('window.__chatterClearNavHistory()');go('back');print(case,snap(),page.evaluate('Array.from(NAV_SCROLL.values())'))
  elif case=='reload':op('me');scroll(500);op('apps');page.reload();go('back');print(case,'back',snap());go('forward');print(case,'forward',snap())
  elif case=='reload_current_scroll':op('me');scroll(500);page.reload();print(case,snap())
  elif case=='pwa':go('back');print(case,snap())
  elif case=='pwa_reload':op('me');op('apps');page.reload();go('back');print(case,'back',snap());go('forward');print(case,'forward',snap())
  elif case=='pwa_account_guard':page.evaluate('window.__chatterClearNavHistory()');go('back');print(case,snap())
  elif case=='pwa_guard_forward':op('me');go('back');veil(True);go('back');veil(False);go('forward');print(case,snap())
  elif case=='stale_reload':op('me');op('apps');page.evaluate('window.__chatterClearNavHistory()');go('back');print(case,'before reload',snap());page.reload();print(case,'after reload',snap())
  elif case=='duplicate':
   op('me');op('apps');page.evaluate('S.uid="B";sessionStorage.setItem("fixtureUid","B");window.__chatterClearNavHistory()'); print('new',snap());go('back');print('scrub1',snap());go('back');print('scrub2',snap());scroll(300);go('forward');print('duplicate-scroll',snap())
  elif case=='mid_switch':
   op('me');op('moments');go('back');page.evaluate('S.uid="B";window.__chatterClearNavHistory()'); print('center',snap());veil(True);go('forward');print('guard-first-visit',snap()); assert snap()['state']['idx'] == snap()['idx'] and snap()['state']['gen'] == page.evaluate('navSessionGen'), 'guard must restore current physical slot on first visit to stale slot';veil(False);go('forward');print('physical-forward',snap());go('back');print('back-center',snap());veil(True);go('forward');print('guarded-forward',snap());veil(False)
  elif case=='pwa_stale_guard':
   op('me');op('apps');page.evaluate('S.uid="B";window.__chatterClearNavHistory()');go('back');go('back');veil(True);go('back');veil(False);print('stale-root',snap());go('forward');print('stale-root forward',snap())
  page.close()
 browser.close()
