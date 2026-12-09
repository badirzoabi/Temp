-- =====================================================================
-- Temp: database setup for Supabase (free plan, no card needed).
-- Paste this whole file into: Supabase dashboard -> SQL Editor -> New query -> Run.
-- It is safe to run again, but it DROPS all chats. To update a running setup use upgrade-2-guest-chats.sql.
-- =====================================================================

create extension if not exists pg_cron;

-- --------------------------------------------------------------- tables
drop table if exists public.trash_files, public.redeem_attempts, public.codes,
  public.messages, public.chat_guests, public.chats cascade;

create table public.chats (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references auth.users on delete cascade,
  owner_name  text not null default '' check (char_length(owner_name) <= 60),
  name        text not null check (char_length(name) between 1 and 60),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '24 hours'
);
create index on public.chats (owner_id);
create index on public.chats (expires_at);

-- devices that unlocked a chat with a code
create table public.chat_guests (
  chat_id    uuid not null references public.chats on delete cascade,
  user_id    uuid not null references auth.users on delete cascade,
  label      text not null default 'Device',
  joined_at  timestamptz not null default now(),
  primary key (chat_id, user_id)
);
create index on public.chat_guests (user_id);

create table public.messages (
  id            uuid primary key default gen_random_uuid(),
  chat_id       uuid not null references public.chats on delete cascade,
  sender_id     uuid not null default auth.uid(),
  sender_label  text not null default '' check (char_length(sender_label) <= 80),
  kind          text not null check (kind in ('text', 'file')),
  body          text check (char_length(body) <= 50000),
  file_name     text check (char_length(file_name) <= 200),
  file_size     bigint,
  content_type  text,
  storage_path  text,
  created_at    timestamptz not null default now(),
  check ((kind = 'text' and body is not null and char_length(body) > 0)
      or (kind = 'file' and file_name is not null and storage_path is not null))
);
create index on public.messages (chat_id, created_at);

-- one-time device codes (10 minutes)
create table public.codes (
  code        text primary key check (code ~ '^[A-Z2-9]{8}$'),
  chat_id     uuid not null references public.chats on delete cascade,
  owner_id    uuid not null default auth.uid(),
  expires_at  timestamptz not null default now() + interval '10 minutes'
);

create table public.redeem_attempts (
  user_id  uuid not null,
  at       timestamptz not null default now()
);
create index on public.redeem_attempts (user_id, at);

-- files of deleted/expired chats, removed from Storage by the owner's app on next open
create table public.trash_files (
  path      text primary key,
  owner_id  uuid not null
);

-- --------------------------------------------------------------- helpers
create or replace function public.is_owner(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from chats where id = c and owner_id = auth.uid());
$$;

create or replace function public.is_live(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from chats where id = c and expires_at > now());
$$;

-- owner (always) or a guest device (only while the chat is live)
create or replace function public.is_member(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from chats where id = c and owner_id = auth.uid())
      or exists (select 1 from chat_guests g join chats ch on ch.id = g.chat_id
                 where g.chat_id = c and g.user_id = auth.uid() and ch.expires_at > now());
$$;

create or replace function public.is_google_user() returns boolean
language sql stable as $$
  select auth.uid() is not null and coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false;
$$;

-- who may create a chat with this expiry: Google users up to 24h; no-account (guest)
-- devices up to 6h and at most 2 live chats at a time
create or replace function public.can_create_chat(p_expires timestamptz) returns boolean
language sql stable security definer set search_path = public as $$
  select auth.uid() is not null and case
    when public.is_google_user() then p_expires <= now() + interval '25 hours'
    else p_expires <= now() + interval '6 hours 5 minutes'
         and (select count(*) from chats where owner_id = auth.uid() and expires_at > now()) < 2
  end;
$$;

-- chats created without an account may hold at most 200 MB of files
create or replace function public.chat_has_room(c uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from chats ch where ch.id = c and (
      not exists (select 1 from auth.users u where u.id = ch.owner_id and u.is_anonymous)
      or coalesce((select sum((o.metadata ->> 'size')::bigint) from storage.objects o
                    where o.bucket_id = 'temp' and o.name like c::text || '/%'), 0) < 200 * 1024 * 1024));
