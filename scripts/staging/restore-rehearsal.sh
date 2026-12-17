#!/usr/bin/env bash
# Restore rehearsal INCLUDING Auth into the isolated local staging stack.
#
#   restore-rehearsal.sh selftest
#       Proves the procedure end to end with synthetic data (CI): fingerprint the running
#       staging DB (public, auth, storage), dump roles/schema/data with the Supabase CLI,
#       wipe the stack, restore, re-apply the versioned migrations, compare fingerprints.
#       Sign-in with the original passwords is then verified by the e2e test (RESTORE_VERIFY=1).
#
#   restore-rehearsal.sh from-files <dir>
#       Restores a production dump (roles.sql, schema.sql, data.sql – created READ-ONLY by the
#       operator, see docs/runbook/MIGRATION-RUNBOOK.md, Phase 0) into a FRESH local stack and
#       prints a verification report. <dir> must be outside the repository. The stack is marked
#       as holding real data; the app will not start on it. Remove with: staging.sh destroy
#
# Never connects to a hosted Supabase project: all CLI calls target the local stack.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO=$(pwd)

SUPABASE_CLI_VERSION=3.7.0
PROJECT_ID=s2p-staging
SB_NETWORK=s2p_staging_supabase
DB_CONTAINER=supabase_db_${PROJECT_ID}
MARKER=deploy/staging/.restored-production-data

sb() { npx --yes "supabase@${SUPABASE_CLI_VERSION}" --workdir deploy/staging "$@"; }
die() { echo "restore-rehearsal: $*" >&2; exit 1; }
psql_db() { docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q "$@"; }

fresh_stack() {
  sb stop --no-backup >/dev/null 2>&1 || true
  docker network inspect "$SB_NETWORK" >/dev/null 2>&1 || docker network create "$SB_NETWORK" >/dev/null
  sb start --network-id "$SB_NETWORK" -x studio,postgres-meta,vector,logflare,imgproxy,realtime,edge-runtime,supavisor
}

restore_files() { # dir with roles.sql schema.sql data.sql
  local d=$1
  for f in roles.sql schema.sql data.sql; do [ -s "$d/$f" ] || die "$d/$f missing or empty"; done
  echo "== restore roles, schema, data (triggers off during data load)"
  { cat "$d/roles.sql" "$d/schema.sql"
    echo "SET session_replication_role = replica;"
    cat "$d/data.sql"
    echo "SET session_replication_role = DEFAULT;"; } | psql_db --single-transaction
}

# Order-independent fingerprint of everything that must survive a restore. No PII is printed:
# only counts and md5 digests.
fingerprint() {
  psql_db -tA <<'SQL'
select 'auth.users', count(*), md5(coalesce(string_agg(id::text || '|' || coalesce(email,'') || '|' || coalesce(encrypted_password,'') || '|' || coalesce(is_anonymous::text,''), ',' order by id), '')) from auth.users
union all select 'auth.identities', count(*), md5(coalesce(string_agg(user_id::text || '|' || provider || '|' || coalesce(provider_id,''), ',' order by user_id, provider), '')) from auth.identities
union all select 'storage.buckets', count(*), md5(coalesce(string_agg(id || '|' || public::text || '|' || coalesce(file_size_limit::text,'') || '|' || coalesce(allowed_mime_types::text,''), ',' order by id), '')) from storage.buckets
union all select 'storage.objects', count(*), md5(coalesce(string_agg(bucket_id || '|' || name, ',' order by bucket_id, name), '')) from storage.objects
union all select 'public.' || t, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', t), false, true, '')))[1]::text::bigint,
                 (xpath('/row/m/text()', query_to_xml(format('select md5(coalesce(string_agg(x::text, %L order by x::text), %L)) as m from public.%I x', ',', '', t), false, true, '')))[1]::text
  from unnest(array['profiles','subjects','sessions','todos','error_log','mocks','weekly_reviews','ai_chat_messages']) t
order by 1;
SQL
}

# Supabase-managed tables the restoring role (postgres) may not write, e.g. storage.buckets_vectors.
# They are excluded from the data dump; a non-empty one is reported, never silently dropped.
NOT_RESTORABLE_SQL="select n.nspname || '.' || c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r','p') and n.nspname in ('auth','storage','realtime','supabase_functions','vault','graphql','extensions','net','pgsodium')
   and not has_table_privilege('postgres', c.oid, 'INSERT') order by 1"

