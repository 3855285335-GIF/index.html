-- 仅安装。新触发器默认关闭，不调度、不扫描已有消息。启用和暂停见同批运行说明。
begin;

create schema if not exists chatter_push_private;
revoke all on schema chatter_push_private from public, anon, authenticated, service_role;

create table if not exists chatter_push_private.queue (
  message_id uuid primary key references public.messages(id) on delete cascade,
  expires_at timestamptz not null,
  next_at timestamptz default now(),
  lease uuid,
  offered text[] not null default '{}',
  completed text[] not null default '{}',
  -- 仅重新打开由本消息领取流程创建、尚需核对设备结果的收件人登记。
  reopen text[] not null default '{}',
  cursor_id text not null default '',
  more_devices boolean not null default false
);
create index if not exists chatter_push_due on chatter_push_private.queue(next_at, message_id)
  where next_at is not null;
create index if not exists chatter_push_expiry on chatter_push_private.queue(expires_at);
create table if not exists chatter_push_private.tickets (
  digest bytea primary key,
  expires_at timestamptz not null
);
alter table chatter_push_private.queue enable row level security;
alter table chatter_push_private.tickets enable row level security;
revoke all on all tables in schema chatter_push_private from public, anon, authenticated, service_role;

create or replace function chatter_push_private.enqueue() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into chatter_push_private.queue(message_id, expires_at)
  values(new.id, least(new.created_at, clock_timestamp()) + interval '3 minutes')
  on conflict do nothing;
  return null;
end $$;

do $$
begin
  if not exists (select from pg_trigger where tgrelid = 'public.messages'::regclass
                 and tgname = 'chatter_push_enqueue') then
    create trigger chatter_push_enqueue after insert on public.messages for each row
      when (new.type in ('text','image','voice','sticker','video','file'))
      execute function chatter_push_private.enqueue();
    alter table public.messages disable trigger chatter_push_enqueue;
  end if;

  -- 保留原函数（含现场设置、授权及今后的回滚），复用已读、入群时间、在线与新旧免扰逻辑。
  if to_regprocedure('chatter_push_private.push_job(uuid,text,text,text)') is null then
    alter function public.push_job(uuid,text,text,text) set schema chatter_push_private;
  end if;
end $$;

