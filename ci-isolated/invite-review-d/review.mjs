import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import pg from 'pg';
const url='postgres://postgres:isolated_test_password@127.0.0.1:5432/chatter_review';
assert.equal(process.env.CHATTER_TEST_DB_CONFIRMED,'local_isolated');
assert.equal(process.env.TEST_DB_URL,url);
const pool=new pg.Pool({connectionString:url,max:5,statement_timeout:15000});
const alice={uid:'11111111-1111-1111-1111-111111111111',sid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'};
const bob={uid:'22222222-2222-2222-2222-222222222222',sid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'};
async function actor(c,u){
  await c.query('SET LOCAL ROLE authenticated');
  await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",[u.uid,JSON.stringify({sub:u.uid,session_id:u.sid})]);
}
async function call(u,sql,args=[]){
  const c=await pool.connect();
  try{await c.query('BEGIN');await actor(c,u);const r=await c.query(sql,args);await c.query('COMMIT');return r.rows[0];}
  catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
let failures=0;
try {
  assert.equal((await pool.query('select current_database() as db')).rows[0].db,'chatter_review');
  // Test missing required helpers in one transaction; always roll back schema changes.
  const c=await pool.connect();
  try{
    await c.query('BEGIN');
    await c.query('ALTER FUNCTION public.session_alive() RENAME TO review_session_alive');
    await c.query('ALTER FUNCTION public.my_acc() RENAME TO review_my_acc');
    await actor(c,{...alice,sid:'99999999-9999-4999-8999-999999999999'});
    const r=(await c.query("SELECT public.invite_create('friend_single',NULL,'synthetic review',24,1) AS r")).rows[0].r;
    console.log('REVIEW missing session helpers result:',JSON.stringify({ok:r.ok,code:r.code}));
    if(r.ok===true){console.error('FAIL: missing mandatory auth helpers accepted an invalid session');failures++;}
    else assert.equal(r.ok,false);
  }finally{await c.query('ROLLBACK');c.release();}
  // Force revoke to take its pending-request snapshot BEFORE concurrent invite acceptance.
  const inv=(await call(alice,"SELECT public.invite_create('friend_multi',NULL,'synthetic revoke race',24,1) AS r")).r;
  assert.equal(inv.ok,true);
  const a=await pool.connect(),b=await pool.connect();
  let revokePromise;
  try{
    await a.query('BEGIN');
    await a.query('SELECT id FROM chatter_invite_internal.invite_tokens WHERE id=$1 FOR UPDATE',[inv.id]);
    await b.query('BEGIN'); await actor(b,alice);
    const bpid=(await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    revokePromise=b.query('SELECT public.invite_revoke($1) AS r',[inv.id]);
    // Ensure revoke actually blocks at token lock; no guessed sleeps.
    let blocked=false;
    for(let i=0;i<100;i++){
      const r=await pool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked',[bpid]);
      if(r.rows[0].blocked){blocked=true;break;}
      await new Promise(r=>setTimeout(r,25));
    }
    assert.ok(blocked,'revoke failed to reach token lock');
    await actor(a,bob);
    const red=(await a.query('SELECT public.invite_accept($1,NULL) AS r',[inv.token])).rows[0].r;
    assert.equal(red.ok,true);assert.equal(red.status,'pending_approval');assert.ok(red.request_id);
    await a.query('COMMIT');
    const rev=(await revokePromise).rows[0].r;
    assert.equal(rev.ok,true);await b.query('COMMIT');
    const state=(await pool.query('SELECT f.status AS req,r.status AS red,t.pending_count FROM public.friend_requests f JOIN chatter_invite_internal.invite_redemptions r ON r.linked_request_id=f.id JOIN chatter_invite_internal.invite_tokens t ON t.id=r.token_id WHERE f.id=$1',[red.request_id])).rows[0];
    assert.ok(state);console.log('REVIEW revoke/accept race:',JSON.stringify(state));
    if(state.req!=='declined'){failures++;console.error('FAIL: revoked invitation left a pending legacy request');}
    await pool.query(readFileSync('02_rollback_safe_invite.sql','utf8'));
    const after=(await pool.query('SELECT status FROM public.friend_requests WHERE id=$1',[red.request_id])).rows[0];
    console.log('REVIEW after rollback:',JSON.stringify(after));
    if(after?.status==='pending'){
      await call(alice,'SELECT public.accept_friend_request($1::text)',[red.request_id]);
      const count=(await pool.query("SELECT count(*)::int AS n FROM public.friendships WHERE (owner_acc,friend_acc) IN (('acc_alice','acc_bob'),('acc_bob','acc_alice'))")).rows[0].n;
      console.log('REVIEW legacy approval after rollback, friendship rows:',count);
      if(count>0){failures++;console.error('FAIL: revoked request became approvable after rollback');}
    }
  }finally{
    await a.query('ROLLBACK').catch(()=>{});await b.query('ROLLBACK').catch(()=>{});
    if(revokePromise)await revokePromise.catch(()=>{});
    a.release();b.release();
  }
} finally {await pool.end();}
console.log('REVIEW failures:',failures);
if(failures)process.exitCode=1;