not_restorable() { psql_db -tA -c "$NOT_RESTORABLE_SQL" | paste -sd, -; }

warn_nonempty() { # comma list
  local t n
  for t in ${1//,/ }; do
    n=$(psql_db -tA -c "select count(*) from $t" 2>/dev/null || echo "?")
    case "$t" in
      auth.schema_migrations|storage.migrations) echo "  info $t ($n rows) – service bookkeeping, recreated by the fresh stack" ;;
      *) if [ "$n" != "0" ]; then echo "  WARN $t has $n rows and is NOT part of the data dump (managed table)"; fi ;;
    esac
  done
}

reapply_migrations() {
  for f in supabase/migrations/20261217*.sql; do
    echo "== re-apply $(basename "$f")"
    psql_db --single-transaction < "$f" >/dev/null
  done
}

check_auth_trigger() {
  [ "$(psql_db -tAc "select count(*) from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'on_auth_user_created' and not tgisinternal")" = "1" ] \
    || die "trigger on_auth_user_created missing on auth.users after restore"
  echo "  ok   trigger on_auth_user_created present"
}

case "${1:-}" in
  selftest)
    docker inspect "$DB_CONTAINER" >/dev/null 2>&1 || die "staging stack not running"
    work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
    echo "== fingerprint before"; fingerprint | tee "$work/before.txt"
    [ "$(awk -F'|' '$1=="auth.users"{print $2}' "$work/before.txt")" -gt 0 ] || die "no auth users to rehearse with – run the staging e2e test first"
    echo "== dump (local stack)"
    sb db dump --role-only -f "$work/roles.sql"
    sb db dump -f "$work/schema.sql"
    excl=$(not_restorable)
    echo "  excluded managed tables: ${excl:-none}"
    warn_nonempty "$excl" | tee "$work/warnings.txt"
    if [ -n "$excl" ]; then sb db dump --data-only --use-copy -x "$excl" -f "$work/data.sql"
    else sb db dump --data-only --use-copy -f "$work/data.sql"; fi
    echo "== wipe and start a fresh stack"; fresh_stack
    restore_files "$work"
    reapply_migrations
    echo "== fingerprint after"; fingerprint | tee "$work/after.txt"
    if diff -u "$work/before.txt" "$work/after.txt"; then echo "  ok   all fingerprints identical (public, auth, storage)"; else die "fingerprints differ after restore"; fi
    check_auth_trigger
    echo "RESTORE SELFTEST PASSED"
    ;;
  from-files)
    dir=$(cd "${2:?usage: from-files <dir>}" && pwd)
    case "$dir/" in "$REPO"/*) die "dump directory must be outside the repository (real data must never be committed)";; esac
    echo "This wipes the local staging stack and restores REAL production data into it."
    read -r -p "Type RESTORE to continue: " ok; [ "$ok" = "RESTORE" ] || die "aborted"
    fresh_stack
    touch "$MARKER"
    restore_files "$dir"
    echo "== verification report (counts only, no personal data)"
    fingerprint | awk -F'|' '{printf "  %-26s %8s rows\n", $1, $2}'
    psql_db -tA <<'SQL' | sed 's/^/  /'
select 'auth.users non-anonymous: ' || count(*) filter (where not coalesce(is_anonymous,false)) || ', anonymous: ' || count(*) filter (where is_anonymous) from auth.users;
select 'profiles without auth user (legacy): ' || count(*) from public.profiles p where not exists (select 1 from auth.users u where u.id = p.id);
select 'auth users without profile: ' || count(*) from auth.users u where not exists (select 1 from public.profiles p where p.id = u.id);
SQL
    echo "  vault.secrets: $(psql_db -tAc 'select count(*) from vault.secrets' 2>/dev/null || echo 'n/a') (secrets encrypted with the production key cannot be decrypted in a restore)"
    echo "  note: Storage object FILES are not part of a database dump (metadata only)."
    echo "Next (optional): rehearse migration phases 2–7 against this copy, then: scripts/staging/staging.sh destroy"
    ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
