// 隔离的 PostgreSQL；推送规则从仓库中实际部署过的迁移载入，网络调用只记录到测试表。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const file = '20261129125418_chatter_push_recovery.sql';
const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
const value = async (sql, args) => Object.values((await rows(sql, args))[0])[0];
const exec = (sql) => db.exec(sql);
const alice = randomUUID(), other = randomUUID(), group = 'g:' + randomUUID();
const add = async (to = 'bob', type = 'text', time = '0 seconds') => {
  const id = randomUUID();
  await db.query(`insert into messages(id,from_acc,to_acc,conv_key,type,body,created_at)
    values($1,'alice',$2,$3,$4,'测试消息',clock_timestamp() + $5::interval)`,
    [id, to, to.startsWith('g:') ? to : 'alice/' + to, type, time]);
  return id;
};
const fast = (id, to = 'bob', uid = alice, kind = to.startsWith('g:') ? 'gmsg' : 'msg') =>
  value('select chatter_push_claim($1,$2,$3,$4)', [uid, kind, id, to]);
const drain = () => value('select chatter_push_claim()');
const finish = (job, done = [], gone = []) =>
  value('select chatter_push_finish($1,$2,$3,$4)', [job.ref, job.lease, done, gone]);
const ready = id => db.query("update chatter_push_private.queue set next_at = now() - interval '1 second' where message_id = $1", [id]);
const tick = () => value("select chatter_push_private.tick('https://example.invalid/functions/v1/chatter-push-worker')");
const subscribe = (acc, endpoint) => db.query(`insert into push_subs values ($1,$2,'pub','auth',false)`,[endpoint,acc]);
const subIds = job => job.job.subs.map(sub => sub.id);
const sourcePart = (source, start, end) => {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, '原推送规则的文件结构已变，请核对后更新测试');
  return source.slice(a, b);
};
try {
  await exec(`create role anon; create role authenticated; create role service_role;
    create table profiles(id uuid primary key, account_id text unique, nickname text, mutes jsonb default '{}');
    create table friendships(owner_acc text, friend_acc text, remark text);
    create table messages(id uuid primary key, conv_key text, from_acc text, to_acc text, type text,
      body text, created_at timestamptz, edited_at timestamptz);
    create table push_log(ref text primary key, from_acc text, to_acc text, at timestamptz default now());
    create table push_subs(endpoint text primary key, acc text, p256dh text, auth text, preview boolean);
    create table user_mutes(owner_acc text,conv_key text);
    create table presence(account_id text,last_seen timestamptz);
    create table conversations(owner_acc text, conv_key text,last_read_ts timestamptz,unread integer);
    create table chat_groups(id uuid primary key,name text);
    create table chat_group_members(group_id uuid,account_id text,joined_at timestamptz);
    create function conv_key_of(text,text) returns text language sql as $$select least($1,$2)||'/'||greatest($1,$2)$$;
    create function is_group_member(uuid,text) returns boolean language sql as $$
      select exists(select from chat_group_members where group_id=$1 and account_id=$2)$$;
    create function push_job_edit(uuid,text,text) returns jsonb language sql as $$select '{"kind":"edit"}'::jsonb$$;`);
  const archived = await read('review/all-sql.sql');
  const base = sourcePart(archived, 'create or replace function public.push_job(p_uid uuid', 'end $fn$;') + 'end $fn$;';
  await exec(base.replace('public.push_job(', 'public.push_job_base('));
  const privateRules = await read('review/site/parts/04-新增SQL-20261116-c.sql');
  await exec(sourcePart(privateRules, 'create or replace function public.push_job(', "select '推送外壳已更新'"));
  const groupRules = await read('review/site/parts/04-新增SQL-20261117.sql');
  await exec(sourcePart(groupRules,'create or replace function public.push_job_gmsg(','-- ========== 检查表'));
  if (process.argv[2]) {
    // 也可传入仅包含现场函数定义的目录，用当天核对过的三个函数重跑相同断言。
    for (const name of ['push_job_base','push_job_gmsg','push_job']) {
      await exec(await readFile(join(process.argv[2],name+'.sql'),'utf8'));
    }
  }
  const originalOid = await value("select 'public.push_job(uuid,text,text,text)'::regprocedure::oid");
  await db.query("insert into profiles values ($1,'alice','发送人','{}'),($2,'bob','收件人','{}')",[alice,other]);
  await exec("insert into friendships values ('bob','alice','备注'); grant insert on messages to authenticated");
  await subscribe('bob','b1'); await subscribe('bob','b2');

  const historic = await add();
  const install = await read('supabase/migrations/' + file);
  await exec(install);
  await exec(install);
  const disabled = await add();
  assert.equal((await fast(historic)).managed, false);
  assert.equal((await fast(disabled)).managed, false);
  assert.equal(await value("select tgenabled from pg_trigger where tgname = 'chatter_push_enqueue'"), 'D');
  assert.equal(await tick(), null); // 即使服务器还没有 pg_net，空队列也不会调用它。
  for (const role of ['anon','authenticated']) {
    await exec('set role ' + role);
    for (const action of [drain, () => value("select chatter_push_finish('x',null,'{}')"),
      () => value("select chatter_push_authorize(repeat('0',64))"), tick,
      () => rows('select * from chatter_push_private.queue'), () => rows('select * from chatter_push_private.tickets'),
      () => value("select public.push_job(null,'test',null,null)")]) await assert.rejects(action, { code:'42501' });
    await exec('reset role');
  }
  await exec('alter table messages enable trigger chatter_push_enqueue');
  await exec(install);
  assert.equal(await value("select tgenabled from pg_trigger where tgname = 'chatter_push_enqueue'"), 'O');
  await exec('begin; set local role authenticated');
  const cancelled = await add();
  await exec('rollback');
  assert.equal((await fast(cancelled)).managed, false);
  assert.equal((await fast(await add('bob','call'))).managed, false);

  // 实际的发送者从未调用通知接口。由后台从已提交行独立还原完整通知。
  await exec('set role authenticated'); const id = await add(); await exec('reset role');
  assert.equal((await fast(id,'bob',other)).skip,'ref');
  assert.equal((await fast(id,'eve')).skip,'ref');
  assert.equal((await fast(id,'bob',alice,'gmsg')).skip,'ref');
  assert.equal((await value("select push_job($1,'msg',$2,'bob')",[alice,id])).skip,'queued');
  await exec('set role service_role');
  const [claim] = (await drain()).jobs;
  assert.equal(claim.ref,id); assert.equal(claim.job.title,'备注');
  assert.ok(claim.job.subs.every(s=>s.preview === false && /^[0-9a-f]{64}$/.test(s.id) && /^[0-9a-f]{64}$/.test(s.deliveryId)));
  assert.equal(claim.job.subs[0].deliveryId,claim.job.subs[1].deliveryId);
  assert.equal((await fast(id)).jobs.length,0);
  assert.equal(await finish({...claim,lease:randomUUID()},subIds(claim)),false);
  assert.equal(await finish(claim,[claim.job.subs[0].id,'伪造']),true);
  assert.equal(await finish(claim,subIds(claim)),false);
  await exec('reset role');
  await ready(id);
  const [retry] = (await fast(id)).jobs;
  assert.deepEqual(subIds(retry),[claim.job.subs[1].id]);
  assert.equal(await value("select count(*)::int from push_log where ref='m:'||$1",[id]),1);
  const endpoint = retry.job.subs[0].endpoint;
  await db.query("update push_subs set p256dh = '新登记' where endpoint=$1",[endpoint]);
  assert.equal(await finish(retry,subIds(retry),subIds(retry)),true);
  assert.equal(await value('select count(*)::int from push_subs where endpoint=$1',[endpoint]),1);
  assert.equal((await fast(id)).jobs.length,0);
  const goneId = await add();
  const [goneJob] = (await fast(goneId)).jobs;
  await finish(goneJob,subIds(goneJob),[goneJob.job.subs[0].id]);
  assert.equal(await value('select count(*)::int from push_subs'),1);

  // 旧端先占用的历史去重记录不属于队列，不能释放。
  const legacy = await add();
  await db.query("insert into push_log(ref,from_acc,to_acc) values('m:'||$1,'alice','bob')",[legacy]);
  assert.equal((await fast(legacy)).skip,'dup');
  const crash = await add();
  const [before] = (await fast(crash)).jobs;
  await ready(crash);
  assert.equal(await finish(before,subIds(before)),false);
  const [after] = (await fast(crash)).jobs;
  assert.notEqual(after.lease,before.lease); assert.deepEqual(subIds(after),subIds(before));
  await finish(after); await ready(crash);
  await exec("insert into conversations values('bob','alice/bob',clock_timestamp(),0)");
  assert.equal((await fast(crash)).skip,'read');
  await exec('delete from conversations');
  const recall = await add();
  const [pending] = (await fast(recall)).jobs;
  await finish(pending); await ready(recall);
  await db.query("update messages set type='recalled',body='' where id=$1",[recall]);
  assert.equal((await fast(recall)).skip,'type');
  await exec("insert into user_mutes values('bob','alice/bob')");
  assert.equal((await fast(await add())).skip,'muted');
  await exec("delete from user_mutes; update profiles set mutes='{\"alice/bob\":true}' where account_id='bob'");
  assert.equal((await fast(await add())).skip,'muted');
  await exec("update profiles set mutes='{}'; insert into presence values('bob',clock_timestamp())");
  const online = await add();
  assert.equal((await fast(online)).skip,'online');
  await ready(online); await exec('delete from presence');
  const [offline] = (await fast(online)).jobs;
  assert.equal(offline.ref,online); await finish(offline,subIds(offline));
  assert.equal((await fast(await add('stranger'),'stranger')).skip,'friend');

  await db.query("insert into chat_groups values($1,'测试群')",[group.slice(2)]);
  for (const acc of ['alice','bob','carol','read','mute','legacyMute','late']) {
    await db.query(`insert into chat_group_members values($1,$2,clock_timestamp() +
      case when $2='late' then interval '1 hour' else interval '-1 day' end)`,[group.slice(2),acc]);
    if (acc !== 'bob') await subscribe(acc,acc+'-phone');
  }
  await db.query("insert into user_mutes values('mute',$1)",[group]);
  await db.query("insert into profiles values (gen_random_uuid(),'legacyMute','静音',jsonb_build_object($1::text,true))",[group]);
  await db.query("insert into conversations values ('read',$1,clock_timestamp()+ interval '1 hour',0)",[group]);
  await exec("insert into presence values('carol',clock_timestamp())");
  const groupId = await add(group);
  const [firstGroup] = (await fast(groupId,group)).jobs;
  assert.equal(firstGroup.job.kind,'gmsg'); assert.equal(firstGroup.job.title,'测试群'); assert.equal(firstGroup.job.subs.length,1);
  await finish(firstGroup,subIds(firstGroup)); await ready(groupId);
  await exec("delete from presence where account_id='carol'");
  const [lateGroup] = (await fast(groupId,group)).jobs;
  assert.deepEqual(lateGroup.job.subs.map(s=>s.endpoint),['carol-phone']);
  assert.notEqual(lateGroup.job.subs[0].deliveryId,firstGroup.job.subs[0].deliveryId);
  await finish(lateGroup); await ready(groupId);
  await db.query("delete from chat_group_members where account_id='carol' and group_id=$1",[group.slice(2)]);
  assert.equal((await fast(groupId,group)).jobs.length,0);

  // 分批轮换。首批中所有设备暂时失败时，后面的设备仍能得到一次发送机会。
  for (let i=0;i<15;i++) await subscribe('bob','extra-'+i);
  const many = await add();
  const [page1] = (await fast(many)).jobs;
  assert.equal(page1.job.subs.length,12);
  await finish(page1);
  const [page2] = (await fast(many)).jobs;
  assert.equal(page2.job.subs.length,12);
  assert.equal(new Set([...subIds(page1),...subIds(page2)]).size,16);
  await finish(page2,subIds(page2));
  const [page3] = (await fast(many)).jobs;
  assert.equal(page3.job.subs.length,4);
  await finish(page3,subIds(page3));
  assert.equal((await fast(many)).jobs.length,0);

  // 非本类型走原函数；过期、删除、定时器、一次性凭据和回滚。
  assert.equal((await value("select push_job($1,'edit',$2,'bob')",[alice,id])).kind,'edit');
  const expired = await add('bob','text','-4 minutes');
  assert.equal((await fast(expired)).jobs.length,0);
  const deleted = await add();
  await db.query('delete from messages where id=$1',[deleted]); assert.equal((await fast(deleted)).managed,false);
  await exec(`create schema net; create table net.requests(id bigserial,url text,headers jsonb,body jsonb);
    create function net.http_post(url text,headers jsonb,body jsonb,timeout_milliseconds integer) returns bigint
    language sql as $$insert into net.requests(url,headers,body) values($1,$2,$3) returning id$$`);
  await exec("update chatter_push_private.queue set next_at=null");
  assert.equal(await tick(),null);
  assert.equal(await value('select count(*)::int from chatter_push_private.queue where message_id=$1',[expired]),0);
  for(let i=0;i<6;i++) await add();
  assert.ok(await tick());
  const [request] = await rows('select * from net.requests');
  const token = request.headers['x-chatter-push-worker'];
  assert.deepEqual(request.body,{op:'drain'}); assert.match(token,/^[a-f0-9]{64}$/);
  const redeem = t => value('select chatter_push_authorize($1)',[t]);
  assert.equal(await redeem('x'),false); assert.equal(await redeem(token),true); assert.equal(await redeem(token),false);
  await tick();
  const oldToken = await value("select headers->>'x-chatter-push-worker' from net.requests order by id desc limit 1");
  await exec("update chatter_push_private.tickets set expires_at=now()-interval '1 second'");
  assert.equal(await redeem(oldToken),false);
  const batch1 = (await drain()).jobs, batch2 = (await drain()).jobs;
  assert.equal(batch1.length,4); assert.equal(batch2.length,2);
  assert.equal(new Set([...batch1,...batch2].map(j=>j.ref)).size,6);

  // pg_cron 与 pg_net 仅在启用脚本里使用。模拟两个扩展的数据库接口，跑原启停脚本。
  await exec(`create table net.http_request_queue(headers jsonb);
    grant usage on schema net to public; grant all on net.http_request_queue to public;
    create schema cron;
    create table cron.job(jobid bigserial primary key, jobname text unique, schedule text, command text);
    create table cron.job_run_details(jobid bigint,end_time timestamptz);
    create function cron.schedule(text,text,text) returns bigint language sql as $$
      insert into cron.job(jobname,schedule,command) values($1,$2,$3)
      on conflict(jobname) do update set schedule=excluded.schedule, command=excluded.command returning jobid$$;
    create function cron.unschedule(bigint) returns boolean language sql as $$
      with removed as(delete from cron.job where jobid=$1 returning *) select exists(select from removed)$$;`);
  const pause = await read('supabase/ops/chatter_push_recovery_pause.sql');
  const enable = (await read('supabase/ops/chatter_push_recovery_enable.sql'))
    .replace('create extension if not exists pg_net with schema extensions;', '-- 扩展由本测试提供');
  await exec(pause);
  const whilePaused = await add();
  assert.equal((await fast(whilePaused)).managed,false);
  assert.equal(await value('select count(*)::int from chatter_push_private.tickets'),0);
  assert.equal(await value('select count(*)::int from chatter_push_private.queue'),0);
  const existing = enable.replace("exists(select from pg_extension where extname = 'pg_net')", 'true');
  await assert.rejects(exec(existing), /已有网络扩展/);
  await exec('rollback');
  assert.equal(await value("select has_schema_privilege('anon','net','usage')"),true);
  await exec(enable); await exec(existing);
  assert.equal(await value("select has_schema_privilege('anon','net','usage')"),false);
  assert.equal(await value("select has_schema_privilege('authenticated','net','usage')"),false);
  assert.equal(await value("select has_function_privilege('authenticated','net.http_post(text,jsonb,jsonb,integer)','execute')"),false);
  assert.equal(await value('select count(*)::int from cron.job'),1);
  assert.equal(await value('select schedule from cron.job'),'10 seconds');
  assert.equal(await value("select has_column_privilege('anon','net.http_request_queue','headers','select')"),false);
  assert.equal((await fast(whilePaused)).managed,false);
  const restored = await add();
  await exec(await value('select command from cron.job'));
  assert.equal((await drain()).jobs[0].ref,restored);
  const messageCount = await value('select count(*) from messages');
  const rollback = await read('supabase/rollback/' + file);
  await exec(rollback); await exec(rollback);
  assert.equal(await value("select 'public.push_job(uuid,text,text,text)'::regprocedure::oid"),originalOid);
  assert.equal(await value("select has_function_privilege('service_role','push_job(uuid,text,text,text)','execute')"),true);
  assert.equal(await value("select has_function_privilege('anon','push_job(uuid,text,text,text)','execute')"),false);
  assert.equal(await value('select count(*) from messages'),messageCount);
  assert.equal(await value('select count(*)::int from cron.job'),0);
  assert.equal(await value("select to_regnamespace('chatter_push_private')"),null);
  console.log('补推数据库通过：禁用安装、事务、原有规则、角色、租约、部分重试、多设备、多群成员、过期、一次性调度凭据和回滚。');
} finally {
  await db.close();
}
