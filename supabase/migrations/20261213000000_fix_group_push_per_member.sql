-- 修复群消息推送两大隐患：
-- 1. 严格按「接收者本人」判断是否免打扰（绝不因发送者或某一位成员开了免打扰而拦掉全群）
-- 2. 群推送去重记录改为按「消息 + 成员」（g:<msg_id>:<acc>）逐人记账，避免推完 1 人后其余刚锁屏成员被 dup 拦截
begin;

create or replace function public.push_job(p_uid uuid, p_kind text, p_ref text, p_to text)
returns jsonb language plpgsql security definer set search_path = public as $fn$
declare
  me text; ck text;
  gid uuid; gname text; sender text; b text; h text;
  ttl integer := 86400;
  m record;
  subs jsonb;
  target_accs text[];
begin
  select account_id into me from public.profiles where id = p_uid;
  if me is null then return jsonb_build_object('skip', 'auth'); end if;

  -- 单聊 / 通话：按收件人本人免打扰判断
  if p_kind in ('msg', 'call', 'miss') and p_to is not null and p_to <> '' then
    ck := public.conv_key_of(me, p_to);
    if exists (select 1 from public.user_mutes um where um.owner_acc = p_to and um.conv_key = ck) then
      return jsonb_build_object('skip', 'muted');
    end if;
    if exists (select 1 from public.profiles pf where pf.account_id = p_to and coalesce(pf.mutes, '{}'::jsonb) ? ck) then
      return jsonb_build_object('skip', 'muted');
    end if;
    return public.push_job_base(p_uid, p_kind, p_ref, p_to);
  end if;

  -- 群消息：按成员逐个排除免打扰、75 秒内在线及已推过该成员的记录
  if p_kind = 'gmsg' then
    if p_to is null or left(p_to, 2) <> 'g:' then return jsonb_build_object('skip', 'to'); end if;
    begin gid := substring(p_to from 3)::uuid; exception when others then return jsonb_build_object('skip', 'to'); end;
    if not public.is_group_member(gid, me) then return jsonb_build_object('skip', 'member'); end if;

    select * into m from public.messages
     where id::text = p_ref and conv_key = p_to and from_acc = me
       and created_at > now() - interval '3 minutes';
    if not found then return jsonb_build_object('skip', 'ref'); end if;
    if m.type not in ('text', 'image', 'voice', 'sticker', 'video', 'file') then return jsonb_build_object('skip', 'type'); end if;

    select name into gname from public.chat_groups where id = gid;
    if gname is null then return jsonb_build_object('skip', 'ref'); end if;

    sender := coalesce(nullif(btrim((select nickname from public.profiles where account_id = me)), ''), me);
    b := case m.type
           when 'text'    then left(btrim(regexp_replace(regexp_replace(coalesce(m.body, ''), '^\u2063Q[^\u2063]*\u2063[^\u2063]*\u2063', ''), '[\s\u2063]+', ' ', 'g')), 120)
           when 'image'   then '[图片]'
           when 'voice'   then '[语音]'
           when 'sticker' then '[表情]'
           when 'video'   then '[视频]'
           else '[文件] ' || left(coalesce(m.body::jsonb ->> 'n', ''), 60)
         end;
    b := sender || '：' || b;
    h := sender || ' 发来一条群消息';

    with eligible as (
      select s.acc, s.endpoint, s.p256dh, s.auth, s.preview
        from public.push_subs s
        join public.chat_group_members gm on gm.account_id = s.acc
       where gm.group_id = gid
         and s.acc <> me
         and gm.joined_at <= m.created_at
         and not exists (
           select 1 from public.user_mutes um
            where um.owner_acc = s.acc and um.conv_key = 'g:' || gid
         )
         and not exists (
           select 1 from public.profiles pf
            where pf.account_id = s.acc and coalesce(pf.mutes, '{}'::jsonb) ? ('g:' || gid)
         )
         and not exists (
           select 1 from public.presence pr
            where pr.account_id = s.acc and pr.last_seen > now() - interval '75 seconds'
         )
         and not exists (
           select 1 from public.push_log pl
            where pl.ref = 'g:' || m.id::text || ':' || s.acc
         )
    )
    select
      jsonb_agg(jsonb_build_object('endpoint', endpoint, 'p256dh', p256dh, 'auth', auth, 'preview', preview)),
      array_agg(distinct acc)
      into subs, target_accs
      from eligible;

    if subs is null or array_length(target_accs, 1) is null then
      return jsonb_build_object('skip', 'nosub');
    end if;

    delete from public.push_log where at < now() - interval '1 hour';
    insert into public.push_log (ref, from_acc, to_acc)
    select 'g:' || m.id::text || ':' || a, me, a
      from unnest(target_accs) as a
    on conflict (ref) do nothing;

    return jsonb_build_object(
      'subs', subs, 'title', gname, 'body', b, 'hidden', h,
      'tag', 'g:' || gid, 'url', './#g=' || gid, 'ttl', ttl, 'kind', 'gmsg', 'from', me
    );
  end if;

  return public.push_job_base(p_uid, p_kind, p_ref, p_to);
end $fn$;

revoke all on function public.push_job(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.push_job(uuid, text, text, text) to service_role;

commit;
