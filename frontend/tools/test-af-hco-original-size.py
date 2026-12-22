"""Check the actual Nginx file path with synthetic bytes and no external network."""
import pathlib
import subprocess
import sys

deployment = pathlib.Path(__file__).resolve().parents[1] / "deploy"
image = sys.argv[1] if len(sys.argv) > 1 else "ops-sit-workstation:local-verification"
shell = r'''set -eu
cmp /fixture/core-base.location /etc/nginx/core-sit.location
cmp /fixture/af-hco-proxy.location /etc/nginx/af-hco-proxy.location
mkdir -p /tmp/portal-nginx /tmp/size-upstream
chmod 777 /tmp/size-upstream
awk 'BEGIN { done=0 } /^    server \{/ && !done {
 print "    server { listen 18081; client_max_body_size 24m; location / { root /tmp/size-upstream; dav_methods PUT; create_full_put_path on; } }"; done=1
} {print}' /fixture/nginx.conf > /tmp/portal-nginx/size-test.conf
cat > /tmp/portal-nginx/core-route-base.conf <<'EOF'
set $core_origin "http://127.0.0.1:18081";
set $af_hco_origin "http://127.0.0.1:18081";
set $portal_server_name "fixture.example";
include /fixture/core-base.location;
EOF
nginx -t -c /tmp/portal-nginx/size-test.conf
nginx -c /tmp/portal-nginx/size-test.conf -g 'daemon off;' & pid=$!
trap 'kill -QUIT "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :' EXIT
i=0; until curl -fsS http://127.0.0.1:8080/customize_health >/dev/null; do
 i=$((i+1)); [ "$i" -lt 20 ]; sleep 1
done
dd if=/dev/zero of=/tmp/source-15m bs=1048576 count=15 2>/dev/null
dd if=/dev/zero of=/tmp/source-22m bs=1048576 count=22 2>/dev/null
for path in /api/p4/v1/tasks/synthetic/original /api/core/v1/synthetic-original; do
 status=$(curl -sS --max-time 30 --upload-file /tmp/source-15m -o /tmp/size-response -w '%{http_code}' "http://127.0.0.1:8080$path")
 [ "$status" = 201 ]
 cmp /tmp/source-15m "/tmp/size-upstream$path"
done
status=$(curl -sS --max-time 30 --upload-file /tmp/source-22m -o /tmp/size-response -w '%{http_code}' http://127.0.0.1:8080/api/p4/v1/tasks/too-large/original)
[ "$status" = 413 ]
test ! -e /tmp/size-upstream/api/p4/v1/tasks/too-large/original
status=$(curl -sS --max-time 30 --upload-file /tmp/source-15m -o /tmp/size-response -w '%{http_code}' http://127.0.0.1:8080/api/p4/v1/bape/tasks)
case "$status" in 413|503) ;; *) exit 1;; esac
status=$(curl -sS --max-time 5 -o /tmp/size-response -w '%{http_code}' http://127.0.0.1:8080/api/p4/v1/bape/tasks)
[ "$status" = 503 ]
echo AF_HCO_ORIGINAL_15M_EXACT_BYTES_PASS
echo CORE_PROXY_15M_EXACT_BYTES_PASS
echo ABOVE_PROXY_LIMIT_REJECTED_PASS
echo HISTORICAL_ROUTE_CLOSED_PASS
'''
result = subprocess.run([
    "docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "/bin/sh",
    "-v", str(deployment) + ":/fixture:ro",
    image, "-s"], input=shell.encode("utf-8"), check=False)
sys.exit(result.returncode)
