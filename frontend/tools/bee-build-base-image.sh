#!/usr/bin/env bash
# Company Jenkins candidate build. Uses the existing authentication to read the pinned base.
set -euo pipefail
[[ "${GIT_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]
[[ "${BUILD_NUMBER:-}" =~ ^[0-9]+$ ]]
test "$(git rev-parse HEAD)" = "$GIT_COMMIT"
test -z "$(git status --porcelain --untracked-files=normal)"
case "${BRANCH_NAME:-}" in
    build/portal-bee-static-build|codex/v2-base-portal) ;;
    *) echo PORTAL_BASE_WRONG_BRANCH >&2; exit 1 ;;
esac

# Observed in company Harbor #10: ic/nginx:1.29.1, Linux/amd64.
base='ic-harbor.baozun.com/ic/nginx@sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9'
output="dist/bee/$BUILD_NUMBER-$GIT_COMMIT"
test -d "$output"
test ! -L "$output"
test ! -e "$output/image-result.txt"
plugin_path=$(python3 -I -B tools/bee-build-assets.py)
test -n "$plugin_path"
printf 'source_commit=%s\nbase_image=%s\nprofile=base-platform\n' "$GIT_COMMIT" "$base" > "$output/image-inputs.txt"
docker version --format '{{.Server.Version}}'
docker pull "$base"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint /bin/sh "$base" -c 'nginx -v; command -v curl; test -s /etc/nginx/mime.types'

# Build from the just-tested static output; no package installation in the runtime image.
docker build --pull --no-cache --build-arg "NGINX_IMAGE=$base" \
    --build-arg "PORTAL_SOURCE_SHA=$GIT_COMMIT" \
    --build-arg 'PORTAL_SOURCE_REPOSITORY=https://git.baozun.com/rsc-1zu/ops-portal' \
    --iidfile "$output/image-id.txt" -f Dockerfile.base .
image_id=$(cat "$output/image-id.txt")
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]]
test "$(docker image inspect --format '{{.Config.User}}' "$image_id")" = '700:700'
test "$(docker image inspect --format '{{.Config.StopSignal}}' "$image_id")" = SIGQUIT
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id")" = "$GIT_COMMIT"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$image_id")" = 'https://git.baozun.com/rsc-1zu/ops-portal'
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image_id")" = 'linux/amd64'

