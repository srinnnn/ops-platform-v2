"""Real Nginx method/path isolation with synthetic upstreams, no company calls."""
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

image = sys.argv[1]
# Random test-only input, used solely against the network-isolated fixture.
auth_token = "fixture-" + uuid4().hex
csrf_token = uuid4().hex
session_token = uuid4().hex
request_key = uuid4().hex
deploy = Path(__file__).resolve().parents[1] / 'deploy'
shell = r'''set -eu
mkdir -p /tmp/portal-nginx
cat > /tmp/portal-nginx/test.conf <<'EOF'
worker_processes 1;
pid /tmp/portal-nginx/test.pid;
error_log /dev/stderr warn;
events {}
http {
  log_format upstream '$request_method $status';
  access_log off;
  client_body_temp_path /tmp/portal-nginx/client_temp;
  proxy_temp_path /tmp/portal-nginx/proxy_temp;
  fastcgi_temp_path /tmp/portal-nginx/fastcgi_temp;
  uwsgi_temp_path /tmp/portal-nginx/uwsgi_temp;
  scgi_temp_path /tmp/portal-nginx/scgi_temp;
  server {
    listen 18082;
    access_log /tmp/portal-nginx/upstream.log upstream;
    location / {
      default_type application/json;
      return 200 '{"method":"$request_method","uri":"$request_uri","host":"$host","forwarded_host":"$http_x_forwarded_host","proto":"$http_x_forwarded_proto","auth":"$http_authorization","cookie":"$http_cookie","csrf":"$http_x_csrf_token","key":"$http_idempotency_key","protocol":"$http_x_p4_anf_protocol","length":"$http_content_length"}';
    }
  }
  server {
    listen 8080;
    root /opt/portal;
    set $core_origin "http://127.0.0.1:18082";
    set $af_hco_origin "http://127.0.0.1:18082";
    set $portal_server_name "portal.fixture.invalid";
    include /fixture/core-base.location;
    location = /index.html { add_header Cache-Control no-store always; }
    location /api/ { return 503; }
    location / { try_files $uri $uri/ /index.html; }
  }
}
EOF
nginx -t -c /tmp/portal-nginx/test.conf
nginx -c /tmp/portal-nginx/test.conf -g 'daemon off;' & pid=$!
trap 'kill -QUIT "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :' EXIT
i=0; until curl -fsS http://127.0.0.1:8080/p4/connect >/dev/null; do i=$((i+1)); [ "$i" -lt 20 ]; sleep 1; done
curl -fsS http://127.0.0.1:8080/p4/connect -o /tmp/portal-nginx/connect
cmp /tmp/portal-nginx/connect /opt/portal/index.html
positive() {
  method=$1; path=$2
  code=$(curl --silent --show-error --max-time 5 -X "$method" --data-binary '{}' \
    -H 'Content-Type: application/json' --oauth2-bearer "$SYNTHETIC_AUTH_TOKEN" \
    -H "$SYNTHETIC_COOKIE_HEADER" -H "$SYNTHETIC_CSRF_HEADER" \
    -H "$SYNTHETIC_REQUEST_KEY_HEADER" -H 'X-P4-Anf-Protocol: AF_HCO_REVIEW_V1' \
    -H 'X-Forwarded-Host: untrusted.invalid' -H 'X-Forwarded-Proto: http' \
    -D /tmp/portal-nginx/headers -o /tmp/portal-nginx/response -w '%{http_code}' "http://127.0.0.1:8080$path?probe=fixture")
  [ "$code" = 200 ] || { echo "AF_ROUTE_FAILED $method $path $code" >&2; exit 1; }
  printf 'AF_PROXY_RESPONSE '; cat /tmp/portal-nginx/response; printf '\n'
}
positive POST /api/p4/v1/tasks
for path in workbook-inspections workbook-filter-values workbook-previews; do positive POST "/api/p4/v1/anf/$path"; done
positive GET /api/p4/v1/anf/task-preparations
positive GET /api/p4/v1/anf/workbook-preparations
positive POST /api/p4/v1/anf/workbook-preparations
positive POST /api/p4/v1/anf/workbook-preparations/task-fixture/freeze
for path in '' /input /input/content /input/prepared; do positive GET "/api/p4/v1/tasks/task-fixture$path"; done
for path in original archive/output; do positive PUT "/api/p4/v1/tasks/task-fixture/$path"; done
for path in dispatch schedule progress results stop-proof stop-credential; do positive POST "/api/p4/v1/tasks/task-fixture/$path"; done
grep -Eiq '^Cache-Control: no-store[[:space:]]*$' /tmp/portal-nginx/headers
before=$(wc -l < /tmp/portal-nginx/upstream.log)
for path in /api/p1/run /api/p2/run /api/p3/v1/health /api/p4/v2/standards \
    /api/p4/v1/bape/x /api/p4/v1/anf-collection /api/p4/v1/pilot-shops \
    /api/p4/v1/rapido/tasks/task-fixture/stop-credential /api/p4/v1/tasks/task-fixture/stop-credential/extra \
    /api/p4/v1/tasks/task-fixture/archive/retry /api/p4/v1/tasks/task-fixture/stop-proof/extra \
    /api/p4/v1/anf/workbook-preparations/task-fixture/freeze/extra /api/p4/v1/anf/workbook-preparations/task.fixture/freeze \
    /api/p4/v1/tasks-evil /api/p4/v1/tasks/task.fixture /p1/old /p2/old /p3/old /p4/old /workbench/old \
    /api/p4/v1/tasks/task-fixture/%2e%2e/%2e%2e/bape/execute; do
  code=$(curl --path-as-is -sS --max-time 5 -X POST -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$path")
  case "$code" in 400|403|404|405|503) ;; *) echo "FORBIDDEN_ROUTE_REACHED $path $code" >&2; exit 1;; esac
done
for pair in 'GET /api/p4/v1/tasks/task-fixture/stop-credential' 'GET /api/p4/v1/tasks' 'POST /api/p4/v1/tasks/task-fixture' 'GET /api/p4/v1/tasks/task-fixture/original' 'DELETE /api/p4/v1/tasks/task-fixture/dispatch' 'DELETE /api/p4/v1/anf/workbook-preparations' 'GET /api/p4/v1/anf/workbook-preparations/task-fixture/freeze' 'POST /api/p4/v1/tasks/task-fixture/input/prepared'; do
  set -- $pair
  code=$(curl -sS --max-time 5 -X "$1" -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$2")
  [ "$code" = 405 ] || exit 1
done
after=$(wc -l < /tmp/portal-nginx/upstream.log)
[ "$before" = 20 ] && [ "$after" = "$before" ]
echo AF_HCO_NGINX_SCOPE_PASS
'''

