-- 管理员明确批准启用、且两个新版服务器函数均已部署时才运行。
-- pg_cron 1.6 及以上支持秒级间隔。该项目已安装 pg_cron，第一次启用需安装 pg_net。
begin;
do $$
declare
  previously_installed boolean := exists(select from pg_extension where extname = 'pg_net');
  app_role name;
begin
  if not previously_installed then
    create extension if not exists pg_net with schema extensions;
    -- 新扩展专用于后台任务。保留安装者/任务所有者的权限，不向普通数据库角色开放网络调用。
    grant usage on schema net to current_user;
    grant execute on all functions in schema net to current_user;
    grant all on table net.http_request_queue to current_user;
    grant usage on all sequences in schema net to current_user;
    revoke all on schema net from public, anon, authenticated;
    revoke execute on all functions in schema net from public, anon, authenticated;
    revoke all on table net.http_request_queue from public, anon, authenticated;
  end if;

  -- 如扩展已被其他业务使用，先检查有效权限。此分支不会更改任何原有授权。
  foreach app_role in array array['anon','authenticated'] loop
    if has_schema_privilege(app_role,'net','usage') and (
      has_column_privilege(app_role,'net.http_request_queue','headers','select')
      or has_table_privilege(app_role,'net.http_request_queue','insert,update,delete,truncate')
      or exists(select from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'net' and p.proname in ('http_get','http_post','http_delete')
          and has_function_privilege(app_role,p.oid,'execute'))
    ) then
      raise exception '已有网络扩展向应用角色开放了网络调用或待发请求表；请先审阅其他业务依赖与授权，再启用补推';
    end if;
  end loop;
  if not has_schema_privilege(current_user,'net','usage') or not exists(
    select from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'net' and p.proname = 'http_post' and has_function_privilege(current_user,p.oid,'execute')
  ) then
    raise exception '定时任务所有者缺少网络请求权限';
  end if;
end $$;
select cron.schedule('chatter-push-recovery','10 seconds',
  $job$select chatter_push_private.tick('https://uaoiqbxptnbrvkzjwguc.supabase.co/functions/v1/chatter-push-worker')$job$);
alter table public.messages enable trigger chatter_push_enqueue;
commit;
