-- =============================================================================
-- inspect-schema.sql – READ-ONLY inspection of the production schema.
--
-- Run BEFORE applying the migrations of this branch and compare the output with
-- supabase/tests/fixtures/baseline_schema.sql. Contains no personal data: only
-- structure, privileges and aggregated counts.
--
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f scripts/db/inspect-schema.sql > inspect.txt
-- =============================================================================
begin transaction read only;

\echo '== columns'
select table_name, column_name, data_type, is_nullable, column_default
  from information_schema.columns
 where table_schema = 'public'
 order by table_name, ordinal_position;

\echo '== constraints'
select conrelid::regclass as tbl, conname, contype, convalidated, pg_get_constraintdef(oid) as def
  from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2;

\echo '== indexes'
select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2;

\echo '== rls'
select relname, relrowsecurity, relforcerowsecurity from pg_class
 where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1;

\echo '== policies'
select tablename, policyname, permissive, roles, cmd, qual, with_check
  from pg_policies where schemaname in ('public', 'storage') order by 1, 2;

\echo '== table grants'
select table_name, grantee, string_agg(privilege_type, ',' order by privilege_type) as privs
  from information_schema.role_table_grants
 where table_schema = 'public' group by 1, 2 order by 1, 2;

\echo '== column grants'
select table_name, column_name, grantee, privilege_type
  from information_schema.column_privileges
 where table_schema = 'public' and grantee in ('anon','authenticated') order by 1, 2, 3;

\echo '== functions (public)'
select p.proname, p.prosecdef, p.proconfig,
       has_function_privilege('anon', p.oid, 'execute') as anon_exec,
       has_function_privilege('authenticated', p.oid, 'execute') as auth_exec
  from pg_proc p where p.pronamespace = 'public'::regnamespace order by 1;

\echo '== handle_new_user definition (save this output – needed for rollback)'
select pg_get_functiondef('public.handle_new_user()'::regprocedure);

\echo '== triggers on auth.users'
select tgname, tgfoid::regproc, tgenabled from pg_trigger
 where tgrelid = 'auth.users'::regclass and not tgisinternal;

\echo '== row counts'
select 'profiles' t, count(*) from public.profiles union all
select 'subjects', count(*) from public.subjects union all
select 'sessions', count(*) from public.sessions union all
select 'todos', count(*) from public.todos union all
select 'error_log', count(*) from public.error_log union all
select 'mocks', count(*) from public.mocks union all
select 'weekly_reviews', count(*) from public.weekly_reviews union all
select 'ai_chat_messages', count(*) from public.ai_chat_messages;

\echo '== auth accounts'
select coalesce((to_jsonb(u) ->> 'is_anonymous')::boolean, false) as anonymous, count(*)
  from auth.users u group by 1;

rollback;
