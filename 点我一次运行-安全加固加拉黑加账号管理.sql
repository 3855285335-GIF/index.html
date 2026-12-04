-- Chatter 20261204a 一次性数据库脚本（安全加固 + 完整拉黑功能）
-- 可重复执行，整份在单个事务内完成；运行后看底部 10 行中文检查表，全为“是”即成功。
begin;
-- Chatter 第 2 批安全加固（2026-12-04）
-- 可重复执行，整份在单个事务内完成，最后输出中文检查表。
set local lock_timeout = '5s';

-- 1. 收回未登录访客（anon）对 profiles 表的读取权限，仅保留已登录用户可读公开列
revoke select on public.profiles from public, anon, authenticated;
grant select (id, account_id, nickname, avatar_url, signature, created_at,
              bg_url, cover_url, bubble_color)
  on public.profiles to authenticated;

-- 2. 为 profiles 和 search_prefs 补上“被踢下线会话不可读写”的限制性规则
drop policy if exists chatter_session_alive on public.profiles;
create policy chatter_session_alive
  on public.profiles
  as restrictive
  for all
  to authenticated
  using ((select public.session_alive()))
  with check ((select public.session_alive()));

drop policy if exists chatter_session_alive on public.search_prefs;
create policy chatter_session_alive
  on public.search_prefs
  as restrictive
  for all
  to authenticated
  using ((select public.session_alive()))
  with check ((select public.session_alive()));

-- 3. 从公开媒体桶 chat-media 允许类型中移除 image/svg+xml，防止上传带脚本矢量图
update storage.buckets
set allowed_mime_types = array_remove(allowed_mime_types, 'image/svg+xml')
where id = 'chat-media'
  and allowed_mime_types is not null
  and 'image/svg+xml' = any(allowed_mime_types);

-- Chatter 第 3 批：完整拉黑/黑名单功能（2026-12-04）
-- 可重复执行，整份在单个事务内完成，最后输出中文检查表。

create table if not exists public.user_blocks (
  owner_acc text not null,
  blocked_acc text not null,
  created_at timestamptz not null default now(),
  primary key (owner_acc, blocked_acc),
  check (owner_acc <> blocked_acc)
);

create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_acc);

alter table public.user_blocks enable row level security;
revoke all on public.user_blocks from public, anon, authenticated;
grant select, insert, delete on public.user_blocks to authenticated;

drop policy if exists user_blocks_own on public.user_blocks;
create policy user_blocks_own
  on public.user_blocks
  for all
  to authenticated
  using (owner_acc = (select public.my_acc()))
  with check (owner_acc = (select public.my_acc()));

drop policy if exists chatter_session_alive on public.user_blocks;
create policy chatter_session_alive
  on public.user_blocks
  as restrictive
  for all
  to authenticated
  using ((select public.session_alive()))
  with check ((select public.session_alive()));

-- 辅助函数：检查两人之间是否存在任一方拉黑
create or replace function public.is_blocked_between(a text, b text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_blocks u
    where (u.owner_acc = a and u.blocked_acc = b)
       or (u.owner_acc = b and u.blocked_acc = a)
  );
$$;
revoke execute on function public.is_blocked_between(text, text) from public, anon, authenticated;
grant execute on function public.is_blocked_between(text, text) to authenticated;

