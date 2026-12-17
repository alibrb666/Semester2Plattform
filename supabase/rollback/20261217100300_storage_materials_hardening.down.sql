-- Rollback of 20261217100300_storage_materials_hardening.sql (bucket stays private)
do $$
begin
  if to_regclass('storage.buckets') is null then return; end if;
  update storage.buckets set file_size_limit = null, allowed_mime_types = null where id = 'materials';
  drop policy if exists materials_deny_anonymous on storage.objects;
end $$;
