#!/usr/bin/env bash
# Company Jenkins only. Uses the node's existing registry authentication.
set -euo pipefail
[[ "${GIT_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]]
[[ "${BUILD_NUMBER:-}" =~ ^[0-9]+$ ]]
test "$(git rev-parse HEAD)" = "$GIT_COMMIT"
test -z "$(git status --porcelain --untracked-files=normal)"
test "${BRANCH_NAME:-}" = 'build/portal-bee-static-build'

# Observed in company Harbor #10: ic/nginx:1.29.1, Linux/amd64.
base='ic-harbor.baozun.com/ic/nginx@sha256:29513e0bd7dd183711a015f37b9e0ceba0372872971ae60c2695c307d0743db9'
repository='alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal'
# Match Core and BEE's standard version format; full source SHA stays in the receipt/label.
image="$repository:${GIT_COMMIT:0:7}"
output="dist/bee/$BUILD_NUMBER-$GIT_COMMIT"
test -d "$output"
test ! -L "$output"
test ! -e "$output/image-result.txt"
plugin_path=$(python3 -I -B tools/bee-build-assets.py)
test -n "$plugin_path"
printf 'source_commit=%s\nbase_image=%s\nimage=%s\n' "$GIT_COMMIT" "$base" "$image" > "$output/image-inputs.txt"
docker version --format '{{.Server.Version}}'
docker pull "$base"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint /bin/sh "$base" -c 'nginx -v; command -v curl; test -s /etc/nginx/mime.types'

# Build from the just-tested static output; no package installation in the runtime image.
docker build --pull --no-cache --build-arg "NGINX_IMAGE=$base" \
    --build-arg "PORTAL_SOURCE_SHA=$GIT_COMMIT" -t "$image" -f Dockerfile .
image_id=$(docker image inspect --format '{{.Id}}' "$image")
test "$(docker image inspect --format '{{.Config.User}}' "$image_id")" = '700:700'
test "$(docker image inspect --format '{{.Config.StopSignal}}' "$image_id")" = SIGQUIT
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id")" = "$GIT_COMMIT"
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
docker exec "$container" grep -q P1_ROUTING_NOT_CONFIGURED /tmp/check-body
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
check_http /api/core/v1/brands 503
check_http /api/p4/v2/standards 503
docker exec "$container" grep -q 'API_ROUTING_NOT_CONFIGURED' /tmp/check-body
docker exec "$container" grep -qi 'content-type: application/json' /tmp/check-headers
docker exec "$container" grep -qi 'cache-control: no-store' /tmp/check-headers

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

# Verify same-origin routes with separate synthetic Core and P4 listeners.
network=$(docker network create --internal "portal-core-test-$BUILD_NUMBER-${GIT_COMMIT:0:7}")
cat > "$output/core-fixture.conf" <<'NGINX'
pid /tmp/mock-core.pid;
events {}
http {
    server {
        listen 8000;
        location = /api/core/v1/me {
            if ($request_uri != "/api/core/v1/me?probe=a%2Fb") { return 400; }
            if ($host != "rscsiyu-sit.baozun.com") { return 400; }
            if ($http_x_forwarded_proto != https) { return 400; }
            return 401 'UNAUTHENTICATED';
        }
        location = /api/core/v1/service-task-workspaces/P4/fixture-app/fixture-brand/tasks {
            default_type application/json;
            if ($request_uri != "/api/core/v1/service-task-workspaces/P4/fixture-app/fixture-brand/tasks?cursor=0") { return 400; }
            if ($host != "rscsiyu-sit.baozun.com") { return 400; }
            if ($http_x_forwarded_proto != https) { return 400; }
            if ($http_authorization != "Bearer __WORKSPACE_PROBE_BEARER__") { return 401 '{"code":"UNAUTHENTICATED"}'; }
            return 200 '{"items":[],"next_cursor":null}';
        }
    }
    server {
        listen 8001;
        location = /workbench/p2/dam/api/health { return 403 '{"error":"PERMISSION_DENIED"}'; }
        location = /workbench/p2/auth/me {
            default_type application/json;
            if ($request_uri != "/workbench/p2/auth/me?brand=fixture") { return 400; }
            if ($http_x_forwarded_proto != https) { return 400; }
            if ($http_cookie != "probe=session") { return 401 '{"error":"UNAUTHENTICATED"}'; }
            return 200 '{"brand":"fixture"}';
        }
        location = /workbench/p2/api/workspace-entry {
            if ($request_uri != "/workbench/p2/api/workspace-entry?brand_id=fixture") { return 400; }
            return 200 'P2_SYNTHETIC';
        }
        location = /workbench/p2/api/vector/image-search {
            client_max_body_size 11m;
            if ($request_method != POST) { return 405; }
            if ($http_cookie != "probe=session") { return 401; }
            if ($http_x_csrf_token != "probe") { return 403; }
            return 200 'P2_UPLOAD_SYNTHETIC';
        }
        location = /api/p3/v1/health { return 200 'P3_SYNTHETIC'; }
        location = /p1/fixture/daily/api/health { return 200 'P1_SYNTHETIC'; }
        location = /api/p4/v2/tasks {
            if ($request_uri != "/api/p4/v2/tasks?probe=a%2Fb") { return 400; }
            if ($host != "rscsiyu-sit.baozun.com") { return 400; }
            if ($http_x_forwarded_proto != https) { return 400; }
            if ($http_cookie != "probe=session") { return 401; }
            if ($http_x_csrf_token != "probe") { return 403; }
            if ($http_idempotency_key != "synthetic-probe") { return 400; }
            if ($request_method != POST) { return 405; }
            return 201 'P4_SYNTHETIC';
        }
    }
}
NGINX
# The fixture accepts a new bearer for each isolated test run.
probe_bearer=$(cat /proc/sys/kernel/random/uuid)
sed -i "s/__WORKSPACE_PROBE_BEARER__/$probe_bearer/g" "$output/core-fixture.conf"
core_fixture=$(docker create --network "$network" --network-alias rsc-1zu-ops-core.sit.svc.cluster.local \
    --network-alias synthetic-business.sit.svc.cluster.local \
    --entrypoint /usr/sbin/nginx "$base" -c /tmp/mock-core.conf -g 'daemon off;')
docker cp "$output/core-fixture.conf" "$core_fixture:/tmp/mock-core.conf"
docker start "$core_fixture"
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit "$image_id")
wait_ready
check_http '/api/core/v1/me?probe=a%2Fb' 401
test "$(docker exec "$container" cat /tmp/check-body)" = UNAUTHENTICATED
workspace='/api/core/v1/service-task-workspaces/P4/fixture-app/fixture-brand/tasks?cursor=0'
check_http "$workspace" 401
test "$(docker exec "$container" cat /tmp/check-body)" = '{"code":"UNAUTHENTICATED"}'
test "$(printf 'Authorization: Bearer %s\n' "$probe_bearer" |
    docker exec -i "$container" curl -fsS --max-time 5 --header @- \
    "http://127.0.0.1:8080$workspace")" = '{"items":[],"next_cursor":null}'
