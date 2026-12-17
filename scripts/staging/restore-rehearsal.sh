#!/usr/bin/env bash
# Backup and restore rehearsal INCLUDING Auth, with a manifest-based acceptance gate.
# Procedure follows the official Supabase guide "Backup and restore using the CLI"
# (https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore):
# roles.sql + schema.sql + data.sql (--use-copy --data-only -x …), restored with
# psql --single-transaction -v ON_ERROR_STOP=1 and session_replication_role = replica.
# Additions: read-only manifests before/after (scripts/staging/restore-manifest.sql),
# target pre-checks, default-privilege hardening before the restore, separate restore of
# auth/storage policies and triggers, strict comparison (scripts/staging/compare-manifests.mjs).
#
#   restore-rehearsal.sh selftest
#       CI / Dell: backup of the running staging stack -> wipe -> restore -> acceptance ->
#       re-apply migrations (must not change anything). Synthetic data only.
#
#   PROD_DB_URL=… restore-rehearsal.sh backup <dir>
#       READ-ONLY backup of a hosted database (operator, runbook 0.1): manifest, roles, schema,
#       data, manifest again (must be identical), SHA256SUMS. <dir> outside the repository.
#
#   restore-rehearsal.sh from-files <dir>
#       Restores such a backup into a FRESH local staging stack and runs the acceptance gate
#       (runbook 0.3). The stack is then marked as holding real data; the app will not start.
#
# Any SQL error aborts with a non-zero exit code (psql ON_ERROR_STOP, set -euo pipefail).
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO=$(pwd)

SUPABASE_CLI_VERSION=3.7.0
PSQL_IMAGE=postgres:17-alpine
PROJECT_ID=s2p-staging
SB_NETWORK=s2p_staging_supabase
DB_CONTAINER=supabase_db_${PROJECT_ID}
MARKER=deploy/staging/.restored-production-data
MANIFEST_SQL=scripts/staging/restore-manifest.sql
COMPARE=scripts/staging/compare-manifests.mjs

sb()  { npx --yes "supabase@${SUPABASE_CLI_VERSION}" --workdir deploy/staging "$@"; }
die() { echo "restore-rehearsal: $*" >&2; exit 1; }
psql_db() { docker exec -i "$DB_CONTAINER" psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 -q "$@"; }
psql_remote() { docker run --rm -i -e DBURL="$PROD_DB_URL" "$PSQL_IMAGE" sh -c 'exec psql "$DBURL" -X -v ON_ERROR_STOP=1 -q "$@"' psql "$@"; }

