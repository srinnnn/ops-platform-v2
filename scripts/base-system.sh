#!/usr/bin/env bash
# Linux-only same-source synthetic smoke; no Functions, company configuration or host ports.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
cd "$root"
sha=$(git rev-parse HEAD)
[[ "$sha" == "${EXPECTED_SOURCE_SHA:?pin the exact source commit}" && -z "$(git status --porcelain)" ]] ||
  { echo 'Expected a clean checkout at the pinned source commit' >&2; exit 1; }
run=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ops-base.XXXXXXXX")
id=${run##*/}; id=${id,,}
core="$id-core"; portal="$id-portal"
cleanup() {
  local result=$?
  for name in "$portal" "$core"; do
    if [[ "$(docker inspect -f '{{ index .Config.Labels "ops.base.run" }}' "$name" 2>/dev/null || true)" == "$id" ]]; then
      if (( result != 0 )); then
        docker inspect -f '{{.Name}} running={{.State.Running}} exit={{.State.ExitCode}}' "$name" || true
        # Only known local startup diagnostics; never print arbitrary Core logs,
        # request bodies, environment values, cookies or synthetic credentials.
        docker logs "$name" 2>&1 |
          grep -E '^sed: /etc/nginx/nginx.conf: Permission denied$|^Missing local IPv4 DNS resolver$|^Expected readable tls.crt and tls.key in /run/portal-fixture-tls$|nginx: \[(emerg|alert|crit|error)\]' |
          sed -E 's#https?://[^ ]+#[REDACTED_ORIGIN]#g' | tail -n 12 || true
      fi
      docker rm -f "$name" >/dev/null || true
    fi
  done
  if [[ -d "$run" && "$run" == "${RUNNER_TEMP:-/tmp}/ops-base."* ]]; then rm -rf -- "$run"; fi
}
trap cleanup EXIT
# Deliberately create dedicated contexts. The company .dockerignore allows only
# company release artifacts and must not be loosened for local verification.
mkdir -p "$run/portal/frontend" "$run/portal/deploy" "$run/core/dist/v2-local" "$run/core/config" "$run/fixture" "$run/tls"
cp frontend/Dockerfile.local "$run/portal/Dockerfile"
cp frontend/frontend/{package.json,pnpm-lock.yaml,pnpm-workspace.yaml,index.html,tsconfig.json,vite.config.ts,THIRD_PARTY_NOTICES.md} "$run/portal/frontend/"
cp -R frontend/frontend/src "$run/portal/frontend/src"
git archive HEAD:frontend/frontend public | tar -x -C "$run/portal/frontend"
cp frontend/deploy/{nginx.conf,portal-local} "$run/portal/deploy/"
cp backend/Dockerfile.local "$run/core/Dockerfile"
cp backend/config/local-container.example.json "$run/core/config/"
(
  cd backend
  GOTOOLCHAIN=local GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 \
    go build -mod=readonly -tags timetzdata,baseplatform -trimpath -buildvcs=false \
    -ldflags "-X main.sourceCommit=$sha" -o "$run/core/dist/v2-local/ops-core" ./cmd/core
)
go version -m "$run/core/dist/v2-local/ops-core" | grep -F -- "-tags=timetzdata,baseplatform"
docker build --label "org.opencontainers.image.revision=$sha" --build-arg "CORE_SOURCE_SHA=$sha" -t "$core:$sha" "$run/core"
docker build --label "org.opencontainers.image.revision=$sha" --build-arg VITE_CORE_OPERATION_RECEIPTS=true --build-arg VITE_CORE_OPERATION_RECEIPT_UPLOADS=true -t "$portal:$sha" "$run/portal"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$run/tls/tls.key" -out "$run/tls/tls.crt" >/dev/null 2>&1
sudo chown 101:101 "$run/tls/tls.key"
chmod 755 "$run/tls"; chmod 644 "$run/tls/tls.crt"
python3 - "$run/fixture" <<'PY'
import json,sys
from pathlib import Path
root=Path(sys.argv[1])
(root/'config.json').write_text(json.dumps({
 'mode':'test','enable_local_adapters':False,
 'database_driver':'sqlite','database_dsn':'/fixture/core.sqlite3',
 'storage_root':'/fixture/storage','public_origin':'https://localhost:18443',
 'operation_receipts':True,'operation_receipt_uploads':True,
}))
PY
opts=(--detach --label "ops.base.run=$id" --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp)
docker run "${opts[@]}" --name "$core" --network none --user "$(id -u):$(id -g)" \
  -v "$run/fixture:/fixture:rw" "$core:$sha" \
  '/ops-core -command migrate -config /fixture/config.json && exec /ops-core -command serve -config /fixture/config.json -listen 127.0.0.1:8000' >/dev/null
ready=false
for ((i=0;i<45;i++)); do
  if docker exec "$core" wget -q -O /dev/null http://127.0.0.1:8000/health/ready; then ready=true; break; fi
  [[ "$(docker inspect -f '{{.State.Running}}' "$core")" == true ]] || { echo 'Base Core exited before readiness'; exit 1; }
  sleep 1
done
[[ "$ready" == true ]] || { echo 'Base Core readiness timed out'; exit 1; }
docker run "${opts[@]}" --name "$portal" --network "container:$core" \
  --tmpfs /tmp/portal-nginx:uid=101,gid=101,mode=0700 -v "$run/tls:/run/portal-fixture-tls:ro" \
  -e PORTAL_LOCAL_HTTPS=1 -e PORTAL_CORE_UPSTREAM=127.0.0.1:8000 "$portal:$sha" >/dev/null
pid=$(docker inspect -f '{{.State.Pid}}' "$core")
curl_base=(sudo nsenter -t "$pid" -n curl --noproxy '*' --silent --show-error --max-time 5 --cacert "$run/tls/tls.crt")
ready=false
for ((i=0;i<30;i++)); do
  if "${curl_base[@]}" --fail https://localhost:18443/customize_health >/dev/null 2>&1; then ready=true; break; fi
  [[ "$(docker inspect -f '{{.State.Running}}' "$portal")" == true ]] || { echo 'Portal exited before HTTPS readiness'; exit 1; }
  sleep 1
done
[[ "$ready" == true ]] || { echo 'Portal HTTPS readiness timed out'; exit 1; }
# Real HTTPS through the static Portal and its Core proxy. Anonymous read is
# intentionally unauthorized; a static HTML fallback cannot satisfy this check.
"${curl_base[@]}" --fail https://localhost:18443/ > "$run/index.html"
grep -q '<div id="root">' "$run/index.html"
# curl enters the network namespace as root. Create its response file as the
# runner first so the existing 0600 owner can read it without widening access.
: > "$run/api.json"
for path in /api/core/v1/brands /api/core/v1/operations/550e8400-e29b-41d4-a716-446655440018; do
  code=$("${curl_base[@]}" -o "$run/api.json" -w '%{http_code}' "https://localhost:18443$path")
  [[ "$code" == 401 ]] || { echo "Expected protected Core route 401: $path ($code)"; exit 1; }
  python3 -c 'import json,sys; assert isinstance(json.load(open(sys.argv[1])),dict)' "$run/api.json"
done
for path in /api/p1/health /api/p2/health /api/p3/v1/health /api/p4/health /workbench/ /workbench/p2/ /p1/brand/app/; do
  code=$("${curl_base[@]}" -o /dev/null -w '%{http_code}' "https://localhost:18443$path")
  [[ "$code" == 404 || "$code" == 503 ]] || { echo "Historical route not rejected: $path ($code)"; exit 1; }
done
for name in "$core" "$portal"; do
  [[ "$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$name")" == "$sha" ]]
  [[ "$(docker inspect -f '{{.State.Running}} {{.RestartCount}}' "$name")" == 'true 0' ]]
done
[[ "$(docker ps -q --filter "label=ops.base.run=$id" | wc -l)" -eq 2 ]]
echo "BASE_SYSTEM_RESULT source=$sha status=PASS_SYNTHETIC portal_core=2 functions=0 receipts=true uploads=true company=NOT_RUN"
