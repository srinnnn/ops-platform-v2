#!/usr/bin/env bash
# Jenkins archives the local build receipt before permitting a registry write.
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[[ "$GIT_COMMIT" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" = "$GIT_COMMIT" ]] || fail CORE_COMMIT_MISMATCH
[[ ! -L dist && ! -L dist/bee ]] || fail CORE_OUTPUT_SYMLINK
out=dist/bee
mkdir -p "$out"
repository="$HARBOR_ADDR/$PROJECT_NAME/${PROJECT_NAME}_$APP_NAME"
tag=${GIT_COMMIT:0:7}
image="$repository:$tag"
sha='^sha256:[0-9a-f]{64}$'
receipt="$out/prepush-receipt.txt"
source_repository='https://git.baozun.com/rsc-1zu/ops-core'

probe_tag() {
    if pull_output=$(docker pull "$image" 2>&1); then
        tag_state=present
    else
        case "$pull_output" in
            "Error response from daemon: manifest for $image not found: manifest unknown"|"Error response from daemon: manifest for $image not found: manifest unknown: manifest unknown")
                tag_state=absent ;;
            *) fail CORE_REGISTRY_LOOKUP_FAILED ;;
        esac
    fi
}

verify_source() {
    local id=$1
    [[ "$id" =~ $sha ]] || fail CORE_IMAGE_ID_INVALID
    [[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id")" = "$GIT_COMMIT" ]] || fail CORE_IMAGE_LABEL_MISMATCH
    [[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$id")" = "$source_repository" ]] || fail CORE_IMAGE_SOURCE_MISMATCH
    [[ "$(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges "$id" -command version)" = "ops-core Go source=$GIT_COMMIT" ]] || fail CORE_IMAGE_VERSION_MISMATCH
}

info_hash() { sha256sum "$out/build-info.txt" | awk '{print $1}'; }
digest_from_pull() { awk '$1 == "Digest:" && NF == 2 {print $2}'; }