$$;

-- hand out leftover files of deleted chats to any app for removal from Storage
-- (their chats are gone, so nobody can read them any more; paths hold no file names)
create or replace function public.claim_trash(p_limit int default 100) returns setof text
language sql volatile security definer set search_path = public as $$
  delete from trash_files where path in (select path from trash_files limit least(greatest(p_limit, 1), 500))
  returning path;
$$;
revoke execute on function public.claim_trash(int) from public, anon;

-- safe cast of the first folder of a storage path to uuid
create or replace function public.path_chat(p text) returns uuid
language plpgsql immutable as $$
begin
  return split_part(p, '/', 1)::uuid;
exception when others then
  return null;
end;
$$;

-- --------------------------------------------------------------- API access
-- Explicit grants (needed when "Grant API access to new tables automatically" is off).
-- What each signed-in user may actually see/do is limited by the RLS policies below.
grant usage on schema public to anon, authenticated;
grant select, delete on public.chats to authenticated;
grant select, delete on public.chat_guests to authenticated;
grant select, insert, delete on public.messages to authenticated;
grant insert on public.codes to authenticated;
grant select, delete on public.trash_files to authenticated;
grant execute on function public.is_owner(uuid), public.is_live(uuid), public.is_member(uuid),
  public.is_google_user(), public.path_chat(text), public.can_create_chat(timestamptz),
  public.chat_has_room(uuid), public.claim_trash(int) to authenticated;

-- --------------------------------------------------------------- row level security
alter table public.chats           enable row level security;
alter table public.chat_guests     enable row level security;
alter table public.messages        enable row level security;
alter table public.codes           enable row level security;
alter table public.redeem_attempts enable row level security;
alter table public.trash_files     enable row level security;

-- chats
create policy "chats: members read" on public.chats for select
  using (owner_id = auth.uid() or public.is_member(id));
create policy "chats: create" on public.chats for insert
  with check (owner_id = auth.uid() and public.can_create_chat(expires_at));
create policy "chats: owner updates" on public.chats for update
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid() and expires_at <= now() +
              case when public.is_google_user() then interval '25 hours' else interval '6 hours 5 minutes' end);
create policy "chats: owner deletes" on public.chats for delete
  using (owner_id = auth.uid());
-- only name / expiry can be changed, never owner or creation time
revoke insert, update on public.chats from anon, authenticated;
grant insert (name, owner_name, expires_at) on public.chats to authenticated;
grant update (name, expires_at) on public.chats to authenticated;

-- guest devices: added only by redeem_code(); owner can remove any, a device can remove itself
create policy "guests: read" on public.chat_guests for select
  using (user_id = auth.uid() or public.is_owner(chat_id));
create policy "guests: remove" on public.chat_guests for delete
  using (user_id = auth.uid() or public.is_owner(chat_id));
revoke insert, update on public.chat_guests from anon, authenticated;

-- messages
create policy "messages: members read" on public.messages for select
  using (public.is_member(chat_id));
create policy "messages: members send while live" on public.messages for insert
  with check (public.is_member(chat_id) and public.is_live(chat_id) and sender_id = auth.uid()
              and (kind = 'text' or storage_path like chat_id::text || '/%'));
create policy "messages: sender or owner deletes" on public.messages for delete
  using (sender_id = auth.uid() or public.is_owner(chat_id));
revoke update on public.messages from anon, authenticated;

-- codes: owner creates; nobody can read them (only redeem_code() looks them up)
create policy "codes: owner creates" on public.codes for insert
  with check (owner_id = auth.uid() and public.is_owner(chat_id)
              and expires_at <= now() + interval '11 minutes');

-- trash: owner sees and clears own leftovers
create policy "trash: owner" on public.trash_files for select using (owner_id = auth.uid());
create policy "trash: owner clears" on public.trash_files for delete using (owner_id = auth.uid());

