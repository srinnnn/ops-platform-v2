#!/usr/bin/env bash
# Company template naming; credentials remain with the BEE Docker credential provider.
set -euo pipefail
fail() { echo "$1" >&2; exit 1; }

mode=${1:---dry-run}
if [[ $# -gt 1 || ( "$mode" != --dry-run && "$mode" != --execute ) ]]; then
    echo 'Usage: bash scripts/publish-bee-image.sh [--dry-run|--execute]' >&2
    exit 2
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[[ ! -L dist && ! -L dist/bee ]] || fail OUTPUT_DIRECTORY_SYMLINK
output=dist/bee/published-image.txt
rm -f "$output"
source_sha=$(git rev-parse HEAD)
[[ "$source_sha" =~ ^[a-f0-9]{40}$ ]] || fail SOURCE_COMMIT_INVALID
worktree_status=$(git status --porcelain --untracked-files=normal)
[[ -z "$worktree_status" ]] || fail CLEAN_CHECKOUT_REQUIRED
image_id=$(cat dist/bee/image.id)
[[ "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]] || fail IMAGE_ID_INVALID
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id")" = "$source_sha" ]] || fail LOCAL_IMAGE_SOURCE_MISMATCH
repository=ic-harbor.baozun.com/rsc-1zu/rsc-1zu_ops-core
target="$repository:${source_sha:0:7}"
printf 'source_commit=%s\nimage=%s\nimage_id=%s\n' "$source_sha" "$target" "$image_id"
if [[ "$mode" = --dry-run ]]; then
    echo 'result=DRY_RUN; no registry request or image push'
    exit 0
fi
# A detached Jenkins checkout is expected; use the multibranch job identity.
[[ "${BRANCH_NAME:-}" = main ]] || fail MAIN_BRANCH_REQUIRED
[[ -z "${CHANGE_ID:-}" ]] || fail CHANGE_REQUEST_NOT_ALLOWED
[[ -n "${GIT_COMMIT:-}" ]] || fail CHECKOUT_COMMIT_REQUIRED
[[ "$GIT_COMMIT" =~ ^[a-f0-9]{40}$ ]] || fail CHECKOUT_COMMIT_INVALID
[[ "$GIT_COMMIT" = "$source_sha" ]] || fail CHECKOUT_COMMIT_MISMATCH

result=NOT_DISPATCHED
repo_digest=''
record() {
    printf 'source_commit=%s\nimage=%s\nimage_id=%s\nrepo_digest=%s\nresult=%s\n' \
        "$source_sha" "$target" "$image_id" "$repo_digest" "$result" > "$output"
}
trap record EXIT

# Only an explicit registry NOT_FOUND permits first publication. Auth/network
# errors are not evidence that a tag is absent. Never overwrite a different image.
if pull_output=$(docker pull "$target" 2>&1); then
    [[ "$(docker image inspect --format '{{.Id}}' "$target")" = "$image_id" ]] || fail IMAGE_TAG_CONFLICT
    result=EXISTING_UNVERIFIED
else
    case "$pull_output" in
        *'unauthorized'*|*'denied'*) fail HARBOR_AUTHORIZATION_REQUIRED ;;
        *'manifest unknown'*|*'name unknown'*) ;;
        *) fail HARBOR_PREFLIGHT_UNAVAILABLE ;;
    esac
    docker tag "$image_id" "$target"
    result=UNKNOWN
    record
    # Do not automatically retry an ambiguous push; retain the target for readback.
    docker push "$target" || fail HARBOR_PUSH_UNCONFIRMED
    result=PUSHED_UNVERIFIED
fi

# A local tag is not remote evidence. Pull must succeed before inspecting it.
docker pull "$target" || fail HARBOR_READBACK_FAILED
[[ "$(docker image inspect --format '{{.Id}}' "$target")" = "$image_id" ]] || fail HARBOR_READBACK_MISMATCH
[[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$target")" = "$source_sha" ]] || fail HARBOR_SOURCE_MISMATCH
digests=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$target")
while IFS= read -r candidate; do
    if [[ "$candidate" = "$repository@"* && "${candidate#"$repository@"}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
        [[ -z "$repo_digest" ]] || fail HARBOR_DIGEST_AMBIGUOUS
        repo_digest=$candidate
    fi
done <<< "$digests"
[[ -n "$repo_digest" ]] || fail HARBOR_DIGEST_MISSING
result=VERIFIED
record
cat "$output"