check_http /workbench/p2/app.js 404
check_http /api/p4/v2/standards 503
docker exec "$container" grep -q P4_ROUTING_NOT_CONFIGURED /tmp/check-body
check_http /api/unknown 503
stop_gracefully
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit \
    --env P4_SIT_SERVICE=synthetic-business.sit.svc.cluster.local:8001 "$image_id")
wait_ready
check_http /p1/fixture/daily/api/health 200
check_http /api/p3/v1/health 503
check_http /workbench/p2/app.js 404
stop_gracefully
container=$(docker run -d --network "$network" --env ENV_ORIGIN=sit \
    --env FUNCTIONS_SIT_SERVICE=synthetic-business.sit.svc.cluster.local:8001 "$image_id")
wait_ready
check_http /workbench/p2/healthz 404
check_http /workbench/p2/auth/me.js 404
check_http /workbench/p2/dam/api/health 403
test "$(docker exec "$container" cat /tmp/check-body)" = '{"error":"PERMISSION_DENIED"}'
check_http '/workbench/p2/auth/me?brand=fixture' 401
test "$(docker exec "$container" cat /tmp/check-body)" = '{"error":"UNAUTHENTICATED"}'
test "$(docker exec "$container" curl -fsS --max-time 5 -H 'Cookie: probe=session' \
    'http://127.0.0.1:8080/workbench/p2/auth/me?brand=fixture')" = '{"brand":"fixture"}'
