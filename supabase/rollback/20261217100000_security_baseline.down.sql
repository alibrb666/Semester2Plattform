-- Rollback of 20261217100000_security_baseline.sql
--
-- IMPORTANT: this returns the database to the CONTAINMENT state (RLS on, no client
-- privileges, no policies = deny all). It deliberately does NOT restore the pre-incident
-- grants for anon/authenticated. The hardened handle_new_user() is kept; to restore the
-- previous body use the copy saved in step 0 of the runbook (pg_get_functiondef).
-- psql -v ON_ERROR_STOP=1 --single-transaction -f <file>
do $$
declare
  t   text;
  pol record;
begin
  foreach t in array array['profiles','subjects','sessions','todos','error_log',
                           'mocks','weekly_reviews','ai_chat_messages'] loop
    for pol in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', pol.policyname, t);
    end loop;
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;
drop index if exists public.subjects_user_id_idx, public.sessions_user_id_idx, public.todos_user_id_idx,
  public.error_log_user_id_idx, public.mocks_user_id_idx, public.weekly_reviews_user_id_idx;