-- --------------------------------------------------------------- redeem a code
create or replace function public.redeem_code(p_code text, p_label text)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_code  codes;
  v_chat  chats;
  v_tries int;
begin
  if auth.uid() is null then
    return json_build_object('error', 'Sign in first.');
  end if;
  -- at most 10 attempts per 15 minutes per device (anonymous sign-ups are also rate limited per IP)
  select count(*) into v_tries from redeem_attempts
   where user_id = auth.uid() and at > now() - interval '15 minutes';
  if v_tries >= 10 then
    return json_build_object('error', 'Too many attempts. Try again in 15 minutes.');
  end if;
  insert into redeem_attempts (user_id) values (auth.uid());

  p_code := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  delete from codes where code = p_code and expires_at > now() returning * into v_code; -- single use
  if v_code.code is null then
    return json_build_object('error', 'Wrong or expired code. Make a new one on your signed-in device.');
  end if;

  select * into v_chat from chats where id = v_code.chat_id and expires_at > now();
  if v_chat.id is null then
    return json_build_object('error', 'This chat has expired.');
  end if;

  if v_chat.owner_id <> auth.uid() then
    insert into chat_guests (chat_id, user_id, label)
    values (v_chat.id, auth.uid(), left(coalesce(nullif(p_label, ''), 'Device'), 60))
    on conflict (chat_id, user_id) do update set label = excluded.label;
  end if;
  return json_build_object('chat_id', v_chat.id, 'name', v_chat.name);
end;
$$;
revoke execute on function public.redeem_code(text, text) from public, anon;
grant execute on function public.redeem_code(text, text) to authenticated;

-- --------------------------------------------------------------- file leftovers
-- When a chat is deleted (by the owner or by expiry), remember its files so the
-- owner's app can remove them from Storage (SQL may not delete Storage files directly).
create or replace function public.chat_to_trash() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into trash_files (path, owner_id)
  select storage_path, old.owner_id from messages
   where chat_id = old.id and kind = 'file'
  on conflict do nothing;
  return old;
end;
$$;
create trigger chats_to_trash before delete on public.chats
  for each row execute function public.chat_to_trash();

-- --------------------------------------------------------------- live updates
do $$ begin
  alter publication supabase_realtime add table public.chats, public.chat_guests, public.messages;
exception when others then null; end $$;

-- --------------------------------------------------------------- storage bucket (private, 50 MB/file)
insert into storage.buckets (id, name, public, file_size_limit)
values ('temp', 'temp', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;

drop policy if exists "temp: members read"   on storage.objects;
drop policy if exists "temp: members upload" on storage.objects;
drop policy if exists "temp: members delete" on storage.objects;

create policy "temp: members read" on storage.objects for select to authenticated
  using (bucket_id = 'temp' and public.is_member(public.path_chat(name)));
create policy "temp: members upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'temp' and public.is_member(public.path_chat(name)) and public.is_live(public.path_chat(name))
              and public.chat_has_room(public.path_chat(name)));
-- members delete; anyone may remove files whose chat no longer exists (leftovers)
create policy "temp: members delete" on storage.objects for delete to authenticated
  using (bucket_id = 'temp' and (
    public.is_member(public.path_chat(name))
    or not exists (select 1 from public.chats c where c.id = public.path_chat(name))));

-- --------------------------------------------------------------- automatic cleanup every 15 minutes
do $$ begin perform cron.unschedule('temp-cleanup'); exception when others then null; end $$;
select cron.schedule('temp-cleanup', '*/15 * * * *', $job$
  delete from public.chats where expires_at < now();
  delete from public.codes where expires_at < now();
  delete from public.redeem_attempts where at < now() - interval '1 hour';
  -- guest (anonymous) sessions that no longer have any chat
  delete from auth.users u
   where u.is_anonymous and u.created_at < now() - interval '1 day'
     and not exists (select 1 from public.chat_guests g where g.user_id = u.id)
     and not exists (select 1 from public.chats c where c.owner_id = u.id);
$job$);