check_http '/workbench/p2/api/workspace-entry?brand_id=fixture' 200
test "$(docker exec "$container" cat /tmp/check-body)" = P2_SYNTHETIC
# Exercise a 10 MiB photo plus the browser's multipart envelope.
test "$(docker exec "$container" sh -ec 'dd if=/dev/zero bs=1048576 count=10 2>/dev/null |
    curl -fsS --max-time 30 -H "Cookie: probe=session" -H "X-CSRF-Token: probe" \
        -F "image=@-;filename=fixture.jpg" http://127.0.0.1:8080/workbench/p2/api/vector/image-search')" = P2_UPLOAD_SYNTHETIC
check_http /p1/fixture/daily/api/health 200
test "$(docker exec "$container" cat /tmp/check-body)" = P1_SYNTHETIC
check_http /api/p3/v1/brands/fixture/example-sort-source 503
check_http /api/p4/v1/tasks/synthetic/capture 503
check_http /api/core/v1/fixture/price-verifications 503
check_http /api/p3/v1/health 200
test "$(docker exec "$container" cat /tmp/check-body)" = P3_SYNTHETIC
check_http /workbench/p2/app.js 404
check_http /workbench/p2/api/core/v1/me 404
check_http /p1/fixture/daily/index.html 404
check_http /workbench/p2/missing-asset.js 404
check_http '/api/p4/v2/tasks?probe=a%2Fb' 401
test "$(docker exec "$container" curl -fsS --max-time 5 -X POST -H 'Cookie: probe=session' \
    -H 'X-CSRF-Token: probe' -H 'Idempotency-Key: synthetic-probe' \
    'http://127.0.0.1:8080/api/p4/v2/tasks?probe=a%2Fb')" = P4_SYNTHETIC
check_http '/api/core/v1/me?probe=a%2Fb' 401
stop_gracefully

# PID 1 must propagate a real Nginx startup failure.
if docker run --rm --network none --user 700:0 --cap-drop ALL --security-opt no-new-privileges \
    "$image_id" -c /no-such-portal-config -g 'daemon off;'; then
    echo 'Nginx startup failure was hidden' >&2; exit 1
fi
printf 'entrypoint_failure_propagation=PASS\n' >> "$output/image-smoke.txt"

# Source-version tag: no latest tag and no removal of shared images.
docker push "$image" | tee "$output/image-push.txt"
# Record the successful push receipt only. No post-upload pull or image testing.
digest=$(sed -n 's/.*digest: \(sha256:[0-9a-f]*\).*/\1/p' "$output/image-push.txt" | tail -n 1)
printf 'source_commit=%s\nbase_image=%s\nimage=%s\nimage_id=%s\npush_digest=%s\nprepush_smoke=PASS\npush=PASS\npost_upload_checks=NOT_RUN_BY_USER_REQUEST\ndeployment=NOT_RUN\n' \
    "$GIT_COMMIT" "$base" "$image" "$image_id" "$digest" | tee "$output/image-result.txt"
sha256sum "$output"/image-*.txt "$output/image-static.sha256" > "$output/image-evidence.sha256"
sha256sum -c "$output/image-evidence.sha256"