case "${1:-}" in
prepare)
    rm -f "$receipt" "$out/new-image-digest.txt" "$out/build-info.txt" "$out/registry-before.txt"
    checkout_status=$(git status --porcelain --untracked-files=normal)
    [[ -z "$checkout_status" ]] || fail CLEAN_CHECKOUT_REQUIRED
    probe_tag
    if [[ "$tag_state" = present ]]; then
        image_id=$(docker image inspect --format '{{.Id}}' "$image")
        [[ "$image_id" =~ $sha ]] || fail CORE_IMAGE_ID_INVALID
        info_digest=''
        while IFS= read -r record; do
            if [[ "$record" = "$GIT_COMMIT $image $image_id "* ]]; then
                candidate=${record##* }
                if [[ "$candidate" =~ ^[0-9a-f]{64}$ && "$record" = "$GIT_COMMIT $image $image_id $candidate" ]]; then
                    info_digest=$candidate
                    break
                fi
            fi
        done <<< "${OPS_CORE_PRIOR_RECEIPTS:-}"
        [[ -n "$info_digest" ]] || fail CORE_EXISTING_TAG_WITHOUT_MATCHING_BUILD_RECEIPT
        verify_source "$image_id"
        docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
            --entrypoint /bin/cat "$image_id" /usr/share/ops-core/build/build-info.txt > "$out/build-info.txt"
        [[ "$(info_hash)" = "$info_digest" ]] || fail CORE_BUILD_INFO_MISMATCH
    else
        # GVM reads optional, unset variables during initialization.
        set +u
        set +o pipefail
        source /service/software/gvm/gvm.sh || exit 1
        gvm use "$GO_VERSION" || exit 1
        set -euo pipefail
        export GOTOOLCHAIN=local GOWORK=off GOENV=off CGO_ENABLED=0
        export GOOS=linux GOARCH=amd64 GOAMD64=v1 GOFLAGS='' GOEXPERIMENT=''
        export GOPROXY=https://goproxy.cn GOSUMDB=sum.golang.org
        export GOPRIVATE=none GONOPROXY=none GONOSUMDB=none GOINSECURE=none
        go mod download
        bash scripts/build-base-bee.sh
        docker build --no-cache --build-arg "CORE_SOURCE_SHA=$GIT_COMMIT" \
            --build-arg "CORE_SOURCE_REPOSITORY=$source_repository" -t "$image" -f Dockerfile.base ./
        image_id=$(docker image inspect --format '{{.Id}}' "$image")
        verify_source "$image_id"
        info_digest=$(info_hash)
    fi
    grep -Fxq "source_commit=$GIT_COMMIT" "$out/build-info.txt" || fail CORE_BUILD_INFO_SOURCE_MISMATCH
    grep -Fxq 'build_tags=timetzdata,baseplatform' "$out/build-info.txt" || fail CORE_BASE_TAG_MISMATCH
    printf '%s %s %s %s\n' "$GIT_COMMIT" "$image" "$image_id" "$info_digest" > "$receipt"
    printf '%s\n' "$tag_state" > "$out/registry-before.txt"
    ;;
publish)
    [[ "${BRANCH_NAME:-}" != 'codex/v2-base-core' ]] || fail CORE_CANDIDATE_PUBLISH_FORBIDDEN
    # Compare the workspace with the receipt already saved on the Jenkins controller.
    [[ -n "${OPS_CORE_PREPUSH_RECEIPT:-}" && "$(<"$receipt")" = "$OPS_CORE_PREPUSH_RECEIPT" ]] || fail CORE_ARCHIVED_RECEIPT_MISMATCH
    read -r source_ref target_ref image_id info_digest extra <<< "$OPS_CORE_PREPUSH_RECEIPT"
    [[ "$source_ref" = "$GIT_COMMIT" && "$target_ref" = "$image" && "$image_id" =~ $sha && "$info_digest" =~ ^[0-9a-f]{64}$ && "$info_digest" = "$(info_hash)" && -z "$extra" ]] || fail CORE_ARCHIVED_RECEIPT_INVALID
    pushed_digest=''
    probe_tag
    if [[ "$tag_state" = absent ]]; then
        [[ "$(<"$out/registry-before.txt")" = absent ]] || fail CORE_EXISTING_TAG_DISAPPEARED
        [[ "$(docker image inspect --format '{{.Id}}' "$image")" = "$image_id" ]] || fail CORE_LOCAL_TAG_MISMATCH
        push_output=$(docker push "$image")
        pushed_digest=$(awk -v tag="$tag:" '$1 == tag && $2 == "digest:" && $4 == "size:" && NF == 5 {print $3}' <<< "$push_output")
        [[ "$pushed_digest" =~ $sha ]] || fail CORE_PUSH_DIGEST_INVALID
        probe_tag
        [[ "$tag_state" = present ]] || fail CORE_PUSH_UNCONFIRMED
    fi
    digest=$(digest_from_pull <<< "$pull_output")
    [[ "$digest" =~ $sha && "$digest" = "${pushed_digest:-$digest}" ]] || fail CORE_TAG_DIGEST_MISMATCH
    [[ "$(docker image inspect --format '{{.Id}}' "$image")" = "$image_id" ]] || fail CORE_REMOTE_IMAGE_MISMATCH
    digest_ref="$repository@$digest"
    digests=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image")
    matched=$(awk -v prefix="$repository@" 'index($0,prefix)==1 {print}' <<< "$digests")
    [[ "$matched" = "$digest_ref" ]] || fail CORE_REPOSITORY_DIGEST_MISMATCH
    pinned_output=$(docker pull "$digest_ref")
    [[ "$(digest_from_pull <<< "$pinned_output")" = "$digest" ]] || fail CORE_ROLLBACK_DIGEST_MISMATCH
    [[ "$(docker image inspect --format '{{.Id}}' "$digest_ref")" = "$image_id" ]] || fail CORE_ROLLBACK_IMAGE_MISMATCH
    printf 'new_image_digest_ref=%s\n' "$digest_ref" > "$out/new-image-digest.txt"
    ;;
*) fail 'Expected prepare or publish' ;;
esac
