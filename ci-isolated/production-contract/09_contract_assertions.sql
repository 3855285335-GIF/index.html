-- Additional CI-only contract tests; no production data or connection.
-- The original test suite runs independently and is never replaced by this file.
begin;
do $test$
declare
  a uuid := '91aa0000-0000-4000-8000-000000000001';
  b uuid := '91aa0000-0000-4000-8000-000000000002';
  c uuid := '91aa0000-0000-4000-8000-000000000003';
  mid uuid := '91aa0000-0000-4000-8000-000000000004';
  sid uuid := '91aa0000-0000-4000-8000-000000000005';
  obj uuid;
  n integer;
  denied boolean;
  path text := 'alice_contract/photo.jpg';
begin
  if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='messages' and column_name='id' and udt_name='uuid')
     or not exists(select 1 from information_schema.columns where table_schema='public' and table_name='profiles' and column_name='kick_at' and udt_name='timestamptz')
     or to_regprocedure('public.can_see_moment(uuid,text)') is null
     or to_regprocedure('public.can_see_moment(uuid)') is not null
     or to_regclass('public.user_blocks') is null
     or to_regclass('public.blocks') is not null
  then raise exception 'FAIL: fixture structural contract'; end if;
  insert into auth.users(id,email) values
    (a,'alice_contract@test.local'),(b,'bob_contract@test.local'),(c,'carol_contract@test.local');
  insert into public.profiles(id,account_id,nickname) values
    (a,'alice_contract','Alice'),(b,'bob_contract','Bob'),(c,'carol_contract','Carol');
  insert into public.friendships(owner_acc,friend_acc) values
    ('alice_contract','bob_contract'),('bob_contract','alice_contract');
  insert into public.moments(id,author_acc,body,images,visibility)
    values(mid,'alice_contract','synthetic',jsonb_build_array('priv://chat-media-private/'||path),'friends');
  update public.app_config set value='{"private_media_read":true,"private_media_upload":true,"shared_space_enabled":true,"shared_plans_enabled":true}'::jsonb where key='phase2_flags';
  if not found then raise exception 'FAIL: test flags not initialized'; end if;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',a,'role','authenticated')::text,true);
  set local role authenticated;
  if public.session_alive() is distinct from true or public.my_acc() is distinct from 'alice_contract' then
    raise exception 'FAIL: legacy session fallback';
  end if;
  obj:=public.register_media_upload(path,'moment',null,mid,null,'primary','image/jpeg',32);
  reset role;
  insert into storage.objects(bucket_id,name,owner,metadata) values
    ('chat-media-private',path,a,'{"size":32,"mimetype":"image/jpeg"}'::jsonb);
  set local role authenticated;
  perform public.commit_media_reference(obj,'moment',mid::text);
  reset role;
  if not exists(select 1 from public.media_objects where id=obj and state='referenced' and moment_id=mid and ref_target_id=mid::text) then
    raise exception 'FAIL: moment upload/commit did not bind';
  end if;
  -- Real service-only signing check: no bypass of audience settings.
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  set local role service_role;
  if public.chatter_media_sign_check(path,'alice_contract') is distinct from true
     or public.chatter_media_sign_check(path,'bob_contract') is distinct from true
     or public.chatter_media_sign_check(path,'carol_contract') is distinct from false then
    raise exception 'FAIL: owner/friend/nonfriend signing';
  end if;
  reset role;
  update public.moments set hidden_from=array['bob_contract'] where id=mid;
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: hidden_from'; end if;
  reset role;
  update public.moments set hidden_from=null,visible_to=array['alice_contract'] where id=mid;
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: visible_to'; end if;
  reset role;
  update public.moments set visible_to=null where id=mid;
  insert into public.moment_audience(moment_id,only_accs,hide_accs) values(mid,array['alice_contract'],null);
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: audience only'; end if;
  reset role;
  update public.moment_audience set only_accs=null,hide_accs=array['bob_contract'] where moment_id=mid;
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: audience hide'; end if;
  reset role;
  delete from public.moment_audience where moment_id=mid;
  update public.friendships set hide_moments=true where owner_acc='alice_contract' and friend_acc='bob_contract';
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: friendship hide_moments'; end if;
  reset role;
  update public.friendships set hide_moments=false where owner_acc='alice_contract' and friend_acc='bob_contract';
  update public.moments set visibility='private' where id=mid;
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false
     or public.chatter_media_sign_check(path,'alice_contract') is distinct from true then raise exception 'FAIL: private visibility'; end if;
  reset role;
  update public.moments set visibility='friends' where id=mid;
  -- Authenticated caller cannot submit arbitrary actor to the service-only RPC.
  perform set_config('request.jwt.claims',jsonb_build_object('sub',b,'role','authenticated')::text,true);
  set local role authenticated;
  if public.can_see_moment(mid,'alice_contract') is distinct from false then raise exception 'FAIL: actor spoof'; end if;
  select count(*) into n from public.media_objects where id=obj;
  if n<>1 then raise exception 'FAIL: authorized reader RLS'; end if;
  denied:=false;
  begin
    perform public.chatter_media_sign_check(path,'alice_contract');
  exception when insufficient_privilege then denied:=true;
  end;
  if not denied then raise exception 'FAIL: service-only RPC execute'; end if;
  reset role;
  -- Missing and malformed session IDs must fail, including row-level reads.
  perform set_config('request.jwt.claims',jsonb_build_object('sub',b,'role','authenticated','session_id',sid)::text,true);
  set local role authenticated;
  if public.session_alive() is distinct from false or public.my_acc() is not null then raise exception 'FAIL: absent session'; end if;
  select count(*) into n from public.media_objects where id=obj;
  if n<>0 then raise exception 'FAIL: revoked-session RLS'; end if;
  reset role;
  perform set_config('request.jwt.claims',jsonb_build_object('sub',b,'role','authenticated','session_id','invalid')::text,true);
  set local role authenticated;
  if public.session_alive() is distinct from false then raise exception 'FAIL: malformed session'; end if;
  reset role;
  -- Restore service context; deletion must revoke future signatures for a nonowner.
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  delete from public.moments where id=mid;
  set local role service_role;
  if public.chatter_media_sign_check(path,'bob_contract') is distinct from false then raise exception 'FAIL: deleted moment'; end if;
  reset role;
  raise notice 'PASS: UUID schema, session rejection, moment upload, audience, RLS and signing contract';
end
$test$;
rollback;
