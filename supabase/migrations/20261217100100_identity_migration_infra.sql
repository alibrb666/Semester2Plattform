-- =============================================================================
-- 20261217100100_identity_migration_infra.sql
--
-- Administrative tooling to move application data from legacy identities
-- (username-derived UUIDs, anonymous auth accounts, orphaned owner ids) to real
-- Supabase Auth accounts. NOTHING is migrated by this file – it only creates the
-- private schema `migration_admin` with tables and functions.
--
-- Principles (ADR 0002):
--   * ownership is NEVER inferred: every move needs a row in migration_admin.identity_map
--     written by a human (decided_by + decision_note)
--   * every run is transactional, logged row by row and revertible
--   * dry run executes the identical code path and rolls it back
--   * nothing is deleted without being archived in migration_admin (row_changes / quarantine)
--
-- The schema is not exposed through the Data API (no grants to anon/authenticated/service_role).
-- Run as the `postgres` role (SQL editor / psql). Idempotent.
-- =============================================================================

create schema if not exists migration_admin;
revoke all on schema migration_admin from public, anon, authenticated, service_role;

create table if not exists migration_admin.identity_map (
  legacy_id      uuid primary key,
  target_user_id uuid not null,
  status         text not null default 'pending' check (status in ('pending','applied','reverted')),
  decided_by     text not null check (length(btrim(decided_by)) > 0),
  decision_note  text not null check (length(btrim(decision_note)) > 0),
  created_at     timestamptz not null default now(),
  applied_at     timestamptz,
  applied_run_id bigint,
  check (legacy_id <> target_user_id)
);

create table if not exists migration_admin.runs (
  id             bigserial primary key,
  kind           text not null check (kind in ('identity','quarantine','restore','revert','validate')),
  subject_id     uuid,
  target_user_id uuid,
  dry_run        boolean not null,
  status         text not null,
  summary        jsonb not null default '{}'::jsonb,
  performed_by   text not null default current_user,
  started_at     timestamptz not null default clock_timestamp(),
  finished_at    timestamptz
);

create table if not exists migration_admin.row_changes (
  seq        bigserial primary key,
  run_id     bigint not null references migration_admin.runs(id),
  table_name text not null,
  action     text not null check (action in ('update','delete','insert')),
  old_pk     text,
  new_pk     text,
  old_row    jsonb,
  new_row    jsonb
);
create index if not exists row_changes_run_idx on migration_admin.row_changes (run_id, seq);

create table if not exists migration_admin.quarantine (
  id             bigserial primary key,
  run_id         bigint not null references migration_admin.runs(id),
  owner_id       uuid,
  table_name     text not null,
  row_pk         text not null,
  row_data       jsonb not null,
  reason         text not null,
  quarantined_at timestamptz not null default now(),
  restored_at    timestamptz,
  restored_run_id bigint
);
create index if not exists quarantine_owner_idx on migration_admin.quarantine (owner_id) where restored_at is null;

-- ----------------------------------------------------------------- helpers ---
create or replace function migration_admin.app_tables() returns text[]
language sql immutable as $$
  select array['subjects','sessions','todos','error_log','mocks','weekly_reviews','ai_chat_messages']
$$;

create or replace function migration_admin.owner_kind(p_id uuid) returns text
language sql stable as $$
  select case
    when exists (select 1 from auth.users u where u.id = p_id
                  and coalesce((to_jsonb(u) ->> 'is_anonymous')::boolean, false)) then 'anonymous_auth'
    when exists (select 1 from auth.users u where u.id = p_id) then 'auth_user'
    when exists (select 1 from public.profiles p where p.id = p_id) then 'legacy_profile'
    else 'orphan'
  end
$$;

