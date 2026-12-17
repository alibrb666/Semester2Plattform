-- Restore manifest: a READ-ONLY snapshot of everything a restore must preserve.
-- Output: one line per item, "type|key|value…". No personal data is printed: only counts,
-- md5 digests, version lists and catalog definitions (policies/triggers, base64-encoded).
-- Runs unchanged against production (psql, read-only transaction) and the local staging stack.
-- Compared by scripts/staging/compare-manifests.mjs.
\set ON_ERROR_STOP 1
begin transaction isolation level repeatable read, read only;
-- fully qualified definitions and identical text rendering on every client
set local search_path = pg_catalog;
set local timezone = 'UTC';
set local datestyle = 'ISO, YMD';
set local intervalstyle = 'postgres';
set local extra_float_digits = 1;
set local bytea_output = 'hex';

with
managed(nsp) as (values ('auth'),('storage'),('realtime'),('supabase_functions'),('vault'),('graphql'),('extensions'),('net'),('pgsodium')),
own(nsp) as (select nspname from pg_namespace where nspname in ('public','migration_admin')),
rel as (
  select c.oid, n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relacl,
         pg_get_userbyid(c.relowner) as owner, c.relowner,
         format('%I.%I', n.nspname, c.relname) as qname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r','p','v','m','S')),
-- managed tables the restoring role (postgres) cannot write: excluded from the data dump
not_restorable as (
  select r.* from rel r where r.relkind in ('r','p') and r.nspname in (select nsp from managed)
     and not has_table_privilege('postgres', r.oid, 'INSERT')),
wanted(qname, cols) as (values
  ('auth.users',      array['id','aud','role','email','encrypted_password','email_confirmed_at','phone','raw_app_meta_data','raw_user_meta_data','is_super_admin','created_at','is_anonymous','banned_until','deleted_at','is_sso_user']),
  ('auth.identities', array['id','user_id','provider','provider_id','identity_data','email','created_at']),
  ('auth.mfa_factors',array['id','user_id','factor_type','status','friendly_name']),
  ('storage.buckets', array['id','name','owner','owner_id','public','file_size_limit','allowed_mime_types']),
  ('storage.objects', array['id','bucket_id','name','owner','owner_id','metadata','user_metadata','version','created_at'])),
wanted_cols as (
  select w.qname, string_agg(format('%I', a.attname), ',' order by array_position(w.cols, a.attname::text)) as cols
    from wanted w join rel r on r.qname = w.qname
    join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped and a.attname::text = any (w.cols)
   group by w.qname),
lines(line) as (
  -- server / schema versions
  select 'meta|server_major|' || (current_setting('server_version_num')::int / 10000)
  union all select 'meta|server_version_num|' || current_setting('server_version_num')
  union all select 'ext|' || extname || '|' || extversion from pg_extension
  union all select 'verset|auth.schema_migrations|' || coalesce((xpath('/row/v/text()', query_to_xml(
                     'select string_agg(version::text, '','' order by version::text) as v from auth.schema_migrations', false, true, '')))[1]::text, '')
             where to_regclass('auth.schema_migrations') is not null
  union all select 'verset|storage.migrations|' || coalesce((xpath('/row/v/text()', query_to_xml(
                     'select string_agg(name, '','' order by name) as v from storage.migrations', false, true, '')))[1]::text, '')
             where to_regclass('storage.migrations') is not null
  -- excluded (not restorable) tables: row count, or "unreadable"
  union all select 'excluded|' || qname || '|' ||
                   case when has_table_privilege(current_user, oid, 'SELECT')
                        then (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %s', qname), false, true, '')))[1]::text
                        else 'unreadable' end
              from not_restorable
  -- own schemas: full row content
  union all select 'table|' || r.qname || '|*|' ||
                   (xpath('/row/c/text()', x))[1]::text || '|' || (xpath('/row/m/text()', x))[1]::text
              from rel r,
                   lateral query_to_xml(format('select count(*) as c, md5(coalesce(string_agg(t::text, %L order by t::text), %L)) as m from %s t', E'\n', '', r.qname), false, true, '') x
             where r.nspname in (select nsp from own) and r.relkind in ('r','p')
  -- auth/storage key tables: content of the relevant columns
  union all select 'table|' || w.qname || '|' || w.cols || '|' ||
                   (xpath('/row/c/text()', x))[1]::text || '|' || (xpath('/row/m/text()', x))[1]::text
              from wanted_cols w,
                   lateral query_to_xml(format('select count(*) as c, md5(coalesce(string_agg(row(%s)::text, %L order by row(%s)::text), %L)) as m from %s',
                                               w.cols, E'\n', w.cols, '', w.qname), false, true, '') x
  -- all other restorable auth/storage tables: row counts
  union all select 'count|' || r.qname || '|' ||
                   (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %s', r.qname), false, true, '')))[1]::text
              from rel r
             where r.nspname in ('auth','storage') and r.relkind in ('r','p')
               and r.qname not in (select qname from wanted) and r.oid not in (select oid from not_restorable)
  -- user ids per table (sorted, digested)
  union all select 'ids|' || r.qname || '.' || a.attname || '|' ||
                   (xpath('/row/c/text()', x))[1]::text || '|' || (xpath('/row/m/text()', x))[1]::text
              from rel r join pg_attribute a on a.attrelid = r.oid and not a.attisdropped
                   and ((r.nspname = 'public' and a.attname in ('user_id','id') and (a.attname = 'user_id' or r.relname = 'profiles'))
                     or (r.qname = 'auth.users' and a.attname = 'id')
                     or (r.qname = 'auth.identities' and a.attname = 'user_id')
                     or (r.qname = 'storage.objects' and a.attname = 'owner_id')),
                   lateral query_to_xml(format('select count(distinct %1$I) as c, md5(coalesce(string_agg(distinct %1$I::text, %2$L order by %1$I::text), %3$L)) as m from %4$s',
                                               a.attname, ',', '', r.qname), false, true, '') x
             where r.relkind in ('r','p')
  -- RLS, ownership, privileges (effective ACLs: NULL = built-in default, which pg_dump does not emit)
  union all select 'rls|' || qname || '|' || relrowsecurity || '|' || relforcerowsecurity
              from rel where relkind in ('r','p') and (nspname in (select nsp from own) or qname in ('storage.objects','storage.buckets'))
  union all select 'owner|' || qname || '|' || owner from rel where nspname in (select nsp from own)
  union all select 'grant|' || qname || '|' || (select string_agg(a::text, ',' order by a::text) from unnest(coalesce(relacl, acldefault(case when relkind = 'S' then 's'::"char" else 'r'::"char" end, relowner))) a)
              from rel where nspname in (select nsp from own)
  union all select 'schemaacl|' || nspname || '|' || (select string_agg(a::text, ',' order by a::text) from unnest(coalesce(nspacl, acldefault('n', nspowner))) a)
              from pg_namespace where nspname in (select nsp from own)
  union all select 'defacl|' || pg_get_userbyid(d.defaclrole) || '|' || coalesce(n.nspname, '*') || '|' || d.defaclobjtype::text || '|' ||
                   coalesce((select string_agg(a::text, ',' order by a::text) from unnest(d.defaclacl) a), '')
              from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
             where n.nspname is null or n.nspname in (select nsp from own)
  -- functions in own schemas (definition, SECURITY DEFINER, search_path, EXECUTE privileges)
  union all select 'function|' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|' || md5(pg_get_functiondef(p.oid)) || '|' || p.prosecdef || '|' ||
                   coalesce(array_to_string(p.proconfig, ';'), '') || '|' ||
                   (select string_agg(a::text, ',' order by a::text) from unnest(coalesce(p.proacl, acldefault('f', p.proowner))) a) || '|' || pg_get_userbyid(p.proowner)
              from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname in (select nsp from own) and p.prokind in ('f','p')
               and not exists (select 1 from pg_depend dep where dep.objid = p.oid and dep.deptype = 'e')
  -- policies (public, migration_admin, auth, storage)
  union all select 'policy|' || p.schemaname || '.' || p.tablename || '|' || p.policyname || '|' ||
                   md5(p.permissive || '|' || p.roles::text || '|' || p.cmd || '|' || coalesce(p.qual, '') || '|' || coalesce(p.with_check, ''))
              from pg_policies p where p.schemaname in ('public','migration_admin','auth','storage')
  union all select 'defpolicy|' || p.schemaname || '.' || p.tablename || '|' || p.policyname || '|' ||
                   replace(encode(convert_to(format('create policy %I on %I.%I as %s for %s to %s%s%s;',
                     p.policyname, p.schemaname, p.tablename, p.permissive, p.cmd,
                     (select string_agg(case when r = 'public' then 'public' else quote_ident(r) end, ', ') from unnest(p.roles) r),
                     case when p.qual is not null then ' using (' || p.qual || ')' else '' end,
                     case when p.with_check is not null then ' with check (' || p.with_check || ')' else '' end), 'UTF8'), 'base64'), E'\n', '')
              from pg_policies p where p.schemaname in ('auth','storage')
  -- user-defined triggers (public, migration_admin, auth, storage)
  union all select 'trigger|' || r.qname || '|' || t.tgname || '|' || md5(pg_get_triggerdef(t.oid)) || '|' || t.tgenabled::text
              from pg_trigger t join rel r on r.oid = t.tgrelid
             where not t.tgisinternal and r.nspname in ('public','migration_admin','auth','storage')
  union all select 'deftrigger|' || r.qname || '|' || t.tgname || '|' ||
                   replace(encode(convert_to(pg_get_triggerdef(t.oid) || ';', 'UTF8'), 'base64'), E'\n', '')
              from pg_trigger t join rel r on r.oid = t.tgrelid
             where not t.tgisinternal and r.nspname in ('auth','storage')
)
select line from lines order by line;

rollback;