container=''
cleanup() {
    # Remove only this job's container, never other jobs' images or containers.
    if [ -n "$container" ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
}
core_fixture=''
network=''
cleanup_job() {
    cleanup
    if [ -n "$core_fixture" ]; then docker rm -f "$core_fixture" >/dev/null || true; fi
    if [ -n "$network" ]; then docker network rm "$network" >/dev/null || true; fi
}
trap cleanup_job EXIT
# Check the image's own filesystem before any runtime mount can mask it.
docker run --rm --network none --user 700:0 --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint /bin/sh "$image_id" -c \
    'test ! -e /tmp/portal-nginx/nginx.pid && test -w /tmp/portal-nginx && test "$(stat -c %u /tmp/portal-nginx)" = 700'

wait_ready() {
    local ready attempt
    ready=false
    for attempt in $(seq 1 20); do
        if docker exec "$container" curl -fsS --max-time 2 http://127.0.0.1:8080/customize_health > /dev/null; then
            ready=true
            break
        fi
        test "$(docker inspect --format '{{.State.Running}}' "$container")" = true || break
        sleep 1
    done
    if [ "$ready" != true ]; then docker logs "$container"; exit 1; fi
}
stop_gracefully() {
    # Docker honours STOPSIGNAL=SIGQUIT; forced termination fails the exit-code check.
    docker stop --time 10 "$container" >/dev/null
    test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
    cleanup
    container=''
}

# Reproduce SIT's UID 700 / GID 0, using the unmasked image filesystem.
container=$(docker run -d --network none --user 700:0 --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 256 --memory 256m --cpus 1 "$image_id")
wait_ready
test "$(docker exec "$container" id -u)" = 700
test "$(docker exec "$container" id -g)" = 0
docker exec "$container" nginx -t -c /etc/nginx/nginx.conf

# Verify every static byte in the container matches this build's bundle.
(cd frontend/dist && find . -type f -print0 | sort -z | xargs -0 sha256sum) > "$output/image-static.sha256"
docker exec -i "$container" sh -c 'cd /opt/portal && sha256sum -c -' < "$output/image-static.sha256"
test "$(find frontend/dist -type f | wc -l)" = "$(docker exec "$container" sh -c 'find /opt/portal -type f | wc -l')"
printf '%s\n' PORTAL_STATIC_SHA256_BEGIN
cat "$output/image-static.sha256"
printf '%s\n' PORTAL_STATIC_SHA256_END

check_http() {
    local path="$1" expected="$2" actual
    actual=$(docker exec "$container" curl --silent --show-error --max-time 5 \
        --output /tmp/check-body --dump-header /tmp/check-headers \
        --write-out '%{http_code}' "http://127.0.0.1:8080$path")
    test "$actual" = "$expected"
    printf 'HTTP %s %s PASS\n' "$expected" "$path" | tee -a "$output/image-smoke.txt"
}
check_http /customize_health 200
test "$(docker exec "$container" cat /tmp/check-body)" = ok
check_http /p1/fixture/daily/api/health 503
check_http /workbench/p2/auth/me 503
check_http /workbench/p2/dam/api/health 503
for old in /workbench/p2/ /workbench/p2/healthz /workbench/p2/login /workbench/p2/auth/me.js /workbench/fixture/index.html /workbench/fixture-sort/index.html /workbench/other/index.html /p1/fixture/daily/ /p1/fixture/daily/static/daily.js; do
    check_http "$old" 404
done
check_http /admin 200
docker exec "$container" cmp /tmp/check-body /opt/portal/index.html
check_http /workspace/p4 200
docker exec "$container" cmp /tmp/check-body /opt/portal/index.html
check_http /index.html 200
docker exec "$container" grep -qi 'cache-control: no-store' /tmp/check-headers
asset=$(find frontend/dist/assets -maxdepth 1 -name '*.js' -printf '%f\n' | sort | head -n 1)
test -n "$asset"
check_http "/assets/$asset" 200
docker exec "$container" grep -qi 'immutable' /tmp/check-headers
check_http /assets/missing-file.js 404
check_http /downloads 200
docker exec "$container" cmp /tmp/check-body /opt/portal/index.html
check_http "$plugin_path" 200
docker exec "$container" cmp /tmp/check-body "/opt/portal$plugin_path"
check_http /review-extension.json 200
docker exec "$container" cmp /tmp/check-body /opt/portal/review-extension.json
docker exec "$container" grep -qi 'cache-control: no-store' /tmp/check-headers
check_http /assets/employee-client/old/manifest.json 404
check_http /.env 404
check_http /api 503
docker exec "$container" grep -qi 'content-type: application/json' /tmp/check-headers
docker exec "$container" grep -qi 'cache-control: no-store' /tmp/check-headers
check_http /api/core/v1/brands 503
check_http /api/p4/v2/standards 503

# Invoke the exact Docker health command, then wait for Docker's own health state.
docker exec "$container" sh -c 'curl --fail --silent --show-error --max-time 3 http://127.0.0.1:8080/customize_health > /dev/null'
for attempt in $(seq 1 40); do
    health=$(docker inspect --format '{{.State.Health.Status}}' "$container")
    [ "$health" = healthy ] && break
    [ "$health" = unhealthy ] && exit 1
    sleep 1
done
test "$health" = healthy
stop_gracefully
printf 'sit_uid700_unmasked=PASS\nstatic_hashes=PASS\ndocker_health=PASS\nsit_graceful_shutdown=PASS\n' >> "$output/image-smoke.txt"

# Separate hardening regression: only Nginx's owned runtime directory is writable.
container=$(docker run -d --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 256 --memory 256m --cpus 1 \
    --tmpfs /tmp/portal-nginx:rw,nosuid,nodev,noexec,size=64m,uid=700,gid=700,mode=0700 "$image_id")
wait_ready
test "$(docker exec "$container" id -u)" = 700
docker exec "$container" nginx -t -c /etc/nginx/nginx.conf
stop_gracefully
printf 'nonroot=PASS\nreadonly=PASS\nreadonly_graceful_shutdown=PASS\n' >> "$output/image-smoke.txt"

# Reproduce the observed SIT lifecycle on isolated synthetic storage. No host
# path is mounted and no production Pod is touched. Unlike the hardening run,
# this uses Docker's default capabilities (SIT does not set noNewPrivileges).
container=$(docker run -d --network none --user 700:0 --group-add 700 \
    --pids-limit 256 --memory 256m --cpus 1 --env POD_IP=192.0.2.10 \
    --tmpfs /service/mount/app/sit/rsc-1zu/ops-portal:rw,nosuid,nodev,noexec,size=16m,uid=0,gid=0,mode=0755 "$image_id")
test "$(docker exec "$container" id -un)" = vmuser
test "$(docker exec "$container" id -u)" = 700
test "$(docker exec "$container" id -g)" = 0
test "$(docker exec "$container" cat /proc/1/comm)" = ops-portal
docker exec "$container" /bin/sh -c 'sudo rm -rvf /service/logs/app/sit/rsc-1zu/ops-portal /service/logs/app/production/rsc-1zu/ops-portal && sudo mkdir -pv  /service/mount/app/sit/rsc-1zu/ops-portal/$POD_IP  /service/logs/app/sit/rsc-1zu && sudo chown -R vmuser:vmuser /service/mount/app/sit/rsc-1zu/ops-portal/$POD_IP && sudo ln -s /service/mount/app/sit/rsc-1zu/ops-portal/$POD_IP  /service/logs/app/sit/rsc-1zu/ops-portal'
test "$(docker exec "$container" readlink /service/logs/app/sit/rsc-1zu/ops-portal)" = /service/mount/app/sit/rsc-1zu/ops-portal/192.0.2.10
test "$(docker exec "$container" stat -c %u:%g /service/mount/app/sit/rsc-1zu/ops-portal/192.0.2.10)" = 700:700
wait_ready
# The compatibility rule must not grant a general root command or other paths.
if docker exec "$container" sudo -n /bin/sh -c true >/dev/null 2>&1; then
    echo 'Unexpected root shell permission' >&2; exit 1
fi
if docker exec "$container" sudo -n /usr/bin/chown -R vmuser:vmuser /etc >/dev/null 2>&1; then
    echo 'Unexpected permission outside Portal log path' >&2; exit 1
fi
if docker exec "$container" sudo -n /usr/bin/mkdir -pv /service/mount/app/sit/rsc-1zu/ops-portal/../../outside /service/logs/app/sit/rsc-1zu >/dev/null 2>&1; then
    echo 'Unexpected traversal permission' >&2; exit 1
fi
docker exec "$container" /bin/sh -c 'sleep 10;pkill -15 ops-portal'
for attempt in $(seq 1 15); do
    [ "$(docker inspect --format '{{.State.Running}}' "$container")" = false ] && break
    sleep 1
done
test "$(docker inspect --format '{{.State.Running}}' "$container")" = false
test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = 0
cleanup
container=''
printf 'sit_poststart_exact=PASS\nsit_prestop_exact=PASS\nsudo_scope_denials=PASS\n' >> "$output/image-smoke.txt"

# Isolated fixture verifies Core forwarding and closes all historical upstreams.
network=$(docker network create --internal "portal-base-test-$BUILD_NUMBER-${GIT_COMMIT:0:7}")
cat > "$output/core-fixture.conf" <<'NGINX'
pid /tmp/mock-core.pid;
events {}
http {
    server {
        listen 8000;
        location = /api/core/v1/proxy-probe { return 200 $host; }
        location / { return 200 'CORE_SYNTHETIC'; }
    }
}
NGINX
core_fixture=$(docker create --network "$network" --network-alias core-fixture.sit.svc.cluster.local \
    --network-alias rsc-1zu-ops-core.sit.svc.cluster.local --entrypoint /usr/sbin/nginx "$base" -c /tmp/mock-core.conf -g 'daemon off;')
docker cp "$output/core-fixture.conf" "$core_fixture:/tmp/mock-core.conf"
docker start "$core_fixture"
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit --env CORE_SIT_SERVICE=core-fixture.sit.svc.cluster.local:8000 --env PORTAL_SIT_SERVER_NAME=portal.fixture.invalid --env P4_SIT_SERVICE=old-invalid! --env FUNCTIONS_SIT_SERVICE=old-invalid! "$image_id")
wait_ready
check_http /api/core/v1/me 200
test "$(docker exec "$container" cat /tmp/check-body)" = CORE_SYNTHETIC
check_http /api/core/v1/proxy-probe 200
test "$(docker exec "$container" cat /tmp/check-body)" = portal.fixture.invalid
for path in /api/p1 /api/p2 /api/p3 /api/p4 /api/p4/v1/tasks /p2 /p3 /p4 /p4/connect /workbench/p2/api/run; do
    check_http "$path" 503