-- Read-only overview of who owns what (reproduces the 74 / 17 / 8 split of the audit).
create or replace function migration_admin.inventory()
returns table (owner_id uuid, owner_kind text, has_profile boolean, table_name text, row_count bigint)
language sql stable as $$
  with o as (
    select id as owner_id, 'profiles'::text as table_name from public.profiles
    union all select user_id, 'subjects'         from public.subjects
    union all select user_id, 'sessions'         from public.sessions
    union all select user_id, 'todos'            from public.todos
    union all select user_id, 'error_log'        from public.error_log
    union all select user_id, 'mocks'            from public.mocks
    union all select user_id, 'weekly_reviews'   from public.weekly_reviews
    union all select user_id, 'ai_chat_messages' from public.ai_chat_messages
  )
  select o.owner_id,
         migration_admin.owner_kind(o.owner_id),
         exists (select 1 from public.profiles p where p.id = o.owner_id),
         o.table_name,
         count(*)
    from o
   group by o.owner_id, o.table_name
   order by 2, 1, 4
$$;

create or replace function migration_admin._finish_run(p_run bigint, p_status text, p_summary jsonb)
returns void language sql as $$
  update migration_admin.runs
     set status = p_status, summary = p_summary, finished_at = clock_timestamp()
   where id = p_run
$$;

-- --------------------------------------------------- identity migration core ---
-- Moves everything owned by p_legacy to p_target. Raises on any conflict.
-- p_profile_strategy:
--   'abort_if_target_has_data' (default) – target profile settings must be empty
--   'take_legacy'                         – overwrite target name/settings with legacy ones
--   'keep_target'                         – keep target name/settings (legacy settings stay archived)
create or replace function migration_admin._do_identity_migration(
  p_run bigint, p_legacy uuid, p_target uuid, p_profile_strategy text)
returns jsonb
language plpgsql as $$
declare
  t            text;
  r            record;
  v_counts     jsonb := '{}'::jsonb;
  v_remaps     jsonb := '[]'::jsonb;
  v_nondet     int := 0;
  v_n          bigint;
  v_old_hex    text;
  v_new_id     uuid;
  v_legacy_p   public.profiles;
  v_target_p   public.profiles;
  v_profile_action text := 'none';
  v_target_has_data boolean;
