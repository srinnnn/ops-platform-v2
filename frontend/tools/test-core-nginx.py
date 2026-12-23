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
cmp /fixture/core-base.location /etc/nginx/core-sit.location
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
      return 200 '{"method":"$request_method","uri":"$request_uri","host":"$host","forwarded_host":"$http_x_forwarded_host","proto":"$http_x_forwarded_proto","auth":"$http_authorization","cookie":"$http_cookie","csrf":"$http_x_csrf_token","key":"$http_idempotency_key","length":"$http_content_length"}';
    }
  }
  server {
    listen 8080;
    root /opt/portal;
    set $core_origin "http://127.0.0.1:18082";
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
i=0; until curl -fsS http://127.0.0.1:8080/downloads >/dev/null; do i=$((i+1)); [ "$i" -lt 20 ]; sleep 1; done
curl -fsS http://127.0.0.1:8080/downloads -o /tmp/portal-nginx/connect
cmp /tmp/portal-nginx/connect /opt/portal/index.html
positive() {
  method=$1; path=$2
  code=$(curl --silent --show-error --max-time 5 -X "$method" --data-binary '{}' \
    -H 'Content-Type: application/json' --oauth2-bearer "$SYNTHETIC_AUTH_TOKEN" \
    -H "$SYNTHETIC_COOKIE_HEADER" -H "$SYNTHETIC_CSRF_HEADER" \
    -H "$SYNTHETIC_REQUEST_KEY_HEADER" \
    -H 'X-Forwarded-Host: untrusted.invalid' -H 'X-Forwarded-Proto: http' \
    -D /tmp/portal-nginx/headers -o /tmp/portal-nginx/response -w '%{http_code}' "http://127.0.0.1:8080$path?probe=fixture")
  [ "$code" = 200 ] || { echo "CORE_ROUTE_FAILED $method $path $code" >&2; exit 1; }
  printf 'CORE_PROXY_RESPONSE '; cat /tmp/portal-nginx/response; printf '\n'
}
positive GET /api/core/v1/me
positive GET /api/core/v1/me/device-bindings
positive POST /api/core/v1/me/device-bindings/approvals
positive POST /api/core/v1/device-bindings/redeem
positive POST /api/core/v1/device-bindings/refresh
positive POST /api/core/v1/automation/resources/fixture/heartbeats
positive POST /api/core/v1/automation/resources/fixture/device-revocation
positive POST /api/core/v1/files
before=$(wc -l < /tmp/portal-nginx/upstream.log)
closed() {
  code=$(curl --path-as-is -sS --max-time 5 -X "$1" -o /dev/null -D /tmp/portal-nginx/headers -w '%{http_code}' "http://127.0.0.1:8080$2")
  [ "$code" = 503 ] || { echo "UNEXPECTED_DOMAIN_STATUS $1 $2 $code" >&2; exit 1; }
  case "$2" in
    /api/p3/*|/api/p4/*) grep -Eiq '^Cache-Control: no-store[[:space:]]*$' /tmp/portal-nginx/headers ;;
  esac
}
for path in /api/p1/run /api/p2/run /api/p3/v1/health /api/p4/v2/standards \
    /api/p4/v1/fixture/x /api/p4/v1/fixture-collection /api/p4/v1/pilot-shops \
    /api/p4/v1/fixture/tasks/task-fixture/stop-credential /api/p4/v1/tasks/task-fixture/stop-credential/extra \
    /api/p4/v1/tasks/task-fixture/archive/retry /api/p4/v1/tasks/task-fixture/stop-proof/extra \
    /api/p4/v1/fixture/workbook-preparations/task-fixture/freeze/extra /api/p4/v1/fixture/workbook-preparations/task.fixture/freeze \
    /api/p4/v1/tasks-evil /api/p4/v1/tasks/task.fixture /p1/old /p2/old /p3/old /p4/old /p4/connect /workbench/old \
    /api/p4/v1/tasks/task-fixture/%2e%2e/%2e%2e/fixture/execute /api/core/v1/fixture/price-verifications \
    /api/core/v1/fixture/price-workspaces/shop/files /api/core/v1/fixture/verification-workspaces/shop/files; do
  closed POST "$path"
done
for action in task-preparations workbook-inspections workbook-filter-values workbook-previews workbook-preparations \
    workbook-preparations/task-fixture/freeze price-verifications price-verifications/inspection \
    price-verifications/task-fixture preview tasks activities promotion-observation promotion-history \
    promotion-reader/claim promotion-reader/status promotion-reader/complete promotion-reader/fail; do
  closed GET "/api/p4/v1/fixture/$action"
  closed POST "/api/p4/v1/fixture/$action"
done
for action in activities current template preview manual confirm history save confirm/extra; do
  closed POST "/api/p3/v1/fixture/standard/$action"
done
for action in input input/content input/prepared original archive/output dispatch schedule progress results stop-proof \
    stop-credential capture result files/file-fixture/access-authorizations 'files/file-fixture?authorization_id=synthetic'; do
  for method in GET POST PUT DELETE; do closed "$method" "/api/p4/v1/tasks/task-fixture/$action"; done
done
for action in resume dispatch captures collector-captures collector-context collector-result \
    coupon-reviews collector-coupon-reviews generate-products issue-handling; do
  closed POST "/api/p4/v1/fixture/tasks/task-fixture/$action"
done
for action in coupon-archive/retry archive/retry archive/retry/extra; do
  closed POST "/api/p4/v1/tasks/0123456789abcdef0123456789abcdef/$action"
done
for query in 'brand_id=fixture&application_id=example' 'application_id=example&brand_id=fixture&cursor=20' \
    'brand_id=unknown&application_id=example&application_id=other'; do
  closed GET "/api/p4/v1/tasks?$query"
  closed GET "/api/p4/v1/pilot-shops?$query"
done
after=$(wc -l < /tmp/portal-nginx/upstream.log)
[ "$before" = 8 ] && [ "$after" = "$before" ]
echo CORE_NGINX_SCOPE_PASS
'''

result = subprocess.run([
    'docker', 'run', '--pull=never', '--rm', '-i', '--network', 'none', '--entrypoint', '/bin/sh',
    '--env', f'SYNTHETIC_AUTH_TOKEN={auth_token}',
    '--env', f'SYNTHETIC_CSRF_HEADER=X-CSRF-Token: {csrf_token}',
    '--env', f'SYNTHETIC_COOKIE_HEADER=Cookie: fixture-session={session_token}',
    '--env', f'SYNTHETIC_REQUEST_KEY_HEADER=Idempotency-Key: {request_key}',
    '-v', f'{deploy}:/fixture:ro',
    image, '-s'], input=shell.encode(), capture_output=True)
text = result.stdout.decode('utf-8', errors='replace')
rows = [json.loads(line.split(' ', 1)[1]) for line in text.splitlines() if line.startswith('CORE_PROXY_RESPONSE ')]
if len(rows) != 8:
    sys.stderr.write(result.stderr.decode('utf-8', errors='replace'))
    raise SystemExit('Missing public proxy responses')
expected = [('GET', 'me'), ('GET', 'me/device-bindings'), ('POST', 'me/device-bindings/approvals'),
            ('POST', 'device-bindings/redeem'), ('POST', 'device-bindings/refresh'),
            ('POST', 'automation/resources/fixture/heartbeats'),
            ('POST', 'automation/resources/fixture/device-revocation'), ('POST', 'files')]
for row, (method, path) in zip(rows, expected):
    if (row['host'] != 'portal.fixture.invalid' or row['forwarded_host'] != row['host']
            or row['proto'] != 'https' or row['auth'] != 'Bearer ' + auth_token
            or row['cookie'] != 'fixture-session=' + session_token or row['csrf'] != csrf_token
            or row['key'] != request_key or row['length'] != '2' or row['method'] != method
            or row['uri'] != '/api/core/v1/' + path + '?probe=fixture'):
        raise SystemExit('Unexpected public proxy response')
if result.returncode or 'CORE_NGINX_SCOPE_PASS' not in text:
    sys.stderr.write(result.stderr.decode('utf-8', errors='replace'))
    raise SystemExit('CORE_NGINX_REAL_FIXTURE_FAILED')
print('CORE_NGINX_SCOPE_PASS: 8 public calls, closed domains, request headers and body lengths checked')