create or replace function public.push_job(p_uid uuid, p_kind text, p_ref text, p_to text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  -- 切换中的旧函数也不能先占用新消息的去重登记。其他推送类型及启用前的消息维持原有入口。
  if p_kind in ('msg','gmsg') and pg_input_is_valid(p_ref, 'uuid') then
    if exists (select from chatter_push_private.queue where message_id = p_ref::uuid) then
      return jsonb_build_object('skip','queued');
    end if;
  end if;
  return chatter_push_private.push_job(p_uid,p_kind,p_ref,p_to);
end $$;

create or replace function chatter_push_private.device_id(acc text, endpoint text, p256dh text, auth text)
returns text language sql immutable strict set search_path = '' as $$
  select encode(sha256(convert_to(jsonb_build_array(acc,endpoint,p256dh,auth)::text,'UTF8')),'hex')
$$;

-- 已锁定队列行。工作内容每次从现有数据库重新生成，队列不保存正文、设备地址或订阅密钥。
create or replace function chatter_push_private.prepare(q chatter_push_private.queue)
returns jsonb language plpgsql set search_path = '' as $$
declare
  msg public.messages%rowtype;
  sender_uid uuid;
  kind text;
  target text;
  result jsonb;
  active_accounts text[];
  pending_accounts text[];
  open_accounts text[];
  chosen jsonb;
  ids text[];
  has_more boolean;
  new_lease uuid;
  due timestamptz;
  reason text;
begin
  select * into strict msg from public.messages where id = q.message_id;
  select id into sender_uid from public.profiles where account_id = msg.from_acc;
  if left(msg.conv_key,2) = 'g:' then
    kind := 'gmsg';
    target := msg.conv_key;
  else
    kind := 'msg';
    target := msg.to_acc;
  end if;

  -- 与原函数在同一事务内释放、重建本队列拥有的登记；绝不删除其他发送路径留下的登记。
  delete from public.push_log l using unnest(q.reopen) a(acc)
    where l.ref = case kind when 'msg' then 'm:' || msg.id else 'g:' || msg.id || ':' || a.acc end
      and l.from_acc = msg.from_acc and l.to_acc = a.acc;

  result := chatter_push_private.push_job(sender_uid, kind, msg.id::text, target);
  reason := result->>'skip';

  with devices as materialized (
    select s.acc, j.sub || jsonb_build_object('deliveryId',
             encode(sha256(convert_to(jsonb_build_array(msg.id,s.acc)::text,'UTF8')),'hex')) as sub,
           chatter_push_private.device_id(s.acc,s.endpoint,s.p256dh,s.auth) as id
      from jsonb_array_elements(result->'subs') j(sub)
      join public.push_subs s on s.endpoint = j.sub->>'endpoint'
        and s.p256dh = j.sub->>'p256dh' and s.auth = j.sub->>'auth'
      join public.push_log l on l.from_acc = msg.from_acc and l.to_acc = s.acc
        and l.ref = case kind when 'msg' then 'm:' || msg.id else 'g:' || msg.id || ':' || s.acc end
  ), pending as materialized (
    select * from devices where not (id = any(q.completed))
  ), page as (
    -- 轮换起点，一台故障设备不会让同组后面的设备一直等到过期。
    select * from pending order by (id <= q.cursor_id), id limit 12
  )
  select array(select distinct acc from devices), array(select distinct acc from pending),
         (select jsonb_agg(sub || jsonb_build_object('id',id) order by (id <= q.cursor_id),id) from page),
         array(select id from page order by (id <= q.cursor_id),id),
         (select count(*) > 12 from pending)
    into active_accounts, pending_accounts, chosen, ids, has_more;

  -- 本轮已读、改免扰、下线或取消订阅，都保留历史去重记录。
  insert into public.push_log(ref, from_acc, to_acc)
    select case kind when 'msg' then 'm:' || msg.id else 'g:' || msg.id || ':' || a.acc end,
           msg.from_acc, a.acc from unnest(q.reopen) a(acc)
    on conflict(ref) do nothing;
  open_accounts := array(
    select acc from unnest(q.reopen) a(acc) where not (acc = any(active_accounts))
    union select unnest(pending_accounts)
  );

  if cardinality(ids) > 0 then
    new_lease := gen_random_uuid();
    due := clock_timestamp() + interval '45 seconds';
  elsif reason = 'online' or (kind = 'gmsg' and reason is null) then
    -- 群里可能同时有离线/在线成员；下一次让原函数在已结案成员以外重新判断。
    due := clock_timestamp() + interval '10 seconds';
  end if;

  update chatter_push_private.queue set lease = new_lease, next_at = due, reopen = open_accounts,
    offered = ids, more_devices = has_more, cursor_id = coalesce(ids[cardinality(ids)],cursor_id)
    where message_id = msg.id;
  if new_lease is null then
    return jsonb_build_object('skip',coalesce(reason,'done'));
  end if;
  return jsonb_build_object('ref',msg.id,'lease',new_lease,'job',result || jsonb_build_object('subs',chosen));
end $$;

create or replace function public.chatter_push_claim(
  p_uid uuid default null, p_kind text default null, p_ref text default null, p_to text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  batch boolean := p_uid is null and p_kind is null and p_ref is null and p_to is null;
  requested_id uuid;
  q chatter_push_private.queue;
  item jsonb;
  jobs jsonb := '[]';
  reason text := 'queued';
begin
  if not batch then
    if p_ref is not null and pg_input_is_valid(p_ref,'uuid') then requested_id := p_ref::uuid; end if;
    if not exists (select from chatter_push_private.queue where message_id = requested_id) then
      return jsonb_build_object('managed',false,'jobs',jobs);
    end if;
    -- 快速请求只能处理请求者实际发送的这条消息，收件人/群来自已提交的消息记录。
    if not exists (select from public.messages m join public.profiles p on p.account_id = m.from_acc
                    where m.id = requested_id and p.id = p_uid
                      and case when left(m.conv_key,2) = 'g:' then p_kind = 'gmsg' and p_to = m.conv_key
                               else p_kind = 'msg' and p_to = m.to_acc end) then
      return jsonb_build_object('managed',true,'jobs',jobs,'skip','ref');
    end if;
  end if;

  for q in select t.* from chatter_push_private.queue t
    where (batch or t.message_id = requested_id) and t.next_at <= clock_timestamp() and t.expires_at > clock_timestamp()
    order by t.next_at, t.message_id limit 4 for update skip locked
  loop
    begin
      item := chatter_push_private.prepare(q);
      if item ? 'lease' then jobs := jobs || jsonb_build_array(item);
      else reason := item->>'skip'; end if;
    exception when others then
      -- 一条异常消息不能撤销同批其他消息的租约。临时数据库错误下一轮再试。
      update chatter_push_private.queue set next_at = clock_timestamp() + interval '10 seconds',
        lease = null, offered = '{}' where message_id = q.message_id;
      reason := 'queued';
      raise warning 'Chatter 推送准备出错 (%)', sqlstate;
    end;
  end loop;
  return jsonb_build_object('managed',true,'jobs',jobs,'skip',case when jobs = '[]' then reason end);
end $$;

create or replace function public.chatter_push_finish(
  p_ref text, p_lease uuid, p_done text[], p_gone text[] default '{}'
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  q chatter_push_private.queue;
  accepted text[];
  due timestamptz;
begin
  if not pg_input_is_valid(coalesce(p_ref,''),'uuid') then return false; end if;
  select * into q from chatter_push_private.queue where message_id = p_ref::uuid
    and lease = p_lease and next_at > clock_timestamp() and expires_at > clock_timestamp() for update;
  if not found then return false; end if;
  accepted := array(select id from unnest(q.offered) d(id) where id = any(p_done));
  -- 设备可能已经换号或重新登记；只删本租约中仍属同一账号及密钥的 404/410。
  if cardinality(p_gone) > 0 then
    delete from public.push_subs s where s.acc = any(q.reopen)
      and chatter_push_private.device_id(s.acc,s.endpoint,s.p256dh,s.auth) = any(
        array(select id from unnest(accepted) d(id) where id = any(p_gone))
      );
  end if;
  if q.more_devices then due := clock_timestamp();
  elsif cardinality(accepted) < cardinality(q.offered) then due := clock_timestamp() + interval '10 seconds';
  elsif exists(select from public.messages where id = q.message_id and left(conv_key,2) = 'g:') then
    due := clock_timestamp() + interval '10 seconds';
  end if;
  update chatter_push_private.queue set completed = completed || accepted, next_at = due,
    lease = null, offered = '{}' where message_id = q.message_id;
  return true;
end $$;

-- 后台唤醒凭据不用环境密钥。数据库只保存摘要，每次调用只能兑换一次。
create or replace function public.chatter_push_authorize(p_token text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if length(p_token) <> 64 or p_token !~ '^[0-9a-f]{64}$' then return false; end if;
  delete from chatter_push_private.tickets where digest = sha256(convert_to(p_token,'UTF8'))
    and expires_at > clock_timestamp();
  return found;
end $$;

-- 只由管理员设置的定时任务运行。空队列不消耗服务器函数调用量。
create or replace function chatter_push_private.tick(worker_url text)
returns bigint language plpgsql set search_path = '' as $$
declare token text;
begin
  -- 秒级定时任务本身也会产生执行日志。整点只清理本任务一天前的记录。
  if extract(minute from clock_timestamp()) = 0 and to_regclass('cron.job_run_details') is not null then
    delete from cron.job_run_details r using cron.job j
      where r.jobid = j.jobid and j.jobname = 'chatter-push-recovery'
        and r.end_time < clock_timestamp() - interval '1 day';
  end if;
  delete from chatter_push_private.tickets where expires_at <= clock_timestamp();
  delete from chatter_push_private.queue where message_id in (
    select message_id from chatter_push_private.queue where expires_at <= clock_timestamp()
    order by expires_at limit 200 for update skip locked
  );
  if not exists(select from chatter_push_private.queue
                 where next_at <= clock_timestamp() and expires_at > clock_timestamp()) then return null; end if;
  token := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
  insert into chatter_push_private.tickets values(sha256(convert_to(token,'UTF8')),clock_timestamp() + interval '90 seconds');
  return net.http_post(url := worker_url, headers := jsonb_build_object(
      'Content-Type','application/json','x-chatter-push-worker',token),
    body := '{"op":"drain"}'::jsonb, timeout_milliseconds := 35000);
end $$;

revoke all on function chatter_push_private.enqueue(), chatter_push_private.device_id(text,text,text,text),
  chatter_push_private.prepare(chatter_push_private.queue), chatter_push_private.tick(text)
  from public, anon, authenticated, service_role;
revoke all on function public.push_job(uuid,text,text,text), public.chatter_push_claim(uuid,text,text,text),
  public.chatter_push_finish(text,uuid,text[],text[]), public.chatter_push_authorize(text)
  from public, anon, authenticated;
grant execute on function public.push_job(uuid,text,text,text), public.chatter_push_claim(uuid,text,text,text),
  public.chatter_push_finish(text,uuid,text[],text[]), public.chatter_push_authorize(text) to service_role;
commit;
