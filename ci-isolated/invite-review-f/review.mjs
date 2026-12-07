import assert from 'node:assert/strict';
import pg from 'pg';
import {readFileSync} from 'node:fs';
const url='postgres://postgres:isolated_test_password@127.0.0.1:5432/chatter_review_e';
assert.equal(process.env.TEST_DB_URL,url);
assert.equal(process.env.CHATTER_TEST_DB_CONFIRMED,'local_isolated');
const pool=new pg.Pool({connectionString:url,max:8,statement_timeout:15000});
const user=(n)=>({uid:String(n).repeat(8)+'-'+String(n).repeat(4)+'-'+String(n).repeat(4)+'-'+String(n).repeat(4)+'-'+String(n).repeat(12),sid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa'+n});
async function actor(c,u){await c.query('SET LOCAL ROLE authenticated');await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",[u.uid,JSON.stringify({sub:u.uid,session_id:u.sid})]);}
async function call(u,sql,args=[]){const c=await pool.connect();try{await c.query('BEGIN');await actor(c,u);const r=await c.query(sql,args);await c.query('COMMIT');return r.rows[0]?.r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
async function blocked(pid){for(let i=0;i<160;i++){if((await pool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS b',[pid])).rows[0].b)return;await new Promise(r=>setTimeout(r,25));}throw Error('required lock wait not observed');}
let failures=0;
async function scenario(name,fn){try{await fn();console.log('PASS',name);}catch(e){failures++;console.error('FAIL',name,e);}}
try{
assert.equal((await pool.query('select current_database() as db')).rows[0].db,'chatter_review_e');
await scenario('two distinct new tokens compete for group slot 100',async()=>{
 const gid=(await pool.query("INSERT INTO public.chat_groups(name,join_approval) VALUES ('synthetic race',false) RETURNING id")).rows[0].id;
 await pool.query("INSERT INTO public.chat_group_members(group_id,account_id,role) VALUES($1,'acc_alice','owner')",[gid]);
 await pool.query("INSERT INTO public.chat_group_members(group_id,account_id,role) SELECT $1,'synthetic_'||g,'member' FROM generate_series(1,98) g",[gid]);
 const create=()=>call(user(1),"SELECT public.invite_create('group',$1,'group race',24,5) r",[gid]);
 const i=await create(),j=await create();assert.equal(i.ok,true);assert.equal(j.ok,true);assert.notEqual(i.id,j.id);
 const a=await pool.connect(),b=await pool.connect();let pa,pb;
 try{
   await a.query('BEGIN');await b.query('BEGIN');await actor(a,user(2));await actor(b,user(3));
   // Hold group row in another session to ensure both requests overlap.
   const guard=await pool.connect();
   try{
    await guard.query('BEGIN');await guard.query('SELECT id FROM public.chat_groups WHERE id=$1 FOR UPDATE',[gid]);
    const pida=(await a.query('SELECT pg_backend_pid() pid')).rows[0].pid,pidb=(await b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    pa=a.query('SELECT public.invite_accept($1,NULL) r',[i.token]).then(async r=>{await a.query('COMMIT');return r.rows[0].r;});
    pb=b.query('SELECT public.invite_accept($1,NULL) r',[j.token]).then(async r=>{await b.query('COMMIT');return r.rows[0].r;});
    await blocked(pida);await blocked(pidb);await guard.query('COMMIT');
   }finally{await guard.query('ROLLBACK').catch(()=>{});guard.release();}
   const results=await Promise.all([pa,pb]);const count=(await pool.query('SELECT count(*)::int n FROM public.chat_group_members WHERE group_id=$1',[gid])).rows[0].n;
   const uses=(await pool.query('SELECT sum(uses_count)::int n FROM chatter_invite_internal.invite_tokens WHERE id IN ($1,$2)',[i.id,j.id])).rows[0].n;
   console.log('GROUP RACE',JSON.stringify({results:results.map(x=>({ok:x.ok,status:x.status,code:x.code})),count,uses}));
   assert.equal(results.filter(x=>x.ok===true&&x.status==='accepted').length,1);assert.equal(results.filter(x=>x.code==='group_full').length,1);assert.equal(count,100);assert.equal(uses,1);
 }finally{if(pa||pb)await Promise.allSettled([pa,pb]);await a.query('ROLLBACK').catch(()=>{});await b.query('ROLLBACK').catch(()=>{});a.release();b.release();}
});
await scenario('repeatable-read group cap across two transactions',async()=>{
 const gid=(await pool.query("INSERT INTO public.chat_groups(name,join_approval) VALUES ('synthetic isolation',false) RETURNING id")).rows[0].id;
 await pool.query("INSERT INTO public.chat_group_members(group_id,account_id,role) VALUES($1,'acc_alice','owner')",[gid]);
 await pool.query("INSERT INTO public.chat_group_members(group_id,account_id,role) SELECT $1,'rr_'||g,'member' FROM generate_series(1,98) g",[gid]);
 const a=await pool.connect(),b=await pool.connect();
 try{
   for(const x of [a,b]){await x.query('BEGIN ISOLATION LEVEL REPEATABLE READ');assert.equal((await x.query('SELECT count(*)::int n FROM public.chat_group_members WHERE group_id=$1',[gid])).rows[0].n,99);}
   await a.query("INSERT INTO public.chat_group_members(group_id,account_id,role) VALUES($1,'acc_bob','member')",[gid]);
   const pid=(await b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
   const pending=b.query("INSERT INTO public.chat_group_members(group_id,account_id,role) VALUES($1,'acc_carol','member')",[gid]).then(()=>({ok:true}),e=>({ok:false,code:e.code,message:e.message}));
   await blocked(pid);await a.query('COMMIT');
   const res=await pending;
   if(res.ok)await b.query('COMMIT');else await b.query('ROLLBACK');
   const n=(await pool.query('SELECT count(*)::int n FROM public.chat_group_members WHERE group_id=$1',[gid])).rows[0].n;
   console.log('REPEATABLE READ CAP',JSON.stringify({res,n}));
   assert.equal(n,100);
 }finally{await a.query('ROLLBACK').catch(()=>{});await b.query('ROLLBACK').catch(()=>{});a.release();b.release();}
});
await scenario('revoke must not leave pending request if sweep encounters locked row',async()=>{
 const inv=await call(user(1),"SELECT public.invite_create('friend_multi',NULL,'locked sweep',24,1) r");assert.equal(inv.ok,true);
 // Test-only barrier: pause revocation after taking token lock, before scanning new requests.
 await pool.query("CREATE FUNCTION chatter_invite_internal.review_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN PERFORM pg_advisory_xact_lock(823710); END IF; RETURN NEW; END $$");
 await pool.query("CREATE TRIGGER review_barrier BEFORE UPDATE ON chatter_invite_internal.invite_tokens FOR EACH ROW EXECUTE FUNCTION chatter_invite_internal.review_barrier()");
 const a=await pool.connect(),b=await pool.connect(),c=await pool.connect();let rev;
 try{
   await c.query('SELECT pg_advisory_lock(823710)');
   await a.query('BEGIN');await a.query('SELECT id FROM chatter_invite_internal.invite_tokens WHERE id=$1 FOR UPDATE',[inv.id]);
   await b.query('BEGIN');await actor(b,user(1));const pid=(await b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
   rev=b.query('SELECT public.invite_revoke($1) r',[inv.id]);
   await blocked(pid);
   await actor(a,user(4));const acc=(await a.query('SELECT public.invite_accept($1,NULL) r',[inv.token])).rows[0].r;
   assert.equal(acc.status,'pending_approval');assert.ok(acc.request_id);await a.query('COMMIT');
   await c.query('BEGIN');await c.query('SELECT id FROM public.friend_requests WHERE id=$1 FOR UPDATE',[acc.request_id]);
   // No reliance on timing: the barrier cannot open until the request lock is held.
   await c.query('SELECT pg_advisory_unlock(823710)');
   const busy=(await rev).rows[0].r;
   console.log('LOCKED REVOKE RESULT',JSON.stringify(busy));
   assert.equal(busy.ok,false);assert.equal(busy.code,'retry_busy');assert.equal(busy.revoked,false);
   await b.query('COMMIT');await c.query('ROLLBACK');
   const unchanged=(await pool.query("SELECT f.status req,r.status red,t.pending_count,t.revoked_at,t.uses_count FROM public.friend_requests f JOIN chatter_invite_internal.invite_redemptions r ON r.linked_request_id=f.id JOIN chatter_invite_internal.invite_tokens t ON t.id=r.token_id WHERE f.id=$1",[acc.request_id])).rows[0];
   console.log('BUSY STATE',JSON.stringify(unchanged));
   assert.equal(unchanged.req,'pending');assert.equal(unchanged.red,'pending_approval');assert.equal(unchanged.pending_count,1);assert.equal(unchanged.revoked_at,null);assert.equal(unchanged.uses_count,0);
   const retry=await call(user(1),'SELECT public.invite_revoke($1) r',[inv.id]);assert.equal(retry.ok,true);assert.equal(retry.revoked,true);
   const state=(await pool.query('SELECT f.status req,r.status red,t.pending_count FROM public.friend_requests f JOIN chatter_invite_internal.invite_redemptions r ON r.linked_request_id=f.id JOIN chatter_invite_internal.invite_tokens t ON t.id=r.token_id WHERE f.id=$1',[acc.request_id])).rows[0];
   console.log('LOCKED SWEEP',JSON.stringify(state));
   let rejected=false;try{await call(user(1),'SELECT public.accept_friend_request($1::text) r',[acc.request_id]);}catch(e){if(e.code!=='P0001')throw e;rejected=true;}assert.equal(rejected,true);
   await pool.query('DROP TRIGGER review_barrier ON chatter_invite_internal.invite_tokens; DROP FUNCTION chatter_invite_internal.review_barrier()');
   await pool.query(readFileSync('02_rollback_safe_invite.sql','utf8'));
   const after=(await pool.query('SELECT status FROM public.friend_requests WHERE id=$1',[acc.request_id])).rows[0];console.log('LOCKED SWEEP AFTER ROLLBACK',JSON.stringify(after));assert.equal(after.status,'declined');
   assert.equal(state.req,'declined');assert.equal(state.red,'revoked');assert.equal(state.pending_count,0);
 }finally{await c.query('SELECT pg_advisory_unlock(823710)').catch(()=>{});await c.query('ROLLBACK').catch(()=>{});await a.query('ROLLBACK').catch(()=>{});if(rev)await rev.catch(()=>{});await b.query('ROLLBACK').catch(()=>{});a.release();b.release();c.release();}
});
}finally{await pool.end();}
if(failures)process.exitCode=1;
