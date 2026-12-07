from pathlib import Path
import re,sys
# Apply only to separate candidate copy. Do not edit frozen RC2 or production.
p=Path(sys.argv[1]); h=p/'index.html'; a=p/'app.js'
s=h.read_text(); js=a.read_text()
matches=list(re.finditer(r'^[ \t]*<div id="notify-box"[^\n]*</div>\n',s,re.M))
assert len(matches)==1
m=matches[0]; panel=m.group().strip(); s=s[:m.start()]+s[m.end():]
row='<button id="btn-notify" type="button">消息通知：关</button>'
assert s.count(row)==1
s=s.replace(row,row.replace('type="button"','type="button" aria-controls="notify-box" aria-expanded="false"')+'\n              '+panel.replace('margin:0 0 12px','margin:0;padding:12px 14px;border-bottom:1px solid var(--line)'))
s=s.replace('.me-box .btns.me-grid button','.me-box .btns.me-grid > button')
old="$('btn-notify').onclick = () => { const b = $('notify-box'); if (b.style.display === 'block') { b.style.display = 'none'; return; } b.style.display = 'block'; paintPush(); if (S.v8 !== true) checkSchema(true).then(paintPush); };"
new="""$('btn-notify').onclick = () => {
    const b = $('notify-box'), trigger = $('btn-notify');
    const open = b.style.display !== 'block';
    b.style.display = open ? 'block' : 'none';
    trigger.setAttribute('aria-expanded', String(open));
    if (!open) return;
    paintPush();
    if (S.v8 !== true) checkSchema(true).then(paintPush);
    requestAnimationFrame(() => {
      if (b.style.display === 'block') trigger.scrollIntoView({block:'start', inline:'nearest', behavior:'auto'});
    });
  };"""
assert js.count(old)==1
js=js.replace(old,new).replace("'.me-grid button'","'.me-grid > button'")
h.write_text(s); a.write_text(js)
