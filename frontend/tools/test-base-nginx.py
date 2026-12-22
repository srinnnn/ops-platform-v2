"""Exercise the real base Nginx configuration against local synthetic upstreams.

Requires an already available Nginx-compatible Portal image; never builds or pulls.
"""
import pathlib
import subprocess
import sys

image = sys.argv[1] if len(sys.argv) > 1 else "ops-sit-workstation:local-verification"
deployment = pathlib.Path(__file__).resolve().parents[1] / "deploy"
entrypoint_check = r'''set -eu
sh /fixture/ops-portal-base -c /etc/nginx/nginx.conf -g 'daemon off;' & pid=$!
trap 'kill -TERM "$pid" 2>/dev/null || :' EXIT
i=0; until curl -fsS http://127.0.0.1:8080/customize_health >/dev/null; do i=$((i+1)); [ "$i" -lt 20 ]; sleep 1; done
test -s /tmp/portal-nginx/core-route.conf
if grep -Eq 'p4_origin|P4_SIT_SERVICE|functions_origin' /tmp/portal-nginx/core-route.conf; then exit 1; fi
nginx -t -c /etc/nginx/nginx.conf
for path in /api/p1 /api/p2 /api/p3 /api/p4 '/api/p4/v1/tasks?brand_id=fixture' /p1 '/p1/brand/app/api/run?fixture=1' /p2 /p3 /p4 /p4/connect /workbench '/workbench/p2/api/run?fixture=1'; do
  status=$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$path")
  case "$status" in 403|404|405|503) ;; *) echo "Unexpected $status for $path" >&2; exit 1;; esac
done
echo BASE_ENTRYPOINT_FIXTURE_PASS
'''
entry = subprocess.run(
    ["docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "/bin/sh",
     "-e", "ENV_ORIGIN=sit", "-e", "CORE_SIT_SERVICE=core.sit.svc.cluster.local:18081",
     "-e", "PORTAL_SIT_SERVER_NAME=fixture.example", "-e", "P4_SIT_SERVICE=old-invalid!",
     "-e", "PORTAL_FUNCTIONS_UPSTREAM=127.0.0.1:18081",
     "-v", f"{deployment}:/fixture:ro", "-v", f"{deployment / 'nginx.conf'}:/etc/nginx/nginx.conf:ro",
     "-v", f"{deployment / 'core-base.location'}:/etc/nginx/core-sit.location:ro", image, "-s"],
    input=entrypoint_check.encode("utf-8"), check=False,
)
if entry.returncode:
    sys.exit(entry.returncode)
non_sit = subprocess.run(
    ["docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "/bin/sh",
     "-e", "ENV_ORIGIN=local", "-e", "P4_SIT_SERVICE=old-invalid!",
     "-v", f"{deployment}:/fixture:ro", "-v", f"{deployment / 'nginx.conf'}:/etc/nginx/nginx.conf:ro",
     "-v", f"{deployment / 'core-base.location'}:/etc/nginx/core-sit.location:ro", image, "-s"],
    input=entrypoint_check.encode("utf-8"), check=False,
)
if non_sit.returncode:
    sys.exit(non_sit.returncode)
shell = r'''set -eu
test -s /fixture/nginx.conf && test -s /fixture/core-base.location
mkdir -p /tmp/portal-nginx
awk 'BEGIN { done=0 } /^    server \{/ && !done { print "    server { listen 18081; location / { return 200 CORE_FIXTURE; } }"; done=1 } {print}' /fixture/nginx.conf > /tmp/portal-nginx/test.conf
cat > /tmp/portal-nginx/core-route-base.conf <<'EOF'
set $core_origin "http://127.0.0.1:18081";
set $portal_server_name "fixture.example";
set $p4_origin "http://127.0.0.1:18081";
set $functions_origin "http://127.0.0.1:18081";
set $p2_origin "http://127.0.0.1:18081";
set $af_hco_origin "http://127.0.0.1:18081";
include /fixture/core-base.location;
EOF
nginx -t -c /tmp/portal-nginx/test.conf
nginx -c /tmp/portal-nginx/test.conf -g 'daemon off;' & pid=$!
trap 'kill -QUIT "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :' EXIT
i=0; until curl -fsS http://127.0.0.1:8080/customize_health >/dev/null; do i=$((i+1)); [ "$i" -lt 20 ]; sleep 1; done
for path in /api/p3/v1/rapido/standard/activities /api/p4/v1/rapido/promotion-reader/complete /api/p4/v1/rapido/promotion-history; do
  test "$(curl -fsS -X POST "http://127.0.0.1:8080$path")" = CORE_FIXTURE
  test "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$path")" = 405
done
for path in /api/core/v1/me /api/core/v1/me/feedback /api/core/v1/operations '/api/core/v1/me?probe=1'; do
  test "$(curl -fsS "http://127.0.0.1:8080$path")" = CORE_FIXTURE
done
for path in /api/p1 /api/p2 /api/p3 /api/p4 '/api/p4/v1/tasks?brand_id=fixture' /api/p1/run /api/p2/run /api/p3/v1/health /p1 '/p1/brand/app/api/run?fixture=1' /p2 /p3 /p4 /p4/connect /workbench '/workbench/p2/api/run?fixture=1' /workbench/p2/auth/me /api/corex/v1/me; do
  status=$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$path")
  case "$status" in 403|404|405|503) ;; *) echo "Unexpected $status for $path" >&2; exit 1;; esac
done
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/welcome)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/downloads)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/downloads/)" = 200
test "$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/assets/)" = 404
asset=$(find /opt/portal/assets -type f | head -n 1 | sed 's|^/opt/portal||')
test -n "$asset"
test "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$asset")" = 200
echo BASE_NGINX_FIXTURE_PASS
'''
result = subprocess.run(
    ["docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "/bin/sh",
     "-e", "P4_SIT_SERVICE=old-p4.sit.svc.cluster.local:8080",
     "-e", "PORTAL_FUNCTIONS_UPSTREAM=127.0.0.1:18081",
     "-v", f"{deployment}:/fixture:ro", image, "-s"],
    input=shell.encode("utf-8"), check=False,
)
sys.exit(result.returncode)