result = subprocess.run([
    'docker', 'run', '--rm', '-i', '--network', 'none', '--entrypoint', '/bin/sh',
    '--env', f'SYNTHETIC_AUTH_TOKEN={auth_token}',
    '--env', f'SYNTHETIC_CSRF_HEADER=X-CSRF-Token: {csrf_token}',
    '--env', f'SYNTHETIC_COOKIE_HEADER=Cookie: fixture-session={session_token}',
    '--env', f'SYNTHETIC_REQUEST_KEY_HEADER=Idempotency-Key: {request_key}',
    '-v', f'{deploy}:/fixture:ro',
    '-v', f'{deploy / "af-hco-proxy.location"}:/etc/nginx/af-hco-proxy.location:ro',
    image, '-s'], input=shell.encode(), capture_output=True)
text = result.stdout.decode('utf-8', errors='replace')
for line in text.splitlines():
    if not line.startswith('AF_PROXY_RESPONSE '):
        continue
    row = json.loads(line.removeprefix('AF_PROXY_RESPONSE '))
    assert row['host'] == row['forwarded_host'] == 'portal.fixture.invalid'
    assert row['proto'] == 'https' and row['auth'] == 'Bearer ' + auth_token
    assert row['cookie'] == 'fixture-session=' + session_token and row['csrf'] == csrf_token
    assert row['key'] == request_key and row['protocol'] == 'AF_HCO_REVIEW_V1'
    assert row['length'] == '2' and row['uri'].endswith('?probe=fixture')
if result.returncode or 'AF_HCO_NGINX_SCOPE_PASS' not in text:
    sys.stderr.write(result.stderr.decode('utf-8', errors='replace'))
    raise SystemExit('AF_HCO_NGINX_REAL_FIXTURE_FAILED')
print('AF_HCO_NGINX_SCOPE_PASS: 20 exact consumers, forbidden paths zero upstream hits, headers/query/length preserved, original approval page')