begin
  -- target profile must exist (created by handle_new_user); create it if an old trigger lost it
  select * into v_target_p from public.profiles where id = p_target;
  if not found then
    insert into public.profiles (id, name, settings, updated_at)
    values (p_target, 'Nutzer', '{}'::jsonb, now())
    returning * into v_target_p;
    insert into migration_admin.row_changes (run_id, table_name, action, new_pk, new_row)
    values (p_run, 'profiles', 'insert', p_target::text, to_jsonb(v_target_p));
  end if;

  -- subjects: deterministic id = first 24 hex of owner id + 8 hex FNV hash of slug (js/sync.js)
  for r in select * from public.subjects where user_id = p_legacy order by id loop
    v_old_hex := replace(r.id::text, '-', '');
    if left(v_old_hex, 24) = left(replace(p_legacy::text, '-', ''), 24) then
      v_new_id := (left(replace(p_target::text, '-', ''), 24) || right(v_old_hex, 8))::uuid;
    else
      v_new_id := r.id;
      v_nondet := v_nondet + 1;
    end if;
    if exists (select 1 from public.subjects s where s.id = v_new_id and s.user_id is distinct from p_legacy) then
      raise exception 'conflict: subject id % already exists (owner %)', v_new_id,
        (select user_id from public.subjects where id = v_new_id);
    end if;
    if exists (select 1 from public.subjects s where s.user_id = p_target and s.slug = r.slug) then
      raise exception 'conflict: target already has a subject with slug %', r.slug;
    end if;
    insert into migration_admin.row_changes (run_id, table_name, action, old_pk, new_pk, old_row)
    values (p_run, 'subjects', 'update', r.id::text, v_new_id::text, to_jsonb(r));
    update public.subjects set user_id = p_target, id = v_new_id where id = r.id;
    if v_new_id <> r.id then
      v_remaps := v_remaps || jsonb_build_object('slug', r.slug, 'old_id', r.id, 'new_id', v_new_id);
    end if;
  end loop;
  update migration_admin.row_changes c set new_row = to_jsonb(s)
    from public.subjects s
   where c.run_id = p_run and c.table_name = 'subjects' and s.id::text = c.new_pk;
  select count(*) into v_n from migration_admin.row_changes where run_id = p_run and table_name = 'subjects';
  v_counts := v_counts || jsonb_build_object('subjects', v_n);

  -- all other tables: primary key unchanged, only the owner changes
  foreach t in array migration_admin.app_tables() loop
    continue when t = 'subjects';
    execute format($q$
      insert into migration_admin.row_changes (run_id, table_name, action, old_pk, new_pk, old_row)
      select $1, %1$L, 'update', x.id::text, x.id::text, to_jsonb(x)
        from public.%1$I x where x.user_id = $2$q$, t)
      using p_run, p_legacy;
    execute format('update public.%I set user_id = $1 where user_id = $2', t) using p_target, p_legacy;
    get diagnostics v_n = row_count;
    execute format($q$
      update migration_admin.row_changes c set new_row = to_jsonb(x)
        from public.%1$I x
       where c.run_id = $1 and c.table_name = %1$L and x.id::text = c.new_pk$q$, t)
      using p_run;
    v_counts := v_counts || jsonb_build_object(t, v_n);
  end loop;

  -- profile: merge settings (JSONB kept verbatim), then archive + remove the legacy profile
  select * into v_legacy_p from public.profiles where id = p_legacy;
  if found then
    v_target_has_data := coalesce(v_target_p.settings, '{}'::jsonb) <> '{}'::jsonb;
    if p_profile_strategy = 'keep_target' then
      v_profile_action := 'kept_target';
    elsif p_profile_strategy = 'take_legacy' or not v_target_has_data then
      insert into migration_admin.row_changes (run_id, table_name, action, old_pk, new_pk, old_row)
      values (p_run, 'profiles', 'update', p_target::text, p_target::text, to_jsonb(v_target_p));
      update public.profiles
         set name = coalesce(v_legacy_p.name, v_target_p.name),
             settings = coalesce(v_legacy_p.settings, '{}'::jsonb),
             updated_at = now()
       where id = p_target
      returning * into v_target_p;
      update migration_admin.row_changes set new_row = to_jsonb(v_target_p)
       where run_id = p_run and table_name = 'profiles' and action = 'update';
      v_profile_action := 'took_legacy_settings';
    else
      raise exception 'conflict: target profile % already has settings; choose p_profile_strategy take_legacy or keep_target', p_target;
    end if;

    insert into migration_admin.row_changes (run_id, table_name, action, old_pk, old_row)
    values (p_run, 'profiles', 'delete', p_legacy::text, to_jsonb(v_legacy_p));
    delete from public.profiles where id = p_legacy;   -- no dependants left at this point
  end if;

  return jsonb_build_object(
    'moved', v_counts,
    'subject_id_remaps', v_remaps,
    'subjects_with_non_deterministic_id', v_nondet,
    'legacy_profile_found', v_legacy_p.id is not null,
    'profile_action', v_profile_action);
end $$;

-- Public entry point. DEFAULT IS DRY RUN.
create or replace function migration_admin.apply_identity_migration(
  p_legacy uuid,
  p_target uuid,
  p_dry_run boolean default true,
  p_profile_strategy text default 'abort_if_target_has_data')
returns jsonb
language plpgsql as $$
declare
  v_map    migration_admin.identity_map;
  v_run    bigint;
  v_report jsonb;
  v_kind_l text;
  v_kind_t text;
