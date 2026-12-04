-- 运行前先暂停登记和调度，等最后一批发送结束。不会删除消息、会话、订阅或现有推送日志。
begin;
do $$
declare item record;
begin
  if to_regclass('cron.job') is not null then
    for item in select jobid from cron.job where jobname = 'chatter-push-recovery' loop
      perform cron.unschedule(item.jobid);
    end loop;
  end if;
end $$;
drop trigger if exists chatter_push_enqueue on public.messages;
drop function if exists public.chatter_push_claim(uuid,text,text,text);
drop function if exists public.chatter_push_finish(text,uuid,text[],text[]);
drop function if exists public.chatter_push_authorize(text);
do $$
begin
  if to_regprocedure('chatter_push_private.push_job(uuid,text,text,text)') is not null then
    drop function public.push_job(uuid,text,text,text);
    alter function chatter_push_private.push_job(uuid,text,text,text) set schema public;
  end if;
  if to_regclass('chatter_push_private.queue') is not null then
    drop function if exists chatter_push_private.prepare(chatter_push_private.queue);
  end if;
end $$;
drop function if exists chatter_push_private.tick(text);
drop function if exists chatter_push_private.enqueue();
drop function if exists chatter_push_private.device_id(text,text,text,text);
drop table if exists chatter_push_private.tickets;
drop table if exists chatter_push_private.queue;
drop schema if exists chatter_push_private;
commit;
