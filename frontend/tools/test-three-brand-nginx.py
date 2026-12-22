"""Extend the unchanged AF Nginx fixture; synthetic routing only, no business execution."""
import ast
import json
from pathlib import Path
import subprocess
import sys
from uuid import uuid4

# Runtime-generated values belong only to the network-isolated synthetic fixture.
auth_token = 'fixture-' + uuid4().hex
csrf_token = uuid4().hex
session_token = uuid4().hex
request_key = uuid4().hex

here = Path(__file__).resolve().parent
original = ast.parse((here / 'test-af-hco-nginx.py').read_text(encoding='utf-8'))
shell = next(ast.literal_eval(node.value) for node in original.body if isinstance(node, ast.Assign)
             and any(isinstance(target, ast.Name) and target.id == 'shell' for target in node.targets))
shell += r'''
enrolled_before=$(wc -l < /tmp/portal-nginx/upstream.log)
forwarded=0
enrolled() {
  method=$1; path=$2
  code=$(curl --silent --show-error --max-time 5 -X "$method" --data-binary '{}' \
    -H 'Content-Type: application/json' --oauth2-bearer "$SYNTHETIC_AUTH_TOKEN" \
    -H "$SYNTHETIC_COOKIE_HEADER" -H "$SYNTHETIC_CSRF_HEADER" \
    -H "$SYNTHETIC_REQUEST_KEY_HEADER" -H 'X-Forwarded-Host: untrusted.invalid' \
    -H 'X-Forwarded-Proto: http' -o /tmp/portal-nginx/response -w '%{http_code}' "http://127.0.0.1:8080$path")
  [ "$code" = 200 ] || { echo "ENROLLED_ROUTE_FAILED $method $path $code" >&2; exit 1; }
  printf 'ENROLLED_PROXY_RESPONSE '; cat /tmp/portal-nginx/response; printf '\n'
  forwarded=$((forwarded+1))
}
for binding in b3fcfcc319ba669fae2a92780cc62601:p4-bape-price-verification \
    842552234f8c9496f6c55ba2359ae221:p4-rapido-review \
    44fb5b8cf9f4700a8ca57bd06605377e:p4-columbia-review; do
  brand=${binding%%:*}; app=${binding#*:}
  for query in "brand_id=$brand&application_id=$app" "application_id=$app&brand_id=$brand"; do
    enrolled GET "/api/p4/v1/pilot-shops?$query"
    enrolled GET "/api/p4/v1/tasks?$query"
    enrolled GET "/api/p4/v1/tasks?$query&cursor=20"
  done
done
enrolled POST /api/p4/v1/bape/price-verifications
enrolled POST /api/p4/v1/bape/price-verifications/inspection
enrolled GET /api/p4/v1/bape/price-verifications/task-fixture
for path in rapido/tasks columbia/preview columbia/tasks; do enrolled POST "/api/p4/v1/$path"; done
for tool in rapido columbia; do
  for action in resume dispatch captures collector-captures; do enrolled POST "/api/p4/v1/$tool/tasks/task-fixture/$action"; done
  for action in collector-context collector-result; do enrolled GET "/api/p4/v1/$tool/tasks/task-fixture/$action"; done
done
for action in coupon-reviews collector-coupon-reviews generate-products issue-handling; do
  enrolled POST "/api/p4/v1/rapido/tasks/task-fixture/$action"
done
enrolled PUT /api/p4/v1/tasks/task-fixture/bape-capture
enrolled GET /api/p4/v1/tasks/task-fixture/bape-result
for action in activities current template preview manual confirm history; do
  enrolled POST "/api/p3/v1/rapido/standard/$action"
done
for action in activities promotion-observation promotion-history promotion-reader/claim promotion-reader/status promotion-reader/complete promotion-reader/fail; do
  enrolled POST "/api/p4/v1/rapido/$action"
done
enrolled POST /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/coupon-archive/retry
enrolled POST /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/bape-archive/retry
enrolled POST /api/p4/v1/tasks/task-fixture/files/file-fixture/access-authorizations
enrolled GET '/api/p4/v1/tasks/task-fixture/files/file-fixture?authorization_id=synthetic'
enrolled_after=$(wc -l < /tmp/portal-nginx/upstream.log)
[ "$enrolled_after" -eq "$((enrolled_before+forwarded))" ]
for pair in \
 'GET /api/p4/v1/pilot-shops?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review' \
 'GET /api/p4/v1/tasks?brand_id=b3fcfcc319ba669fae2a92780cc62601&application_id=p4-rapido-review' \
 'GET /api/p4/v1/tasks?brand_id=842552234f8c9496f6c55ba2359ae221&application_id=p4-rapido-review&application_id=p4-anf-hco-review' \
 'GET /api/p4/v1/tasks?brand_id=842552234f8c9496f6c55ba2359ae221&application_id=p4-rapido-review&application%5fid=p4-anf-hco-review' \
 'DELETE /api/p4/v1/rapido/tasks/task-fixture/dispatch' \
 'GET /api/p4/v1/columbia/preview' \
 'POST /api/p4/v1/columbia/tasks/task-fixture/issue-handling' \
 'POST /api/p4/v1/rapido/tasks/task-fixture/dispatch/extra' \
 'GET /api/p3/v1/rapido/standard/preview' 'POST /api/p3/v1/rapido/standard/save' \
 'POST /api/p3/v1/rapido/standard/confirm/extra' 'POST /api/p3/v1/rapido/preview' \
 'POST /api/p4/v1/rapido/promotion-reader/submit' 'GET /api/p4/v1/rapido/promotion-observation' \
 'GET /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/coupon-archive/retry' \
 'POST /api/p4/v1/tasks/task-fixture/coupon-archive/retry' \
 'POST /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/archive/retry' \
 'GET /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/bape-archive/retry' \
 'POST /api/p4/v1/tasks/0123456789abcdef0123456789abcdef/bape-archive/retry/extra' \
 'POST /api/p4/v1/tasks/task-fixture/bape-archive/retry' \
 'POST /api/p4/v1/bape/execute' \
 'POST /api/p4/v2/tasks' 'POST /api/p1/run' 'GET /api/p3/v1/health'; do
  set -- $pair
  code=$(curl --path-as-is -sS --max-time 5 -X "$1" -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$2")
  case "$code" in 400|403|404|405|503) ;; *) echo "UNEXPECTED_ENROLLED_UPSTREAM $pair $code" >&2; exit 1;; esac
done
[ "$(wc -l < /tmp/portal-nginx/upstream.log)" -eq "$enrolled_after" ]
echo THREE_BRAND_NGINX_SCOPE_PASS
'''
deploy = here.parent / 'deploy'
result = subprocess.run([
    'docker', 'run', '--pull', 'never', '--rm', '-i', '--network', 'none', '--entrypoint', '/bin/sh',
    '--env', f'SYNTHETIC_AUTH_TOKEN={auth_token}',
    '--env', f'SYNTHETIC_CSRF_HEADER=X-CSRF-Token: {csrf_token}',
    '--env', f'SYNTHETIC_COOKIE_HEADER=Cookie: fixture-session={session_token}',
    '--env', f'SYNTHETIC_REQUEST_KEY_HEADER=Idempotency-Key: {request_key}',
    '-v', f'{deploy}:/fixture:ro',
    '-v', f'{deploy / "af-hco-proxy.location"}:/etc/nginx/af-hco-proxy.location:ro',
    sys.argv[1], '-s'], input=shell.encode(), capture_output=True)