-- 拉黑：写入黑名单、清理双方待处理好友申请、清理进行中的双人导航
create or replace function public.block_user(p_target text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me text := public.my_acc();
begin
  if v_me is null or not public.session_alive() then
    raise exception '未登录或会话已失效';
  end if;
  if p_target is null or p_target = '' or p_target = v_me then
    raise exception '目标账号无效';
  end if;
  if not exists (select 1 from public.profiles where account_id = p_target) then
    raise exception '找不到该账号';
  end if;

  insert into public.user_blocks (owner_acc, blocked_acc)
  values (v_me, p_target)
  on conflict (owner_acc, blocked_acc) do nothing;

  update public.friend_requests
  set status = 'declined'
  where status = 'pending'
    and ((from_acc = v_me and to_acc = p_target) or (from_acc = p_target and to_acc = v_me));

  if to_regclass('chatter_navigation_private.trips') is not null then
    execute 'delete from chatter_navigation_private.trips where (a_acc = $1 and b_acc = $2) or (a_acc = $2 and b_acc = $1)'
      using v_me, p_target;
  end if;
end;
$$;
revoke execute on function public.block_user(text) from public, anon, authenticated;
grant execute on function public.block_user(text) to authenticated;

-- 解除拉黑
create or replace function public.unblock_user(p_target text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me text := public.my_acc();
begin
  if v_me is null or not public.session_alive() then
    raise exception '未登录或会话已失效';
  end if;
  delete from public.user_blocks where owner_acc = v_me and blocked_acc = p_target;
end;
$$;
revoke execute on function public.unblock_user(text) from public, anon, authenticated;
grant execute on function public.unblock_user(text) to authenticated;

-- 查看我的黑名单
create or replace function public.my_blocks()
returns table(account_id text, nickname text, avatar_url text, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select u.blocked_acc as account_id,
         coalesce(p.nickname, u.blocked_acc) as nickname,
         p.avatar_url,
         u.created_at
  from public.user_blocks u
  left join public.profiles p on p.account_id = u.blocked_acc
  where u.owner_acc = (select public.my_acc())
    and (select public.session_alive())
  order by u.created_at desc;
$$;
revoke execute on function public.my_blocks() from public, anon, authenticated;
grant execute on function public.my_blocks() to authenticated;

-- 5 处核心限制性规则联动（私聊、好友申请、通话信令、群邀请、朋友圈）
drop policy if exists chatter_block_dm_insert on public.messages;
create policy chatter_block_dm_insert
  on public.messages
  as restrictive
  for insert
  to authenticated
  with check (
    to_acc is null
    or conv_key like 'g:%'
    or not public.is_blocked_between(from_acc, to_acc)
  );

drop policy if exists chatter_block_freq_insert on public.friend_requests;
create policy chatter_block_freq_insert
  on public.friend_requests
  as restrictive
  for insert
  to authenticated
  with check (not public.is_blocked_between(from_acc, to_acc));

drop policy if exists chatter_block_signals_insert on public.signals;
create policy chatter_block_signals_insert
  on public.signals
  as restrictive
  for insert
  to authenticated
  with check (not public.is_blocked_between(from_acc, to_acc));

drop policy if exists chatter_block_ginv_insert on public.group_invites;
create policy chatter_block_ginv_insert
  on public.group_invites
  as restrictive
  for insert
  to authenticated
  with check (not public.is_blocked_between(from_acc, to_acc));

drop policy if exists chatter_block_moments_select on public.moments;
create policy chatter_block_moments_select
  on public.moments
  as restrictive
  for select
  to authenticated
  using (
    author_acc = (select public.my_acc())
    or not public.is_blocked_between((select public.my_acc()), author_acc)
  );
-- Chatter 账号恢复码表（2026-12-04）

create table if not exists public.account_recovery (
  user_id uuid primary key,
  account_id text unique not null,
  code_hash text not null,
  salt text not null,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

alter table public.account_recovery enable row level security;
revoke all on public.account_recovery from public, anon, authenticated;

commit;

-- 中文检查表（10 项全为“是”即表示全部生效）
select '1. 未登录访客已无法读取用户资料表' as 检查项,
       case when not has_table_privilege('anon', 'public.profiles', 'SELECT')
             and not exists (
               select 1 from information_schema.column_privileges
               where grantee = 'anon' and table_schema = 'public' and table_name = 'profiles' and privilege_type = 'SELECT'
             ) then '是' else '否' end as 结果
union all
select '2. 用户资料表已开启被踢会话拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'profiles' and policyname = 'chatter_session_alive') then '是' else '否' end
union all
select '3. 搜索规则表已开启被踢会话拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'search_prefs' and policyname = 'chatter_session_alive') then '是' else '否' end
union all
select '4. 公开媒体桶已禁用带脚本矢量图上传',
       case when not exists (select 1 from storage.buckets where id = 'chat-media' and allowed_mime_types is not null and 'image/svg+xml' = any(allowed_mime_types)) then '是' else '否' end
union all
select '5. 黑名单表 user_blocks 已创建并开启行级安全',
       case when exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'user_blocks' and rowsecurity = true) then '是' else '否' end
union all
select '6. 拉黑/解除/查看黑名单 3 个接口已就绪',
       case when to_regprocedure('public.block_user(text)') is not null
             and to_regprocedure('public.unblock_user(text)') is not null
             and to_regprocedure('public.my_blocks()') is not null then '是' else '否' end
union all
select '7. 私聊发送已接入拉黑拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'messages' and policyname = 'chatter_block_dm_insert') then '是' else '否' end
union all
select '8. 好友申请已接入拉黑拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'friend_requests' and policyname = 'chatter_block_freq_insert') then '是' else '否' end
union all
select '9. 通话信令与群邀请已接入拉黑拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'signals' and policyname = 'chatter_block_signals_insert')
             and exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'group_invites' and policyname = 'chatter_block_ginv_insert') then '是' else '否' end
union all
select '10. 朋友圈可见性已接入拉黑拦截规则',
       case when exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'moments' and policyname = 'chatter_block_moments_select') then '是' else '否' end
union all
select '11. 恢复码表已创建并开启行级安全',
       case when exists (select 1 from pg_tables where schemaname = 'public' and tablename = 'account_recovery' and rowsecurity = true) then '是' else '否' end
union all
select '12. 恢复码表已收回客户端全部读写权限',
       case when not has_table_privilege('anon', 'public.account_recovery', 'SELECT')
             and not has_table_privilege('authenticated', 'public.account_recovery', 'SELECT') then '是' else '否' end;
