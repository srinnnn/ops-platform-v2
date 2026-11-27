#!/usr/bin/env bash
set -Eeuo pipefail

revision=$(git rev-parse HEAD)
[[ "$revision" =~ ^[0-9a-f]{40}$ && "$revision" == "$P4_SOURCE_REVISION" ]]
image_path="rsc-1zu/rsc-1zu_ops-p1-data:${revision:0:7}"
image="ic-harbor.baozun.com/$image_path"
shanghai_image="alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/$image_path"
target=${BUSINESS_BUILD_TARGET:-p4-only}
case "$target" in
    p4-only)
        [[ "${BRANCH_NAME:-}" == master && -z "${CHANGE_ID:-}" ]] ||
            { echo 'P4 publication requires the master branch job' >&2; exit 1; }
        build_image=$image
        output=dist/p4-bee
        ;;
    sit-pilots)
        # Keep the local validation artifact outside the release tag and archive.
        build_image="ops-p1-data-sit-pilots-validation:$revision"
        output=dist/p4-bee-validation
        ;;
    *) echo 'Invalid BUSINESS_BUILD_TARGET' >&2; exit 1 ;;
esac
# Verify the exact package inventories before constructing the named local contexts.
base=${FUNCTIONS_BASE_IMAGE:?Set FUNCTIONS_BASE_IMAGE to the approved digest reference}
[[ "$base" =~ ^[a-z0-9][a-z0-9./:_-]*@sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73$ ]] ||
    { echo 'Invalid Functions base image' >&2; exit 1; }
p4=$(cd -- "${P4_RUNTIME_DIR:-delivery/p4/runtime}" && pwd -P)
verify=(--target "$target" --p4-runtime "$p4")
contexts=(--build-context "p4_runtime=$p4")
if [[ "$target" == sit-pilots ]]; then
    p1=$(cd -- "${P1_RUNTIME_DIR:?Set P1_RUNTIME_DIR}" && pwd -P)
    compat=$(cd -- "${P1_BASE_COMPAT_DIR:?Set P1_BASE_COMPAT_DIR}" && pwd -P)
    verify+=(--p1-runtime "$p1" --p1-base-compat "$compat")
    contexts+=(--build-context "p1_runtime=$p1" --build-context "p1_base_compat=$compat")
fi
python3 -B scripts/verify-offline-inputs.py "${verify[@]}"
test -r delivery/p4/ci.json
test -r delivery/p4/biore-web-shanghai-sit.json
sit_mount=(--mount "type=bind,src=$PWD/delivery/p4/biore-web-shanghai-sit.json,dst=/etc/ops-p4/biore-web-shanghai-sit.json,readonly")
[[ "$(docker info --format '{{.OSType}}')" == linux ]]
mkdir -p "$output"
container=''

cleanup() {
    if [[ -n "$container" ]]; then
        docker logs "$container" > "$output/container.log" 2>&1 || true
        docker rm -f "$container" >/dev/null || true
    fi
}
trap cleanup EXIT

DOCKER_BUILDKIT=1 docker build --pull=false --network=none --target "$target" \
    --build-arg "BASE_IMAGE=$base" "${contexts[@]}" \
    --build-arg "SOURCE_REVISION=$revision" -t "$build_image" .
image_id=$(docker image inspect --format '{{.Id}}' "$build_image")
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$build_image")" == "$revision" ]]
wait_for_health() {
    local deadline=$((SECONDS + 90))
    local status
    while :; do
        status=$(docker inspect --format '{{.State.Status}} {{.State.Health.Status}}' "$container")
        case "$status" in
            'running healthy') return ;;
            'running starting') ;;
            *) printf 'P4 container health check failed: %s\n' "$status" >&2; return 1 ;;
        esac
        (( SECONDS < deadline )) || { echo 'Timed out waiting for P4 startup' >&2; return 1; }
        sleep 2
    done
}

container=$(docker run -d --network none \
    --mount "type=bind,src=$PWD/delivery/p4/ci.json,dst=/etc/ops-p4/smoke.json,readonly" \
    "$image_id" --config /etc/ops-p4/smoke.json)
wait_for_health
docker exec "$container" /opt/p4-python/bin/python3 -c \
    "import json,os,urllib.request; assert os.getuid() != 0; r=urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=2); assert json.load(r)=={'status':'ok','service':'p4'}"
docker inspect --format '{{json .State.Health}}' "$container" > "$output/container-health.json"
docker exec "$container" /opt/p4-python/bin/python3 -m pip list --format=json > "$output/python-packages.json"
docker exec "$container" cat /lib/apk/db/installed > "$output/alpine-packages.txt"
docker logs "$container" > "$output/isolated-container.log" 2>&1
docker rm -f "$container" >/dev/null
container=''

# Select the deployed startup path in an isolated, networkless smoke test.
container=$(docker run -d --network none \
    "${sit_mount[@]}" \
    -e ENV_ORIGIN=sit -e OPS_P4_CONTAINER_PROFILE=biore-web-shanghai-sit \
    -e "OPS_BUSINESS_CORE_WORKLOAD_SECRET=$(printf '%032d' 0 | base64 | tr -d '=\n')" \
    -e "OPS_P4_BIORE_WORKSPACE_SECRET=$(printf '%032d' 1 | base64 | tr -d '=\n')" \
    "$image_id")
wait_for_health
docker exec -i "$container" /opt/p4-python/bin/python3 - <<'PY'
from urllib.error import HTTPError
from urllib.request import urlopen