text = result.stdout.decode('utf-8', errors='replace')
for line in text.splitlines():
    if not line.startswith(('AF_PROXY_RESPONSE ', 'ENROLLED_PROXY_RESPONSE ')):
        continue
    row = json.loads(line.split(' ', 1)[1])
    assert row['host'] == row['forwarded_host'] == 'portal.fixture.invalid'
    assert row['proto'] == 'https' and row['auth'] == 'Bearer ' + auth_token
    assert row['cookie'] == 'fixture-session=' + session_token and row['csrf'] == csrf_token
    assert row['key'] == request_key and row['length'] == '2'
    if line.startswith('AF_PROXY_RESPONSE '):
        assert row['protocol'] == 'AF_HCO_REVIEW_V1' and row['uri'].endswith('?probe=fixture')
    else:
        assert row['protocol'] == ''
if result.returncode or 'AF_HCO_NGINX_SCOPE_PASS' not in text or 'THREE_BRAND_NGINX_SCOPE_PASS' not in text:
    sys.stderr.write(result.stderr.decode('utf-8', errors='replace'))
    sys.stderr.write(text)
    raise SystemExit('THREE_BRAND_NGINX_REAL_FIXTURE_FAILED')
print('THREE_BRAND_NGINX_SCOPE_PASS: original AF paths preserved; exact enrolled consumers only; no forbidden upstream hits')
