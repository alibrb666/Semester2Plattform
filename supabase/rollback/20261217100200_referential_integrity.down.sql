-- Rollback of 20261217100200_referential_integrity.sql
-- Removes the ownership constraints created by migration_admin.validate_integrity()
-- and the function itself. No data is changed.
-- psql -v ON_ERROR_STOP=1 --single-transaction -f <file>
do $$
declare t text;
begin
  alter table public.profiles drop constraint if exists profiles_id_auth_users_fkey;
  foreach t in array array['subjects','sessions','todos','error_log','mocks','weekly_reviews'] loop
    execute format('alter table public.%1$I drop constraint if exists %1$s_user_id_profiles_fkey', t);
    execute format('alter table public.%I alter column user_id drop not null', t);
  end loop;
end $$;
drop index if exists public.subjects_user_id_slug_key;
drop function if exists migration_admin.validate_integrity(boolean);