begin
  perform pg_advisory_xact_lock(hashtext('migration_admin'));

  if p_profile_strategy not in ('abort_if_target_has_data','take_legacy','keep_target') then
    raise exception 'invalid p_profile_strategy %', p_profile_strategy;
  end if;

  select * into v_map from migration_admin.identity_map where legacy_id = p_legacy for update;
  if not found then
    raise exception 'no identity_map entry for %: a human decision must be recorded first', p_legacy;
  end if;
  if v_map.target_user_id <> p_target then
    raise exception 'identity_map maps % to %, not %', p_legacy, v_map.target_user_id, p_target;
  end if;
  if v_map.status = 'applied' then
    return jsonb_build_object('status', 'already_applied', 'run_id', v_map.applied_run_id);
  end if;
  if v_map.status <> 'pending' then
    raise exception 'identity_map entry for % has status % (set it back to pending deliberately to re-apply)', p_legacy, v_map.status;
  end if;

  v_kind_t := migration_admin.owner_kind(p_target);
  if v_kind_t <> 'auth_user' then
    raise exception 'target % must be a non-anonymous auth user (is %)', p_target, v_kind_t;
  end if;
  v_kind_l := migration_admin.owner_kind(p_legacy);
  if v_kind_l = 'auth_user' then
    raise exception 'refusing to move data away from a real (non-anonymous) auth account %', p_legacy;
  end if;

  insert into migration_admin.runs (kind, subject_id, target_user_id, dry_run, status)
  values ('identity', p_legacy, p_target, p_dry_run, 'running') returning id into v_run;

  begin
    v_report := migration_admin._do_identity_migration(v_run, p_legacy, p_target, p_profile_strategy);
    if p_dry_run then
      raise exception using errcode = 'P0001', message = '__migration_admin_dry_run__';
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm <> '__migration_admin_dry_run__' then raise; end if;
  end;

  v_report := v_report || jsonb_build_object('run_id', v_run, 'dry_run', p_dry_run,
                                             'legacy_kind', v_kind_l);
  perform migration_admin._finish_run(v_run, case when p_dry_run then 'dry_run_ok' else 'applied' end, v_report);
  if not p_dry_run then
    update migration_admin.identity_map
       set status = 'applied', applied_at = now(), applied_run_id = v_run
     where legacy_id = p_legacy;
  end if;
  return v_report;
end $$;

-- --------------------------------------------------------------- revert ---
create or replace function migration_admin.revert_run(
  p_run bigint, p_dry_run boolean default true, p_force boolean default false)
returns jsonb
language plpgsql as $$
declare
  v_run     migration_admin.runs;
  c         record;
  v_cur     jsonb;
  v_rev     bigint;
  v_n       int := 0;
  v_skipped jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('migration_admin'));
  select * into v_run from migration_admin.runs where id = p_run for update;
  if not found or v_run.kind <> 'identity' or v_run.status <> 'applied' then
    raise exception 'run % is not an applied identity run', p_run;
  end if;

  insert into migration_admin.runs (kind, subject_id, target_user_id, dry_run, status, summary)
  values ('revert', v_run.subject_id, v_run.target_user_id, p_dry_run, 'running',
          jsonb_build_object('reverts_run', p_run)) returning id into v_rev;

  begin
    -- 1) re-create the archived legacy profile first (app rows reference it)
    for c in select * from migration_admin.row_changes
              where run_id = p_run and table_name = 'profiles' and action = 'delete' loop
      insert into public.profiles select * from jsonb_populate_record(null::public.profiles, c.old_row);
      v_n := v_n + 1;
    end loop;

    -- 2) app rows: verify untouched since migration, then restore the old version
    for c in select * from migration_admin.row_changes
              where run_id = p_run and table_name <> 'profiles' order by seq desc loop
      execute format('select to_jsonb(x) from public.%I x where x.id::text = $1', c.table_name)
        into v_cur using c.new_pk;
      if v_cur is distinct from c.new_row and not p_force then
        raise exception 'row %.% changed after migration – review it or use p_force', c.table_name, c.new_pk;
      end if;
      execute format('delete from public.%I where id::text = $1', c.table_name) using c.new_pk;
      execute format('insert into public.%1$I select * from jsonb_populate_record(null::public.%1$I, $1)',
                     c.table_name) using c.old_row;
      v_n := v_n + 1;
    end loop;

    -- 3) target profile settings
    for c in select * from migration_admin.row_changes
              where run_id = p_run and table_name = 'profiles' and action = 'update' loop
      select to_jsonb(p) into v_cur from public.profiles p where p.id::text = c.new_pk;
      if v_cur is distinct from c.new_row and not p_force then
        raise exception 'target profile % changed after migration – review it or use p_force', c.new_pk;
      end if;
      update public.profiles
         set name = c.old_row ->> 'name',
             settings = c.old_row -> 'settings',
             updated_at = (c.old_row ->> 'updated_at')::timestamptz
       where id::text = c.new_pk;
      v_n := v_n + 1;
    end loop;

    -- profiles created for the target are intentionally kept (deleting would cascade)
    for c in select * from migration_admin.row_changes
              where run_id = p_run and table_name = 'profiles' and action = 'insert' loop
      v_skipped := v_skipped || to_jsonb(c.new_pk);
    end loop;

    if p_dry_run then
      raise exception using errcode = 'P0001', message = '__migration_admin_dry_run__';
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm <> '__migration_admin_dry_run__' then raise; end if;
  end;

  perform migration_admin._finish_run(v_rev, case when p_dry_run then 'dry_run_ok' else 'applied' end,
    jsonb_build_object('reverts_run', p_run, 'rows_restored', v_n, 'kept_created_profiles', v_skipped));
  if not p_dry_run then
    update migration_admin.runs set status = 'reverted' where id = p_run;
    update migration_admin.identity_map set status = 'reverted' where applied_run_id = p_run;
  end if;
  return jsonb_build_object('revert_run_id', v_rev, 'dry_run', p_dry_run, 'rows_restored', v_n);
