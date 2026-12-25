#!/usr/bin/env bash
# Rebuild a single reviewed revision, start all three targets, and probe them concurrently.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
cd "$root"
sha=$(git rev-parse HEAD)
[[ "$sha" == "${EXPECTED_SOURCE_SHA:?pin the full feature commit}" && -z "$(git status --porcelain)" ]] ||
  { echo 'Expected a clean checkout at the pinned source commit'; exit 1; }
[[ -f functions/Dockerfile.integration ]] || {
  echo 'The all-in-one business test belongs to the archived revision. See functions/delivery/p4/README.md.' >&2
  exit 1
}
run=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ops-system.XXXXXXXX")
id=${run##*/}
id=${id,,}
net="$id-net"
core="$id-core"
portal="$id-portal"
functions="$id-functions"
cleanup() {
  local result=$?
  if (( result != 0 )); then
    for name in "$core" "$portal" "$functions"; do
      if [[ "$(docker inspect -f '{{ index .Config.Labels "ops.system.run" }}' "$name" 2>/dev/null || true)" == "$id" ]]; then
        docker inspect -f '{{.Name}} running={{.State.Running}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$name" || true
        docker logs "$name" 2>&1 | grep -Eo "ModuleNotFoundError: No module named '[A-Za-z0-9_.]+'|[A-Za-z.]+Error: [A-Z_0-9]{4,}$|Functions integration child (shared|p2) exited \([0-9-]+\)|P1_DAILY_REPORT_WORKER_NOT_READY" | tail -n 8 || true
      fi
    done
  fi
  for name in "$functions" "$portal" "$core"; do
    if [[ "$(docker inspect -f '{{ index .Config.Labels "ops.system.run" }}' "$name" 2>/dev/null || true)" == "$id" ]]; then
      docker rm -f "$name" >/dev/null || true
    fi
  done
  if [[ "$(docker network inspect -f '{{ index .Labels "ops.system.run" }}' "$net" 2>/dev/null || true)" == "$id" ]]; then
    docker network rm "$net" >/dev/null || true
  fi
  if [[ -d "$run" && "$run" == "${RUNNER_TEMP:-/tmp}/ops-system."* ]]; then
    rm -rf -- "$run"
  fi
}
trap cleanup EXIT
python3 -m venv "$run/browser-env"
"$run/browser-env/bin/pip" install --disable-pip-version-check 'selenium==4.54.0'
label="org.opencontainers.image.revision=$sha"
(
  cd backend
  mkdir -p dist/v2-local
  GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 go build -mod=readonly -tags timetzdata \
    -trimpath -buildvcs=false -ldflags "-X main.sourceCommit=$sha" -o dist/v2-local/ops-core ./cmd/core
)
docker build --label "$label" --build-arg "CORE_SOURCE_SHA=$sha" -f backend/Dockerfile.local -t "$core:$sha" backend
docker build --label "$label" --build-arg VITE_CORE_OPERATION_RECEIPTS=false --build-arg VITE_CORE_OPERATION_RECEIPT_UPLOADS=false -f frontend/Dockerfile.local -t "$portal:$sha" frontend
docker build --label "$label" --build-context p2_ui=frontend/modules/p2-image --build-arg "SOURCE_REVISION=$sha" \
  -f functions/Dockerfile.integration -t "$functions:$sha" functions

mkdir "$run/tls"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$run/tls/tls.key" -out "$run/tls/tls.crt" >/dev/null 2>&1
# Only the Portal's unprivileged process needs the private test key.
sudo chown 101:101 "$run/tls/tls.key"
chmod 755 "$run/tls"
chmod 644 "$run/tls/tls.crt"
python3 tests/system/core/fixture.py prepare --root "$run/core" --public-origin https://localhost:18443 \
  --source-sha "$sha" --functions-env "$run/functions.env"
docker network create --internal --label "ops.system.run=$id" "$net" >/dev/null
opts=(--detach --label "ops.system.run=$id" --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp)
docker run "${opts[@]}" --name "$core" --network "$net" --user "$(id -u):$(id -g)" \
  --env-file "$run/core/core.env" -v "$run/core:/fixture:rw" "$core:$sha" \
  '/ops-core -command migrate -config /fixture/core.json && /ops-core -command register-ha-contract -config /fixture/core.json && touch /fixture/migrated && until test -f /fixture/seeded; do sleep 1; done && exec /ops-core -command serve -config /fixture/core.json -listen 127.0.0.1:8000' >/dev/null
for ((i=0;i<45;i++)); do
  [[ ! -f "$run/core/migrated" ]] || break
  if [[ "$(docker inspect -f '{{.State.Running}}' "$core")" != true ]]; then
    docker logs "$core" 2>&1 | grep -E '^[A-Z][A-Z0-9_]+$' || true
    exit 1
  fi
  sleep 1
done
test -f "$run/core/migrated"
python3 tests/system/core/fixture.py seed --root "$run/core"
docker run "${opts[@]}" --name "$portal" --network "container:$core" \
  --tmpfs /tmp/portal-nginx:uid=101,gid=101,mode=0700 -v "$run/tls:/run/portal-fixture-tls:ro" \
  -e PORTAL_LOCAL_HTTPS=1 -e PORTAL_CORE_UPSTREAM=127.0.0.1:8000 \
  -e PORTAL_FUNCTIONS_UPSTREAM=127.0.0.1:8080 -e PORTAL_P2_UPSTREAM=127.0.0.1:8766 "$portal:$sha" >/dev/null
docker run "${opts[@]}" --name "$functions" --network "container:$core" \
  --env-file "$run/functions.env" -v "$run/tls/tls.crt:/run/ops-integration/ca.pem:ro" "$functions:$sha" >/dev/null

snapshot() {
  for name in "$core" "$portal" "$functions"; do
    docker inspect -f '{{.Name}} {{.Id}} {{.Image}} {{.State.Pid}} {{.State.Running}} {{.RestartCount}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$name"
  done
}
pid=$(docker inspect -f '{{.State.Pid}}' "$core")
origin=https://localhost:18443
ready=false
for ((i=0;i<90;i++)); do
  if ! snapshot | awk -v sha="$sha" '$5!="true" || $6!="0" || $7!=sha {bad=1} END{exit bad}'; then
    echo 'A component exited before readiness.'
    for name in "$functions" "$portal" "$core"; do
      docker inspect -f '{{.Name}} running={{.State.Running}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$name"
      docker logs "$name" 2>&1 | grep -E '^[A-Za-z._]+Error: [A-Z_0-9]+$|^SYSTEM_START_[A-Z_]+$|^[A-Z_]{5,}$|\[emerg\]' | tail -n 8 || true
    done
    exit 1
  fi
  if sudo nsenter -t "$pid" -n curl --noproxy '*' --fail-early -fsS --max-time 2 --cacert "$run/tls/tls.crt" \
       "$origin/api/p3/v1/health" "$origin/workbench/p2/healthz" >/dev/null 2>&1 \
     && docker exec "$functions" python /app/delivery/integration/run.py --health >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]] || { echo 'Timed out waiting for Portal HTTPS and all Functions workers'; exit 1; }
snapshot >"$run/before"
in_namespace=(sudo nsenter -t "$pid" -n --setuid "$(id -u)" --setgid "$(id -g)")
"${in_namespace[@]}" python3 -B "$root/tests/system/verify.py" "$run"
"${in_namespace[@]}" env HOME="$run" "$run/browser-env/bin/python" -B "$root/tests/system/browser.py" "$run"
snapshot >"$run/after"
cmp "$run/before" "$run/after"
echo "Accepted source $sha in three uninterrupted containers"
cat "$run/after"
echo "SYSTEM_RESULT $(cat "$run/results.json")"
echo "SYSTEM_BROWSER_RESULT $(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))))' "$run/browser-results.json")"
