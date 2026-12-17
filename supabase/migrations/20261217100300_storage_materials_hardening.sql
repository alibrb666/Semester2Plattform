-- =============================================================================
-- 20261217100300_storage_materials_hardening.sql
--
-- Bucket `materials` (private, owner-scoped policies from 20260519_materials_storage_bucket.sql):
--   * server-side limits matching the client validation: PDF only, max 15 MB
--   * RESTRICTIVE policy: anonymous Supabase sessions cannot read or write objects
-- Non-destructive, idempotent. Skipped automatically where the storage schema is absent.
-- =============================================================================
do $$
begin
  if to_regclass('storage.buckets') is null then
    raise notice 'storage schema not present – skipping';
    return;
  end if;

  update storage.buckets
     set public = false,
         file_size_limit = 15728640,
         allowed_mime_types = array['application/pdf']
   where id = 'materials';

  if not exists (select 1 from pg_policies
                  where schemaname = 'storage' and tablename = 'objects'
                    and policyname = 'materials_deny_anonymous') then
    execute $p$
      create policy materials_deny_anonymous on storage.objects
        as restrictive for all to authenticated
        using (bucket_id <> 'materials'
               or coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false)
        with check (bucket_id <> 'materials'
               or coalesce(((select auth.jwt()) ->> 'is_anonymous')::boolean, false) = false)
    $p$;
  end if;
end $$;