end $$;

-- ------------------------------------------------------------- quarantine ---
-- Moves all rows of ONE owner into migration_admin.quarantine (explicit, per owner).
-- Never applicable to real auth accounts. Default is dry run.
create or replace function migration_admin.quarantine_owner(
  p_owner uuid, p_reason text, p_dry_run boolean default true)
returns jsonb
language plpgsql as $$
declare
  t      text;
  v_run  bigint;
  v_kind text;
  v_n    bigint;
  v_counts jsonb := '{}'::jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('migration_admin'));
  if coalesce(btrim(p_reason), '') = '' then raise exception 'a reason is required'; end if;
  v_kind := migration_admin.owner_kind(p_owner);
  if v_kind = 'auth_user' then
    raise exception 'refusing to quarantine data of a real auth account %', p_owner;
  end if;
  if exists (select 1 from migration_admin.identity_map where legacy_id = p_owner and status = 'pending') then
    raise exception 'owner % has a pending identity mapping – apply or remove it first', p_owner;
  end if;

  insert into migration_admin.runs (kind, subject_id, dry_run, status)
  values ('quarantine', p_owner, p_dry_run, 'running') returning id into v_run;

  begin
    foreach t in array migration_admin.app_tables() || array['profiles'] loop
      execute format($q$
        insert into migration_admin.quarantine (run_id, owner_id, table_name, row_pk, row_data, reason)
        select $1, $2, %1$L, x.id::text, to_jsonb(x), $3 from public.%1$I x
         where %2$s = $2$q$, t, case when t = 'profiles' then 'x.id' else 'x.user_id' end)
        using v_run, p_owner, p_reason;
      execute format('delete from public.%I where %s = $1', t,
                     case when t = 'profiles' then 'id' else 'user_id' end) using p_owner;
      get diagnostics v_n = row_count;
      v_counts := v_counts || jsonb_build_object(t, v_n);
    end loop;
    if p_dry_run then
      raise exception using errcode = 'P0001', message = '__migration_admin_dry_run__';
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm <> '__migration_admin_dry_run__' then raise; end if;
  end;

  perform migration_admin._finish_run(v_run, case when p_dry_run then 'dry_run_ok' else 'applied' end,
    jsonb_build_object('owner', p_owner, 'owner_kind', v_kind, 'quarantined', v_counts));
  return jsonb_build_object('run_id', v_run, 'dry_run', p_dry_run, 'owner_kind', v_kind, 'quarantined', v_counts);
end $$;

