-- Zombie Idle cloud save backups. Run once in Supabase → SQL Editor → New query. Safe to run again.
--
-- Every save backs itself up here every few minutes (and when the app is closed), under its own random id and key.
-- The key is only stored hashed. Nobody can read the table through the game's public key: the only ways in are the
-- two functions below, and both need the save's key. Players restore with their recovery code (id + key), shown in
-- Settings → Saves.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.save_backups (
  id uuid primary key,
  key_hash text not null,
  save text not null check (char_length(save) between 1 and 300000),
  play_sec numeric not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.save_backups enable row level security;   -- no policies: no direct reads or writes at all
revoke all on public.save_backups from anon, authenticated;

-- Back up a save. Returns 'ok', 'rate' (backed up less than 20 s ago) or 'older' (the cloud already holds this game
-- further along, so an older copy, e.g. a restored backup slot, never overwrites it).
create or replace function public.backup_save(p_id uuid, p_key text, p_save text, p_play numeric)
returns text language plpgsql security definer set search_path = public as $$
declare row public.save_backups; h text;
begin
  if char_length(coalesce(p_key, '')) < 20 then raise exception 'bad key'; end if;
  if char_length(coalesce(p_save, '')) not between 1 and 300000 then raise exception 'bad save'; end if;
  h := encode(extensions.digest(p_key, 'sha256'), 'hex');
  select * into row from public.save_backups where id = p_id;
  if not found then
    insert into public.save_backups (id, key_hash, save, play_sec) values (p_id, h, p_save, coalesce(p_play, 0));
    return 'ok';
  end if;
  if row.key_hash <> h then raise exception 'not your save'; end if;
  if row.updated_at > now() - interval '20 seconds' then return 'rate'; end if;
  if coalesce(p_play, 0) < row.play_sec - 1 then return 'older'; end if;
  update public.save_backups set save = p_save, play_sec = coalesce(p_play, 0), updated_at = now() where id = p_id;
  return 'ok';
end $$;

-- Fetch a backup with its recovery code (id + key).
create or replace function public.load_save(p_id uuid, p_key text)
returns table (save text, play_sec numeric, updated_at timestamptz) language plpgsql security definer set search_path = public as $$
begin
  return query select b.save, b.play_sec, b.updated_at from public.save_backups b
    where b.id = p_id and b.key_hash = encode(extensions.digest(coalesce(p_key, ''), 'sha256'), 'hex');
end $$;

revoke all on function public.backup_save from public;
revoke all on function public.load_save from public;
grant execute on function public.backup_save to anon, authenticated;
grant execute on function public.load_save to anon, authenticated;
