#!/usr/bin/env python3
"""CI-only fixture adapter. Never execute against a connected production database.
Original archives and migration SQL are immutable. All rewritten accounts/IDs are synthetic.
Production metadata defines the tested contract, not a full copy of production DDL."""
import re
import sys
import uuid
from pathlib import Path

root = Path(sys.argv[1]).resolve()
mode = sys.argv[2]
assert mode in ("pg", "fullstack")
assert root.is_dir()
base = root / ("staging_ci/00_base_chatter_staging_schema.sql" if mode == "pg" else "supabase_e2e/00_chatter_business_base_for_supabase.sql")
s = base.read_text()
def once(text, old, new):
    assert text.count(old) == 1, f"Unexpected fixture contract: {old[:80]}"
    return text.replace(old, new, 1)
def function(text, name, replacement):
    pattern = r"create or replace function public\." + name + r"\(.*?\$\$;"
    text, n = re.subn(pattern, lambda _: replacement.strip(), text, flags=re.I|re.S)
    assert n == 1, f"Expected exactly one fixture function {name}, got {n}"
    return text

s = once(s, "kick_at bigint default 0,", "kick_at timestamptz,")
s = once(s, "id text primary key,\n  conv_key text not null,", "id uuid primary key default gen_random_uuid(),\n  conv_key text not null,")
s = once(s, "body text not null default '',", "body text,")
s = s.replace("public.blocks", "public.user_blocks")
s = once(s, "select case when a <= b then a || '|' || b else b || '|' || a end;", """select case when (a collate "C") < (b collate "C") then a || '::' || b else b || '::' || a end;""") if "select case when a <= b then a || '|' || b else b || '|' || a end;" in s else s
if mode == "pg":
    s += """
-- Synthetic session inventory only; never replace the official auth schema.
create table auth.sessions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade
);
"""
s += """
-- Synthetic audience contract based on verified column names and behavior.
alter table public.friendships add column hide_moments boolean not null default false;
alter table public.moments add column visible_to text[], add column hidden_from text[];
create table public.moment_audience (
  moment_id uuid primary key references public.moments(id) on delete cascade,
  only_accs text[], hide_accs text[], updated_at timestamptz not null default now()
);
alter table public.moment_audience enable row level security;
"""
s = function(s, "my_kick_at", """
create or replace function public.my_kick_at()
returns timestamptz language sql stable security definer set search_path = '' as $$
  select p.kick_at from public.profiles p where p.id = auth.uid();
$$;
""")
s = function(s, "session_alive", """
create or replace function public.session_alive()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  session_text text := nullif(auth.jwt()->>'session_id','');
begin
  if actor is null then return false; end if;
  -- Match the verified legacy no-session-id compatibility branch.
  if session_text is null then return true; end if;
  return exists(select 1 from auth.sessions x where x.id = session_text::uuid and x.user_id = actor);
exception when invalid_text_representation then return false;
end;
$$;
""")
s = function(s, "my_acc", """
create or replace function public.my_acc()
returns text language sql stable security definer set search_path = '' as $$
  select account_id from public.profiles where id = auth.uid() and public.session_alive();
$$;
""")
s = function(s, "can_see_moment", """
create or replace function public.can_see_moment(p_moment uuid, p_acc text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_acc is not null
    and (coalesce(auth.jwt()->>'role','') not in ('anon','authenticated') or p_acc = public.my_acc())
    and exists (
      select 1 from public.moments m where m.id=p_moment
      and (m.author_acc=p_acc or (
        m.visibility='friends'
        and exists (select 1 from public.friendships f where f.owner_acc=p_acc and f.friend_acc=m.author_acc)
        and (m.visible_to is null or p_acc=any(m.visible_to))
        and not (p_acc=any(coalesce(m.hidden_from,array[]::text[])))
        and not exists (select 1 from public.friendships f where f.owner_acc=m.author_acc and f.friend_acc=p_acc and f.hide_moments)
        and not exists (select 1 from public.moment_audience a where a.moment_id=m.id and
           ((a.only_accs is not null and not (p_acc=any(a.only_accs))) or p_acc=any(coalesce(a.hide_accs,array[]::text[]))))
      ))
    );
$$;
""")
s = once(s, "public.can_see_moment(uuid) to", "public.can_see_moment(uuid, text) to")
# Ensure the mock session table exists before the function definitions are evaluated.
if mode == "pg":
    session_sql = """create table auth.sessions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade
);"""
    s = once(s, session_sql, "")
    s = once(s, "create or replace function auth.jwt()", session_sql+"\n\ncreate or replace function auth.jwt()")
# Audience relations and fields are installed before the SQL-language helper is parsed.
audience = """alter table public.friendships add column hide_moments boolean not null default false;
alter table public.moments add column visible_to text[], add column hidden_from text[];
create table public.moment_audience (
  moment_id uuid primary key references public.moments(id) on delete cascade,
  only_accs text[], hide_accs text[], updated_at timestamptz not null default now()
);
alter table public.moment_audience enable row level security;"""
s = once(s, audience, "")
s = once(s, "create or replace function public.can_see_moment(", audience+"\n\ncreate or replace function public.can_see_moment(")
# my_acc references session_alive, which is created later by the original fixture.
m = re.search(r"create or replace function public\.my_acc\(\).*?\$\$;",s,re.S|re.I)
assert m
my_acc = m.group(0)
s = once(s,my_acc,"")
s = once(s,"create or replace function public.conv_key_of(",my_acc+"\n\ncreate or replace function public.conv_key_of(")
base.write_text(s)
# Preserve all assertions. Only rewrite synthetic text message IDs to stable UUIDs,
# including the RPC text argument and post-rollback references.
files = [root/"staging_ci"/name for name in [
    "06_live_pg_rls_tests.sql","07_e2e_private_media_pg_tests.sql",
    "07b_seed_pre_rollback_state.sql","08_post_rollback_assertions.sql"] if (root/"staging_ci"/name).exists()]
if mode == "fullstack":
    files.append(root/"supabase_e2e/e2e_fullstack_private_media.mjs")
total=0
for p in files:
    txt=p.read_text()
    def repl(m):
        global total
        total += 1
        return "'" + str(uuid.uuid5(uuid.NAMESPACE_URL,"chatter-isolated-ci/"+m[1])) + "'"
    txt=re.sub(r"'(msg_(?:dm|wild|fwd|grp|legacy|rb|e2e)[a-zA-Z0-9_]*)'",repl,txt)
    p.write_text(txt)
assert total >= 12, "Message UUID fixture rewrite missing"
print(f"CI-only production-contract fixture prepared: {mode}; {total} message ID references mapped; original migration unchanged.")