done
check_http /p1 404
check_http /workbench 404
check_http /downloads 200
check_http /downloads/ 200
stop_gracefully

# Existing Shanghai SIT pods can still start when only ENV_ORIGIN is explicit.
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit "$image_id")
wait_ready
check_http /api/core/v1/me 200
test "$(docker exec "$container" cat /tmp/check-body)" = CORE_SYNTHETIC
check_http /api/core/v1/proxy-probe 200
test "$(docker exec "$container" cat /tmp/check-body)" = rscsiyu-sit.baozun.com
check_http /api/p4/v1/tasks 503
stop_gracefully

# Domain services must remain unreachable even with historical overrides set.
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit \
    --env CORE_SIT_SERVICE=core-fixture.sit.svc.cluster.local:8000 \
    --env P4_SIT_SERVICE=core-fixture.sit.svc.cluster.local:8000 \
    --env FUNCTIONS_SIT_SERVICE=core-fixture.sit.svc.cluster.local:8000 \
    --env PORTAL_SIT_SERVER_NAME=portal.fixture.invalid "$image_id")
wait_ready
check_http /api/core/v1/me 200
test "$(docker exec "$container" cat /tmp/check-body)" = CORE_SYNTHETIC
for path in /api/p4/v2/standards /api/p4/v1/fixture/tasks /api/p4/v1/fixture/activity-lists /p4/old-entry /p4/connect; do
    check_http "$path" 503
