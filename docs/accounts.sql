-- Zombie Idle accounts: games saved to a player's account (email + password sign-in, Supabase Auth).
-- Run once in Supabase → SQL Editor → New query. Safe to run again.
--
-- Each signed-in player can only see and change their own games: row-level security checks the signed-in account
-- (auth.uid()) on every read, and writes go through account_backup, which uses the account from the sign-in token.
create table if not exists public.account_saves (
  user_id uuid not null references auth.users (id) on delete cascade,
  save_id uuid not null,                       -- the game's own id (one account can hold several games)
  save text not null check (char_length(save) between 1 and 300000),
  play_sec numeric not null default 0,
  meta jsonb not null default '{}'::jsonb,     -- what the list shows: commander name, best horde, prestiges
  updated_at timestamptz not null default now(),
  primary key (user_id, save_id)
);
alter table public.account_saves enable row level security;
drop policy if exists "read own games" on public.account_saves;
create policy "read own games" on public.account_saves for select to authenticated using (user_id = auth.uid());
drop policy if exists "delete own games" on public.account_saves;
create policy "delete own games" on public.account_saves for delete to authenticated using (user_id = auth.uid());
revoke all on public.account_saves from anon, authenticated;
grant select, delete on public.account_saves to authenticated;

-- Save a game to the signed-in account. Returns 'ok', 'rate' (saved less than 20 s ago) or 'older' (the account
-- already holds this game further along; an older copy never overwrites it).
create or replace function public.account_backup(p_save_id uuid, p_save text, p_play numeric, p_meta jsonb)
returns text language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid(); row public.account_saves; m jsonb := '{}'::jsonb;
begin
  if uid is null then raise exception 'not signed in'; end if;
  if char_length(coalesce(p_save, '')) not between 1 and 300000 then raise exception 'bad save'; end if;
  if jsonb_typeof(p_meta) = 'object' then
    m := jsonb_build_object('name', left(coalesce(p_meta->>'name', ''), 16),
      'best', least(greatest(coalesce((p_meta->>'best')::numeric, 0), 0), 1e9),
      'runs', least(greatest(coalesce((p_meta->>'runs')::numeric, 0), 0), 1e9));
  end if;
  if (select count(*) from public.account_saves where user_id = uid) >= 20
     and not exists (select 1 from public.account_saves where user_id = uid and save_id = p_save_id) then
    raise exception 'too many games';
  end if;
  select * into row from public.account_saves where user_id = uid and save_id = p_save_id;
  if not found then
    insert into public.account_saves (user_id, save_id, save, play_sec, meta) values (uid, p_save_id, p_save, coalesce(p_play, 0), m);
    return 'ok';
  end if;
  if row.updated_at > now() - interval '20 seconds' then return 'rate'; end if;
  if coalesce(p_play, 0) < row.play_sec - 1 then return 'older'; end if;
  update public.account_saves set save = p_save, play_sec = coalesce(p_play, 0), meta = m, updated_at = now()
    where user_id = uid and save_id = p_save_id;
  return 'ok';
end $$;
revoke all on function public.account_backup from public;
grant execute on function public.account_backup to authenticated;
