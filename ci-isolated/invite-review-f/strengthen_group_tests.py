#!/usr/bin/env python3
"""CI-only correction of r4 original test fixture; do not edit migration SQL."""
from pathlib import Path
import re
p=Path('03b_pg_concurrency_tests.mjs')
s=p.read_text()
old="SELECT $1, 'fill_' || $1::text"
assert s.count(old)==1
s=s.replace(old,"SELECT $1::uuid, 'fill_' || $1::uuid::text")
# Track backend PIDs for real overlap, not just Promise.all timing.
old="async function callAs(user, sql, params = []) {"
assert s.count(old)==1
s=s.replace(old,"let activeRace = null;\nasync function callAs(user, sql, params = []) {")
old="    const res = await client.query(sql, params);"
assert s.count(old)==1
s=s.replace(old,"    if(activeRace) activeRace.push((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);\n"+old)
anchor="async function run() {"
assert s.count(anchor)==1
s=s.replace(anchor,'''async function raceGroup(gid, operations, label) {
  const guard=await pool.connect();
  let pending=[];
  try {
    await guard.query('BEGIN');
    await guard.query('SELECT id FROM public.chat_groups WHERE id=$1 FOR UPDATE',[gid]);
    activeRace=[];
    pending=operations.map(op=>op());
    let blocked=false;
    for(let i=0;i<200;i++){
      if(activeRace.length===2){
        const flags=await Promise.all(activeRace.map(pid=>pool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS b',[pid])));
        if(flags.every(x=>x.rows[0].b)){blocked=true;break;}
      }
      await new Promise(r=>setTimeout(r,25));
    }
    assert.equal(blocked,true,label+': both transactions must actually wait for group lock');
    await guard.query('COMMIT');
    const out=await Promise.all(pending);
    console.log('DETERMINISTIC GROUP',label,JSON.stringify(out.map(x=>({ok:x.ok,r:x.row?.r,code:x.code,message:x.message}))));
    return out;
  }finally{
    await guard.query('ROLLBACK').catch(()=>{});
    await Promise.allSettled(pending);
    activeRace=null;
    guard.release();
  }
}
function outcome(x) {
  if(!x.ok){
    assert.equal(x.code,'P0001');
    assert.equal(x.message,'group_full');
    return 'full';
  }
  const r=x.row?.r;
  assert.ok(r);
  if(r.ok===false){assert.equal(r.code,'group_full');return 'full';}
  assert.equal(r.ok,true);
  return 'success';
}
async function checkUses(id,expected){
  assert.ok(id);
  const rows=(await pool.query('SELECT uses_count,pending_count FROM chatter_invite_internal.invite_tokens WHERE id=$1',[id])).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].uses_count,expected);assert.equal(rows[0].pending_count,0);
}
'''+anchor)
# Restrict transformation to the six new group tests, preserving all original assertions.
prefix,tail=s.split("  // ---- SCENARIO 5A..5F:",1)
for name in "ABCDEF":
    pattern=r"  await Promise\.all\(\[\n(.*?)\n  \]\);\n  await assertGroupAt100WithMatchingConvs\(g"+name+r", ('[^']+')\);"
    m=re.search(pattern,tail,re.S)
    assert m, name
    # Each statement in this specific supplied fixture is on a single line.
    calls=m.group(1).splitlines()
    assert len(calls)==2 and all('callAs(' in x for x in calls)
    arr='\n'.join('    ()=>'+x.strip() for x in calls)
    label=m.group(2)
    expected="['success','success']" if name=="F" else "['full','success']"
    replacement=f"  const out{name}=await raceGroup(g{name}, [\n{arr}\n  ], {label});\n  assert.deepEqual(out{name}.map(outcome).sort(),{expected});\n  await assertGroupAt100WithMatchingConvs(g{name}, {label});"
    if name in "ABCF":
        replacement+=f"\n  await checkUses(inv{name}.r.id,out{name}[0].row?.r?.status==='accepted'?1:0);"
    if name in "BCD":
        ids=f"[legGi{name}]" if name!="D" else "[legGiD1,legGiD2]"
        replacement+=f"\n  const st{name}=(await pool.query('SELECT status FROM public.group_invites WHERE id=ANY($1::uuid[]) ORDER BY id',[{ids}])).rows;\n"
        if name=="D":replacement+=f"  assert.deepEqual(st{name}.map(x=>x.status).sort(),['accepted','waiting']);"
        else:replacement+=f"  assert.equal(st{name}.length,1);assert.equal(st{name}[0].status,out{name}[1].ok?'accepted':'"+("pending" if name=="B" else "waiting")+"');"
    tail=tail[:m.start()]+replacement+tail[m.end():]
# The original test permits host names only; this workflow independently pins exact URL.
Path('03b_review_group.mjs').write_text(prefix+"  // ---- SCENARIO 5A..5F:"+tail)