done
for entry in 'POST /api/p3/v1/fixture/standard/activities' 'POST /api/p4/v1/fixture/workbook-inspections' 'POST /api/p4/v1/fixture/workbook-preparations' 'GET /api/p4/v1/fixture/workbook-preparations' 'POST /api/p4/v1/fixture/workbook-preparations/task-fixture/freeze' 'GET /api/p4/v1/tasks/task-fixture/input/prepared'; do
    set -- $entry
    actual=$(docker exec "$container" curl --silent --show-error --max-time 5 \
        --request "$1" --output /tmp/check-body --write-out '%{http_code}' \
        "http://127.0.0.1:8080$2")
    test "$actual" = 503
done
sha256sum deploy/core-base.location | cut -d ' ' -f 1 > "$output/core-proxy-source.sha256"
test "$(docker exec "$container" sha256sum /etc/nginx/core-sit.location | cut -d ' ' -f 1)" = "$(cat "$output/core-proxy-source.sha256")"
stop_gracefully
printf 'core_transport_unmasked=PASS\nhistorical_routes_closed=PASS\n' >> "$output/image-smoke.txt"

# Save the verified image so a separate authorized release can reuse these bytes.
python3 tools/test-core-original-size.py "$image_id" | tee "$output/original-size-smoke.txt"
python3 tools/test-base-nginx.py "$image_id" | tee "$output/base-nginx-smoke.txt"
python3 tools/test-core-nginx.py "$image_id" | tee "$output/core-nginx-smoke.txt"
image_archive="$output/image-verified.tar.gz"
docker image save "$image_id" | gzip -n > "$image_archive.tmp"
gzip -t "$image_archive.tmp"
mv "$image_archive.tmp" "$image_archive"
(cd "$output" && sha256sum image-verified.tar.gz > image-verified.sha256 && sha256sum -c image-verified.sha256)
printf 'source_commit=%s\nlocal_image_id=%s\nprofile=base-platform\nregistry_publication=NOT_RUN\n' \
    "$GIT_COMMIT" "$image_id" > "$output/image-result.txt"
