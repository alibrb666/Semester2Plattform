-- =============================================================================
-- 20261217100000_security_baseline.sql
--
-- Final, versioned security state for all application tables:
--   * RLS enabled on all 8 tables
--   * no privileges for PUBLIC / anon; least privilege for authenticated
--   * every pre-existing policy on these tables is replaced by explicit policies
--     (TO authenticated, explicit USING and WITH CHECK)
--   * RESTRICTIVE policy: anonymous Supabase sessions never see application data
--   * profiles: column-level UPDATE only (name, settings, updated_at); no INSERT/DELETE
--     from clients. Profiles are created exclusively by handle_new_user().
--   * handle_new_user(): errors are no longer swallowed, hardened search_path
--   * user_id indexes for RLS performance (non-destructive)
--
-- Idempotent. No data is changed or deleted.
-- Run inside ONE transaction:  psql -v ON_ERROR_STOP=1 --single-transaction -f <file>
-- ADR: docs/adr/0004-row-level-security.md
-- =============================================================================

-- ---------------------------------------------------------------- preflight ---
do $$
declare
  t   text;
  req constant jsonb := '{
    "profiles":         ["id","name","settings","updated_at"],
    "subjects":         ["id","user_id","slug"],
    "sessions":         ["id","user_id"],
    "todos":            ["id","user_id"],
    "error_log":        ["id","user_id"],
    "mocks":            ["id","user_id"],
    "weekly_reviews":   ["id","user_id"],
    "ai_chat_messages": ["id","user_id"]
  }';
  c   text;
begin
  for t in select jsonb_object_keys(req) loop
    if to_regclass(format('public.%I', t)) is null then
      raise exception 'preflight: table public.% does not exist – schema differs from expectation, aborting', t;
    end if;
    for c in select jsonb_array_elements_text(req -> t) loop
      if not exists (select 1 from information_schema.columns
                      where table_schema = 'public' and table_name = t and column_name = c) then
        raise exception 'preflight: column public.%.% missing – aborting', t, c;
      end if;
    end loop;
    if t <> 'profiles' and (select data_type from information_schema.columns
        where table_schema='public' and table_name=t and column_name='user_id') <> 'uuid' then
      raise exception 'preflight: public.%.user_id is not uuid – aborting', t;
    end if;
  end loop;
  if to_regprocedure('auth.uid()') is null or to_regprocedure('auth.jwt()') is null then
    raise exception 'preflight: auth.uid()/auth.jwt() missing – not a Supabase database?';
  end if;
end $$;

-- -------------------------------------------- RLS, privileges, old policies ---
do $$
declare
  t   text;
  pol record;
begin
  foreach t in array array['profiles','subjects','sessions','todos','error_log',
                           'mocks','weekly_reviews','ai_chat_messages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
    for pol in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', pol.policyname, t);
    end loop;
  end loop;
end $$;

-- ------------------------------------------------------------------ grants ---
grant usage on schema public to authenticated;

grant select on table public.profiles to authenticated;
grant update (name, settings, updated_at) on table public.profiles to authenticated;

grant select, insert, update, delete on table
  public.subjects, public.sessions, public.todos, public.error_log,
  public.mocks, public.weekly_reviews
  to authenticated;

grant select, insert, delete on table public.ai_chat_messages to authenticated;

-- Future objects in public are NOT exposed automatically (applies to objects created by
-- the role running this migration, i.e. postgres).
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

-- ---------------------------------------------------------------- policies ---
-- Helper expression used everywhere: (select auth.uid()) – evaluated once per statement.

create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = (select auth.uid()));

create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

do $$
declare
  t text;
begin
  foreach t in array array['subjects','sessions','todos','error_log','mocks','weekly_reviews'] loop
    execute format($f$create policy %1$s_select_own on public.%1$I
      for select to authenticated using (user_id = (select auth.uid()))$f$, t);
    execute format($f$create policy %1$s_insert_own on public.%1$I
      for insert to authenticated with check (user_id = (select auth.uid()))$f$, t);
    execute format($f$create policy %1$s_update_own on public.%1$I
      for update to authenticated
      using (user_id = (select auth.uid()))
      with check (user_id = (select auth.uid()))$f$, t);
    execute format($f$create policy %1$s_delete_own on public.%1$I
      for delete to authenticated using (user_id = (select auth.uid()))$f$, t);
  end loop;
end $$;

create policy ai_chat_messages_select_own on public.ai_chat_messages
  for select to authenticated using (user_id = (select auth.uid()));
create policy ai_chat_messages_insert_own on public.ai_chat_messages
  for insert to authenticated with check (user_id = (select auth.uid()));
create policy ai_chat_messages_delete_own on public.ai_chat_messages
  for delete to authenticated using (user_id = (select auth.uid()));

-- RESTRICTIVE: combined with AND. Anonymous Supabase users (is_anonymous claim) get nothing.
do $$
declare
  t text;
begin
  foreach t in array array['profiles','subjects','sessions','todos','error_log',
                           'mocks','weekly_reviews','ai_chat_messages'] loop
    execute format($f$create policy %1$s_deny_anonymous on public.%1$I
      as restrictive for all to authenticated
      using (coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false)
      with check (coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false)$f$, t);
  end loop;
end $$;

-- ----------------------------------------------------------------- indexes ---
create index if not exists subjects_user_id_idx       on public.subjects (user_id);
create index if not exists sessions_user_id_idx       on public.sessions (user_id);
create index if not exists todos_user_id_idx          on public.todos (user_id);
create index if not exists error_log_user_id_idx      on public.error_log (user_id);
create index if not exists mocks_user_id_idx          on public.mocks (user_id);
create index if not exists weekly_reviews_user_id_idx on public.weekly_reviews (user_id);

-- --------------------------------------------------------- handle_new_user ---
-- Errors now propagate: if the profile cannot be created, the auth.users INSERT (sign-up)
-- fails as a whole, so no auth account without profile can exist.
-- ON CONFLICT DO NOTHING keeps the function idempotent for an already existing profile.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_name text;
begin
  v_name := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'name', '')), '');
  if v_name is null then
    v_name := nullif(split_part(coalesce(new.email, ''), '@', 1), '');
  end if;
  v_name := left(coalesce(v_name, 'Nutzer'), 80);

  insert into public.profiles (id, name, settings, updated_at)
  values (new.id, v_name, '{}'::jsonb, now())
  on conflict (id) do nothing;

  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

do $$
begin
  if not exists (
    select 1 from pg_trigger
     where tgrelid = 'auth.users'::regclass
       and not tgisinternal
       and tgfoid = 'public.handle_new_user()'::regprocedure
  ) then
    create trigger on_auth_user_created
      after insert on auth.users
      for each row execute function public.handle_new_user();
  end if;
end $$;
