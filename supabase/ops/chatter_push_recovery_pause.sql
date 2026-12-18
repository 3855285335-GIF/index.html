-- 暂停后只走原有的通知请求。正在网络上传输的最后一批可能仍送达。
begin;
alter table public.messages disable trigger chatter_push_enqueue;
do $$
declare item record;
begin
  if to_regclass('cron.job') is not null then
    for item in select jobid from cron.job where jobname = 'chatter-push-recovery' loop
      perform cron.unschedule(item.jobid);
    end loop;
  end if;
end $$;
truncate chatter_push_private.queue, chatter_push_private.tickets;
commit;
