#!/usr/bin/env bash
# Smoke test of a built plane-mcp image. Usage: .github/smoke/plane-mcp.sh <image>
set -euo pipefail
image="${1:?usage: $0 <image>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
docker rm -f pm >/dev/null 2>&1 || true
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then docker logs pm >&2 || true; fi
  docker rm -f pm >/dev/null 2>&1 || true
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
cp "$root/apps/plane-mcp/tenants.example.json" "$tmp/tenants.json"
chmod 644 "$tmp/tenants.json"
docker run -d --name pm -p 18083:8080 \
  -v "$tmp/tenants.json:/config/tenants.json:ro" \
  -e PLANE_MCP_PLANE_URL=https://plane.example.com \
  -e PLANE_MCP_ALLOWED_HOSTS=localhost \
  -e PLANE_MCP_ACME_PLANE_SECRET=x "$image"
for _ in $(seq 20); do curl -fs --max-time 2 localhost:18083/healthz && break; sleep 0.5; done
grep -qx ok <<<"$(curl -fs --max-time 5 localhost:18083/healthz)"
docker exec pm wget -q --spider http://localhost:8080/healthz
mcp() {
  curl -s --max-time 5 -X POST localhost:18083/mcp \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H 'MCP-Protocol-Version: 2025-06-18' "$@"
}
init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
mcp -d "$init" | grep -F '"protocolVersion":"2025-06-18"'
tools=$(mcp -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}')
for name in plane_projects plane_my_items plane_item plane_create_item plane_add_comment; do
  grep -F "\"$name\"" <<<"$tools"
done
code=$(mcp -o /dev/null -w '%{http_code}' -H 'Host: evil.example' -d "$init")
case "$code" in 4??) ;; *) echo "foreign Host answered $code, want 4xx" >&2; exit 1 ;; esac
docker logs pm | grep -F '"event":"listening"' | grep -F '"id":"acme"'
docker exec pm test ! -e /app/node_modules
test "$(docker exec pm id -un)" = bun