-- Restores quarantined rows of one owner.
--   p_new_owner IS NULL  -> rows go back unchanged (only possible before validate_integrity()).
--   p_new_owner = <auth uid> -> rows are re-assigned to that (non-anonymous) account, e.g.
--     once the owner of orphaned subjects has been identified. The quarantined profile row is
--     not restored in that case (its settings stay archived); subject ids are recomputed.
create or replace function migration_admin.restore_quarantine(
  p_owner uuid, p_dry_run boolean default true, p_new_owner uuid default null,
  p_decided_by text default null, p_decision_note text default null)
returns jsonb
language plpgsql as $$
declare
  q        record;
  v_run    bigint;
  v_n      int := 0;
  v_skip   int := 0;
  v_row    jsonb;
  v_hex    text;
  v_new_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('migration_admin'));
  if p_new_owner is not null then
    if migration_admin.owner_kind(p_new_owner) <> 'auth_user' then
      raise exception 'new owner % must be a non-anonymous auth user', p_new_owner;
    end if;
    if coalesce(btrim(p_decided_by), '') = '' or coalesce(btrim(p_decision_note), '') = '' then
      raise exception 'p_decided_by and p_decision_note are required when re-assigning data';
    end if;
  end if;

  insert into migration_admin.runs (kind, subject_id, target_user_id, dry_run, status, summary)
  values ('restore', p_owner, p_new_owner, p_dry_run, 'running',
          jsonb_build_object('decided_by', p_decided_by, 'decision_note', p_decision_note))
  returning id into v_run;

  begin
    for q in select * from migration_admin.quarantine
              where owner_id = p_owner and restored_at is null
              order by (table_name <> 'profiles'), id loop
      v_row := q.row_data;
      if p_new_owner is not null then
        if q.table_name = 'profiles' then
          v_skip := v_skip + 1;
          continue;
        end if;
        v_row := jsonb_set(v_row, '{user_id}', to_jsonb(p_new_owner));
        if q.table_name = 'subjects' then
          v_hex := replace(v_row ->> 'id', '-', '');
          if left(v_hex, 24) = left(replace(p_owner::text, '-', ''), 24) then
            v_new_id := (left(replace(p_new_owner::text, '-', ''), 24) || right(v_hex, 8))::uuid;
            v_row := jsonb_set(v_row, '{id}', to_jsonb(v_new_id));
          end if;
          if exists (select 1 from public.subjects s where s.id = (v_row ->> 'id')::uuid) then
            raise exception 'conflict: subject id % already exists', v_row ->> 'id';
          end if;
          if exists (select 1 from public.subjects s
                      where s.user_id = p_new_owner and s.slug = v_row ->> 'slug') then
            raise exception 'conflict: new owner already has a subject with slug %', v_row ->> 'slug';
          end if;
        end if;
      end if;
      execute format('insert into public.%1$I select * from jsonb_populate_record(null::public.%1$I, $1)',
                     q.table_name) using v_row;
      update migration_admin.quarantine set restored_at = now(), restored_run_id = v_run where id = q.id;
      v_n := v_n + 1;
    end loop;
    if p_dry_run then
      raise exception using errcode = 'P0001', message = '__migration_admin_dry_run__';
    end if;
  exception when sqlstate 'P0001' then
    if sqlerrm <> '__migration_admin_dry_run__' then raise; end if;
  end;
  perform migration_admin._finish_run(v_run, case when p_dry_run then 'dry_run_ok' else 'applied' end,
    jsonb_build_object('owner', p_owner, 'new_owner', p_new_owner, 'rows_restored', v_n,
                       'profiles_kept_in_quarantine', v_skip));
  return jsonb_build_object('run_id', v_run, 'dry_run', p_dry_run, 'rows_restored', v_n,
                            'profiles_kept_in_quarantine', v_skip);
end $$;

revoke all on all tables    in schema migration_admin from public, anon, authenticated, service_role;
revoke all on all sequences in schema migration_admin from public, anon, authenticated, service_role;
revoke all on all functions in schema migration_admin from public, anon, authenticated, service_role;
