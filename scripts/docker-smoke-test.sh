#!/usr/bin/env bash
# Docker smoke test for the production images. Runs an isolated compose project
# (own name, own port, own networks) and removes it afterwards. Touches nothing else.
#   scripts/docker-smoke-test.sh            # uses dummy Supabase values
# Requires: docker compose v2, curl.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT=s2p-smoke-$$
PORT=${SMOKE_PORT:-18080}
export VITE_SUPABASE_URL=${SMOKE_SUPABASE_URL:-https://smoke-test.supabase.co}
export VITE_SUPABASE_ANON_KEY=${SMOKE_ANON_KEY:-smoke-test-anon-key}
export WEB_PORT=$PORT APP_VERSION=smoke CSP_HEADER=Content-Security-Policy
compose() { docker compose -p "$PROJECT" --env-file /dev/null -f docker-compose.yml "$@"; }
cleanup() {
  local rc=$?
  if [ $rc -ne 0 ]; then   # show why it failed before the containers are removed
    echo "== compose ps"; compose ps -a || true
    echo "== container logs"; compose logs --no-color --tail 80 || true
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

fail=0
check() { # name, condition-command...
  local name=$1; shift
  if "$@"; then echo "  ok   $name"; else echo "  FAIL $name"; fail=1; fi
}
BASE=http://127.0.0.1:$PORT

echo "== build + start (waits for health checks)"
compose up -d --build --wait --wait-timeout 180

echo "== checks"
check "healthz"               test "$(curl -s -o /dev/null -w '%{http_code}' $BASE/healthz)" = 200
check "index served"          sh -c "curl -sf $BASE/ | grep -q 'id=\"app\"'"
check "SPA fallback"          sh -c "curl -sf $BASE/some/deep/route | grep -q 'id=\"app\"'"
H=$(curl -sI $BASE/)
check "CSP header"            sh -c "printf '%s' \"\$0\" | grep -qi '^content-security-policy: default-src .self.'" "$H"
check "CSP has supabase"      sh -c "printf '%s' \"\$0\" | grep -qi 'connect-src .self. https://smoke-test.supabase.co'" "$H"
check "X-Frame-Options DENY"  sh -c "printf '%s' \"\$0\" | grep -qi '^x-frame-options: DENY'" "$H"
check "nosniff"               sh -c "printf '%s' \"\$0\" | grep -qi '^x-content-type-options: nosniff'" "$H"
check "no server version"     sh -c "! printf '%s' \"\$0\" | grep -qi '^server: nginx/'" "$H"
ASSET=$(curl -sf $BASE/ | grep -o '/assets/[^"]*\.js' | head -1)
check "asset immutable cache" sh -c "curl -sI $BASE$ASSET | grep -qi 'immutable'"
check "no source maps"        test "$(curl -s -o /dev/null -w '%{http_code}' $BASE$ASSET.map)" = 404
check "dotfiles denied"       test "$(curl -s -o /dev/null -w '%{http_code}' $BASE/.env)" = 403
check "api via nginx: GET 405"          test "$(curl -s -o /dev/null -w '%{http_code}' $BASE/api/ics)" = 405
check "api via nginx: no token 401"     test "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"url":"https://calendar.google.com/x.ics"}' $BASE/api/ics)" = 401
check "no ai endpoint"                  sh -c "test \"\$(curl -s -o /dev/null -w '%{http_code}' -X POST $BASE/api/ai/ask)\" = 404"
curl -s "$BASE/?probe=SMOKESECRET123" >/dev/null
sleep 1
check "query strings not logged" sh -c "! docker compose -p $PROJECT logs web 2>/dev/null | grep -q SMOKESECRET123"
check "api container has no published port" sh -c "test -z \"\$(docker compose -p $PROJECT port api 3001 2>/dev/null)\""
check "web runs as non-root"  sh -c "test \"\$(docker compose -p $PROJECT exec -T web id -u)\" != 0"
check "api runs as non-root"  sh -c "test \"\$(docker compose -p $PROJECT exec -T api id -u)\" != 0"
check "dev server not in image" sh -c "! docker compose -p $PROJECT exec -T web sh -c 'command -v node || ls /usr/share/nginx/html/node_modules' >/dev/null 2>&1"

echo
if [ $fail -eq 0 ]; then echo "SMOKE TEST PASSED"; else echo "SMOKE TEST FAILED"; exit 1; fi
