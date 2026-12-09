-- =====================================================================
-- Temp upgrade 2: "Continue without account" (guest devices may create chats).
-- Keeps all existing chats. Paste into Supabase -> SQL Editor -> New query -> Run.
-- Safe to run more than once.
-- =====================================================================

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

grant execute on function public.can_create_chat(timestamptz), public.chat_has_room(uuid),
  public.claim_trash(int) to authenticated;

drop policy if exists "chats: google users create" on public.chats;
drop policy if exists "chats: create" on public.chats;
create policy "chats: create" on public.chats for insert
  with check (owner_id = auth.uid() and public.can_create_chat(expires_at));

drop policy if exists "chats: owner updates" on public.chats;
create policy "chats: owner updates" on public.chats for update
  using (owner_id = auth.uid())
  with check (owner_id = auth.uid() and expires_at <= now() +
              case when public.is_google_user() then interval '25 hours' else interval '6 hours 5 minutes' end);

drop policy if exists "codes: owner creates" on public.codes;
create policy "codes: owner creates" on public.codes for insert
  with check (owner_id = auth.uid() and public.is_owner(chat_id)
              and expires_at <= now() + interval '11 minutes');

drop policy if exists "temp: members upload" on storage.objects;
create policy "temp: members upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'temp' and public.is_member(public.path_chat(name)) and public.is_live(public.path_chat(name))
              and public.chat_has_room(public.path_chat(name)));

drop policy if exists "temp: members delete" on storage.objects;
create policy "temp: members delete" on storage.objects for delete to authenticated
  using (bucket_id = 'temp' and (
    public.is_member(public.path_chat(name))
    or not exists (select 1 from public.chats c where c.id = public.path_chat(name))));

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
