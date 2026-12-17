-- Rollback of 20261217100100_identity_migration_infra.sql
-- Refuses while the schema still holds the only copy of data:
--   * applied identity runs that were not reverted (row_changes hold the legacy profile)
--   * quarantined rows that were not restored
-- Export migration_admin first (pg_dump -n migration_admin) if you need the audit trail.
-- psql -v ON_ERROR_STOP=1 --single-transaction -f <file>
do $$
begin
  if to_regclass('migration_admin.runs') is null then return; end if;
  if exists (select 1 from migration_admin.runs where kind = 'identity' and status = 'applied') then
    raise exception 'applied identity runs exist – revert them (migration_admin.revert_run) or keep the schema';
  end if;
  if exists (select 1 from migration_admin.quarantine where restored_at is null) then
    raise exception 'quarantined rows exist – restore them (migration_admin.restore_quarantine) or keep the schema';
  end if;
end $$;
drop schema if exists migration_admin cascade;
