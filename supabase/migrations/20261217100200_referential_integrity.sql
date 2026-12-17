-- =============================================================================
-- 20261217100200_referential_integrity.sql
--
-- Ownership foreign keys (ADR 0003):
--   profiles.id          -> auth.users(id)       ON DELETE CASCADE
--   <app table>.user_id  -> public.profiles(id)  ON DELETE CASCADE
--   (ai_chat_messages.user_id already references auth.users)
-- plus user_id NOT NULL and unique (subjects.user_id, subjects.slug).
--
-- This file only installs migration_admin.validate_integrity(). The constraints are
-- created and validated in ONE step by
--   select migration_admin.validate_integrity(p_dry_run => false);
-- after every legacy/orphan owner has been mapped or quarantined. Adding them earlier
-- (even NOT VALID) would block reverts of identity runs and restores from quarantine,
-- because NOT VALID constraints are still enforced for re-inserted rows.
-- Validation is the documented point of no return (see runbook).
--
-- Until then ownership is protected by RLS (user_id = auth.uid()) and by the fact that
-- clients can no longer create profiles (only handle_new_user() does).
--
-- subject_id stays a soft reference (slug): deleting a subject archives it in
-- profiles.settings while its sessions are kept (commit 87ed809).
-- Idempotent, no data changes.
-- =============================================================================

create or replace function migration_admin.validate_integrity(p_dry_run boolean default true)
returns jsonb
language plpgsql as $$
declare
  t       text;
  v_n     bigint;
  v_viol  jsonb := '{}'::jsonb;
  v_total bigint := 0;
  c       record;
  v_run   bigint;
  app     constant text[] := array['subjects','sessions','todos','error_log','mocks','weekly_reviews'];
begin
  perform pg_advisory_xact_lock(hashtext('migration_admin'));

  select count(*) into v_n from public.profiles p
   where not exists (select 1 from auth.users u where u.id = p.id);
  v_viol := v_viol || jsonb_build_object('profiles_without_auth_user', v_n);
  v_total := v_total + v_n;

  foreach t in array app loop
    execute format('select count(*) from public.%I x
                     where x.user_id is null
                        or not exists (select 1 from public.profiles p where p.id = x.user_id)', t)
      into v_n;
    v_viol := v_viol || jsonb_build_object(t || '_without_profile', v_n);
    v_total := v_total + v_n;
  end loop;

  select count(*) into v_n from (
    select user_id, slug from public.subjects group by 1, 2 having count(*) > 1) d;
  v_viol := v_viol || jsonb_build_object('duplicate_subject_slugs', v_n);
  v_total := v_total + v_n;

  insert into migration_admin.runs (kind, dry_run, status, summary)
  values ('validate', p_dry_run, case when v_total = 0 then 'ok' else 'violations' end, v_viol)
  returning id into v_run;

  if p_dry_run or v_total > 0 then
    return jsonb_build_object('run_id', v_run, 'violations_total', v_total,
                              'violations', v_viol, 'validated', false);
  end if;

  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.profiles'::regclass and contype = 'f'
                    and confrelid = 'auth.users'::regclass) then
    alter table public.profiles add constraint profiles_id_auth_users_fkey
      foreign key (id) references auth.users(id) on delete cascade;
  end if;

  foreach t in array app loop
    if not exists (select 1 from pg_constraint
                    where conrelid = format('public.%I', t)::regclass and contype = 'f'
                      and confrelid = 'public.profiles'::regclass) then
      execute format('alter table public.%1$I add constraint %1$s_user_id_profiles_fkey
                        foreign key (user_id) references public.profiles(id) on delete cascade', t);
    end if;
    execute format('alter table public.%I alter column user_id set not null', t);
  end loop;

  for c in select conrelid::regclass as rel, conname from pg_constraint
            where contype = 'f' and not convalidated
              and conrelid = any (array['public.profiles','public.subjects','public.sessions',
                    'public.todos','public.error_log','public.mocks','public.weekly_reviews']::regclass[]) loop
    execute format('alter table %s validate constraint %I', c.rel, c.conname);
  end loop;

  create unique index if not exists subjects_user_id_slug_key on public.subjects (user_id, slug);

  update migration_admin.runs set status = 'validated', finished_at = clock_timestamp() where id = v_run;
  return jsonb_build_object('run_id', v_run, 'violations_total', 0, 'validated', true);
end $$;

revoke all on function migration_admin.validate_integrity(boolean) from public, anon, authenticated, service_role;
