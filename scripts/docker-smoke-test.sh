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
# own subnets (production uses 172.31.254.0/28 + .16/28) and the matching host gateways as trusted proxies
export EDGE_SUBNET=172.31.254.32/28 APP_SUBNET=172.31.254.48/28 TRUSTED_PROXIES="172.31.254.33 172.31.254.49"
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
check "api container has no published port" sh -c "! docker compose -p $PROJECT ps api | grep -q -- '->'"
check "web runs as non-root"  sh -c "test \"\$(docker compose -p $PROJECT exec -T web id -u)\" != 0"
check "api runs as non-root"  sh -c "test \"\$(docker compose -p $PROJECT exec -T api id -u)\" != 0"
check "dev server not in image" sh -c "! docker compose -p $PROJECT exec -T web sh -c 'command -v node || ls /usr/share/nginx/html/node_modules' >/dev/null 2>&1"

echo "== client IP / trusted proxy (R19)"
# SPA routes are logged as /index.html, so the probes use distinct real files / methods.
curl -s -o /dev/null -H 'X-Real-IP: 203.0.113.77' "$BASE/theme-boot.js"                    # from the host = reverse-proxy position
compose exec -T web wget -q -O /dev/null --header 'X-Real-IP: 203.0.113.99' "http://127.0.0.1:8080$ASSET" || true   # untrusted peer
curl -s -o /dev/null -I -H 'CF-Connecting-IP: 203.0.113.55' "$BASE/theme-boot.js"          # header not trusted in X-Real-IP mode
sleep 1
WEBLOG=$(compose logs --no-color web 2>/dev/null)
printf '%s\n' "$WEBLOG" | grep -E 'GET /theme-boot.js|GET /assets/|HEAD /theme-boot.js' | sed 's/^/    log: /' | tail -6
check "trusted proxy (host) sets client IP"   sh -c "printf '%s' \"\$0\" | grep -Eq '\| 203\.0\.113\.77 \[.*GET /theme-boot\.js'" "$WEBLOG"
check "untrusted peer cannot spoof client IP" sh -c "! printf '%s' \"\$0\" | grep -q '203.0.113.99' && printf '%s' \"\$0\" | grep -Eq '\| 127\.0\.0\.1 \[.*GET /assets/'" "$WEBLOG"
check "CF-Connecting-IP ignored (X-Real-IP mode)" sh -c "! printf '%s' \"\$0\" | grep -q '203.0.113.55'" "$WEBLOG"
check "too broad TRUSTED_PROXIES refuses to start" sh -c "out=\$(timeout 30 docker run --rm --read-only --tmpfs /tmp:mode=1777 --tmpfs /etc/nginx/conf.d:mode=1777 -e TRUSTED_PROXIES=172.16.0.0/12 -e SUPABASE_URL=https://x.supabase.co semester2plattform-web:smoke 2>&1); rc=\$?; test \$rc -ne 0 -a \$rc -ne 124 && printf '%s' \"\$out\" | grep -q 'too broad'"

echo
if [ $fail -eq 0 ]; then echo "SMOKE TEST PASSED"; else echo "SMOKE TEST FAILED"; exit 1; fi