try:
    with urlopen("http://127.0.0.1:8080/api/p4/v2/tasks", timeout=3) as response:
        raise AssertionError(f"Unauthenticated P4 route returned {response.status}")
except HTTPError as exc:
    if exc.code != 401:
        raise
print("P4_SHANGHAI_SIT_PROFILE_READY")
PY
docker logs "$container" > "$output/biore-web-container.log" 2>&1
docker rm -f "$container" >/dev/null
container=''

# Enable all three P4 scopes without P1. These fixture inputs never enter the image.
container=$(docker run -d --network none \
    "${sit_mount[@]}" \
    -e ENV_ORIGIN=sit -e OPS_P4_CONTAINER_PROFILE=first-pilots-shanghai-sit \
    -e "OPS_FIRST_PILOTS_CONFIG_JSON=$(< delivery/p4/first-pilots-ci.json)" \
    -e "OPS_BUSINESS_CORE_WORKLOAD_SECRET=$(printf '%032d' 0 | base64 | tr -d '=\n')" \
    -e "OPS_P4_BIORE_WORKSPACE_SECRET=$(printf '%032d' 1 | base64 | tr -d '=\n')" \
    -e "OPS_P4_ANF_WORKSPACE_SECRET=$(printf '%032d' 2 | base64 | tr -d '=\n')" \
    -e "OPS_P4_HCO_WORKSPACE_SECRET=$(printf '%032d' 3 | base64 | tr -d '=\n')" \
    -e "OPS_P4_BAPE_WORKSPACE_SECRET=$(printf '%032d' 4 | base64 | tr -d '=\n')" \
    "$image_id")
wait_for_health
docker exec -i "$container" /opt/p4-python/bin/python3 - \
    < delivery/p4/smoke-first-pilots.py | tee "$output/p4-first-pilots-smoke.json"

if [[ "$target" == sit-pilots ]]; then
    docker logs "$container" > "$output/p4-first-pilots-container.log" 2>&1
    docker rm -f "$container" >/dev/null
    container=''
    container=$(docker run -d --network none \
        "${sit_mount[@]}" \
        -e ENV_ORIGIN=sit -e OPS_P4_CONTAINER_PROFILE=first-pilots-shanghai-sit \
        -e 'OPS_FIRST_PILOTS_CONFIG_JSON={"daily_report":{"brand_id":"biore-smoke","application_id":"p1-biore-daily-report"}}' \
        -e "OPS_BUSINESS_CORE_WORKLOAD_SECRET=$(printf '%032d' 0 | base64 | tr -d '=\n')" \
        -e "OPS_P4_BIORE_WORKSPACE_SECRET=$(printf '%032d' 1 | base64 | tr -d '=\n')" \
        -e "OPS_P1_BIORE_WORKSPACE_SECRET=$(printf '%032d' 2 | base64 | tr -d '=\n')" \
        "$image_id")
    wait_for_health
    docker exec -i "$container" /opt/p1-python/bin/python3 - <<'PY' | tee "$output/p1-health.json"
import json
from urllib.request import urlopen

with urlopen("http://127.0.0.1:8002/api/health", timeout=3) as response:
    health = json.load(response)
if health != {"status": "ok", "mode": "core_daily_workspace"}:
    raise RuntimeError(f"Unexpected P1 worker health: {health}")
print(json.dumps(health))
PY
    docker exec -i -e PYTHONPATH=/app:/app/biore/src -e BIORE_CONFIG_ROOT=/app/biore/config \
        "$container" /opt/p1-python/bin/python3 - < delivery/p1/smoke-runtime.py | tee "$output/p1-formula-smoke.txt"
    docker exec "$container" /opt/p1-python/bin/python3 -m pip list --format=json > "$output/p1-python-packages.json"
    printf 'source_commit=%s\nbusiness_target=%s\nvalidation_image=%s\n' \
        "$revision" "$target" "$build_image" | tee "$output/validation.txt"
    exit 0
fi

push_and_verify() {
    local target=$1
    local pull_log=$2
    local digest

    printf 'Publishing %s\n' "$target" >&2
    docker push "$target" >&2 || return 1
    docker pull "$target" | tee "$pull_log" >&2 || return 1
    if [[ "$(docker image inspect --format '{{.Id}}' "$target")" != "$image_id" ]]; then
        printf 'Image ID mismatch after pulling %s\n' "$target" >&2
        return 1
    fi
    digest=$(sed -nE 's/^Digest: (sha256:[0-9a-f]{64})$/\1/p' "$pull_log")
    if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        printf 'Unable to verify the registry digest for %s\n' "$target" >&2
        return 1
    fi
    printf '%s\n' "$digest"
}

docker tag "$image_id" "$shanghai_image"
harbor_digest=$(push_and_verify "$image" "$output/harbor-pull.log")
shanghai_digest=$(push_and_verify "$shanghai_image" "$output/shanghai-pull.log")
if [[ "$harbor_digest" != "$shanghai_digest" ]]; then
    printf 'Registry digest mismatch: Harbor %s, Shanghai %s\n' "$harbor_digest" "$shanghai_digest" >&2
    exit 1
fi
printf 'source_commit=%s\nimage=%s\nshanghai_image=%s\nbusiness_target=%s\n' \
    "$revision" "$image" "$shanghai_image" "$target" | tee "$output/image.txt"
printf '["%s@%s","%s@%s"]\n' \
    "${image%:*}" "$harbor_digest" "${shanghai_image%:*}" "$shanghai_digest" | tee "$output/image-digests.json"