outside_repo() { case "$1/" in "$REPO"/*) die "$1 is inside the repository – backups contain personal data and must never be committed";; esac; }

assert_sql_errors_fail() { # proves that SQL errors are not swallowed by the wrappers used below
  if psql_db -c 'select * from s2p_no_such_table' >/dev/null 2>&1; then die "SQL errors are not detected (psql)"; fi
  if printf 'select 1;\nselect s2p_no_such_function();\nselect 2;\n' | psql_db --single-transaction >/dev/null 2>&1; then
    die "SQL errors in a restore stream are not detected"; fi
  echo "  ok   SQL errors abort (ON_ERROR_STOP verified)"
}

manifest_local()  { psql_db -tA -f - < "$MANIFEST_SQL"; }
manifest_remote() { psql_remote -tA -f - < "$MANIFEST_SQL"; }

fresh_stack() {
  sb stop --no-backup >/dev/null 2>&1 || true   # nothing to stop is fine; start below must succeed
  docker network inspect "$SB_NETWORK" >/dev/null 2>&1 || docker network create "$SB_NETWORK" >/dev/null
  sb start --network-id "$SB_NETWORK" -x studio,postgres-meta,vector,logflare,imgproxy,realtime,edge-runtime,supavisor
}

# ------------------------------------------------------------------------------- backup
backup() { # <dir> <local|remote>
  local d=$1 where=$2 mf excl_args=()
  mkdir -p "$d"; chmod 700 "$d"; umask 077
  mf=manifest_$where
  echo "== manifest (read-only)"; $mf > "$d/manifest.txt"
  echo "  $(wc -l < "$d/manifest.txt") items"
  # data dump excludes exactly the tables the manifest lists as not restorable
  while IFS='|' read -r _ table count; do
    excl_args+=(-x "$table"); echo "  excluded from data dump: $table ($count rows)"
  done < <(grep '^excluded|' "$d/manifest.txt")
  local remote=(); [ "$where" = remote ] && remote=(--remote="$PROD_DB_URL")
  echo "== dump roles / schema / data"
  sb db dump "${remote[@]}" --role-only -f "$d/roles.sql"
  sb db dump "${remote[@]}" -f "$d/schema.sql"
  sb db dump "${remote[@]}" --data-only --use-copy "${excl_args[@]}" -f "$d/data.sql"
  echo "== manifest again (source must not have changed during the dump)"
  $mf > "$d/manifest-after.txt"
  diff -q "$d/manifest.txt" "$d/manifest-after.txt" >/dev/null || die "source changed during the backup – repeat it"
  rm "$d/manifest-after.txt"
  (cd "$d" && sha256sum roles.sql schema.sql data.sql manifest.txt > SHA256SUMS)
  echo "backup complete: $d"
}

# ------------------------------------------------------------------------------- restore + gate
restore_and_verify() { # <dir>
  local d=$1
  for f in roles.sql schema.sql data.sql manifest.txt SHA256SUMS; do [ -s "$d/$f" ] || die "$d/$f missing or empty"; done
  (cd "$d" && sha256sum -c --quiet SHA256SUMS) || die "checksum mismatch in $d"

  echo "== target pre-checks"
  assert_sql_errors_fail
  [ "$(psql_db -tAc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'")" = "0" ] \
    || die "target is not empty (public has tables) – restore only into a fresh stack"
  psql_db -tAc "select has_schema_privilege('postgres','public','CREATE')" | grep -qx t || die "postgres cannot create objects in public"
  psql_db --single-transaction -c "set local session_replication_role = replica" >/dev/null || die "target role cannot set session_replication_role"
  manifest_local > "$d/target-fresh.txt"
  node "$COMPARE" "$d/manifest.txt" "$d/target-fresh.txt" --subset=versions || die "target versions incompatible with the backup"

  echo "== default privileges of the target must not leak into restored objects (Supabase docs)"
  # pg_dump writes no GRANT/REVOKE for objects whose ACL equals the PostgreSQL built-in default
  # (e.g. migration_admin after "revoke all"). Without this, Supabase's global and per-schema
  # default privileges would grant anon/authenticated/service_role access to those objects.
  # The source's own default privileges are part of schema.sql and are re-applied at its end;
  # the acceptance gate compares every ACL and every default privilege with the source.
  psql_db --single-transaction <<'SQL'
alter default privileges for role postgres revoke all on tables    from anon, authenticated, service_role;
alter default privileges for role postgres revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres revoke all on functions from anon, authenticated, service_role;
alter default privileges for role postgres revoke all on schemas   from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, service_role;
SQL

  echo "== restore (official order: roles, schema, replica role, data – one transaction)"
  { cat "$d/roles.sql" "$d/schema.sql"
    echo "SET session_replication_role = replica;"
    cat "$d/data.sql"; } | psql_db --single-transaction

  echo "== raw comparison (before restoring auth/storage objects separately)"
  manifest_local > "$d/target-raw.txt"
  node "$COMPARE" "$d/manifest.txt" "$d/target-raw.txt" --report-only | sed 's/^/  raw: /' | grep -E 'BLOCK|ACCEPTED|BLOCKED' || true

  echo "== restore auth/storage policies and triggers (not contained in schema dumps)"
  node "$COMPARE" --missing-defs "$d/manifest.txt" "$d/target-raw.txt" > "$d/auth-storage-objects.sql"
  grep -E '^-- ' "$d/auth-storage-objects.sql" | sed 's/^-- /  recreate /' || echo "  nothing to recreate"
  [ -s "$d/auth-storage-objects.sql" ] && psql_db --single-transaction < "$d/auth-storage-objects.sql"

  echo "== acceptance (strict)"
  manifest_local > "$d/target-final.txt"
  node "$COMPARE" "$d/manifest.txt" "$d/target-final.txt"
}

case "${1:-}" in
  selftest)
    docker inspect "$DB_CONTAINER" >/dev/null 2>&1 || die "staging stack not running"
    [ "$(psql_db -tAc 'select count(*) from auth.users')" -gt 0 ] || die "no auth users to rehearse with – run the staging e2e test first"
    work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
    backup "$work" local
    echo "== wipe and start a fresh stack"; fresh_stack
    restore_and_verify "$work"
    echo "== re-apply versioned migrations (idempotent: nothing may change)"
    for f in supabase/migrations/20261217*.sql; do psql_db --single-transaction < "$f" >/dev/null; done
    manifest_local > "$work/target-migrated.txt"
    node "$COMPARE" "$work/target-final.txt" "$work/target-migrated.txt"
    echo "RESTORE SELFTEST PASSED"
    ;;
  backup)
    [ -n "${PROD_DB_URL:-}" ] || die "set PROD_DB_URL (read-only use; never stored)"
    dir=${2:?usage: backup <dir>}; mkdir -p "$dir"; dir=$(cd "$dir" && pwd); outside_repo "$dir"
    backup "$dir" remote
    echo "Next: encrypt the directory (runbook 0.1) and delete the plaintext."
    ;;
  from-files)
    dir=$(cd "${2:?usage: from-files <dir>}" && pwd); outside_repo "$dir"
    echo "This wipes the local staging stack and restores REAL production data into it."
    read -r -p "Type RESTORE to continue: " ok; [ "$ok" = "RESTORE" ] || die "aborted"
    fresh_stack
    touch "$MARKER"
    restore_and_verify "$dir"
    echo "Next (optional): rehearse migration phases 2–7 on this copy, then: scripts/staging/staging.sh destroy"
    ;;
  *) sed -n '2,24p' "$0"; exit 2 ;;
esac
