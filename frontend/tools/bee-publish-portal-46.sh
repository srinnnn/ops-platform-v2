#!/usr/bin/env bash
set -euo pipefail

archive_dir=$1
revision=7c545c2c0105ced04d501c928bbceabc17fe77e9
image_id=sha256:f39e143c932a858a47207f410e0b0f03844058da9ff9fa9d44d06be8020f3c40
repository=alish-bzreg-registry-vpc.cn-shanghai.cr.aliyuncs.com/rsc-1zu/rsc-1zu_ops-portal
target="$repository:${revision:0:7}"
verifier="$(dirname "${BASH_SOURCE[0]}")/verify-portal-image-archive.py"
source_repo=https://git.baozun.com/rsc-1zu/ops-portal

test ! -e "$archive_dir/new-image-digest.txt"
check_archive() {
    python3 "$verifier" "$archive_dir" --revision "$revision" --image-id "$image_id" "$@"
}
verify_local_image() {
    local image=$1
    test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image_id"
    test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$revision"
    test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$image")" = "$source_repo"
}

# Status parsing is deliberately limited to the locally checked archive proof.
tag_state=$(check_archive --check-target | python3 -c 'import json,sys; print(json.load(sys.stdin)["registry"]["state"])')
pushed_digest=
if [[ "$tag_state" = absent ]]; then
    docker image load -i "$archive_dir/image-verified.tar.gz"
    verify_local_image "$image_id"
    # Another writer may have populated the tag while the archive was loaded.
    tag_state=$(check_archive --check-target | python3 -c 'import json,sys; print(json.load(sys.stdin)["registry"]["state"])')
    if [[ "$tag_state" = absent ]]; then
        docker image tag "$image_id" "$target"
        verify_local_image "$target"
        push_output=$(docker push "$target")
        pushed_digest=$(awk -v tag="${revision:0:7}:" '$1 == tag && $2 == "digest:" && $4 == "size:" && NF == 5 {print $3}' <<< "$push_output")
        [[ "$pushed_digest" =~ ^sha256:[a-f0-9]{64}$ ]]
    else
        test "$tag_state" = same_image
    fi
else
    test "$tag_state" = same_image
fi

pull_output=$(docker pull "$target")
digest=$(awk '$1 == "Digest:" && NF == 2 {print $2}' <<< "$pull_output")
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ && "$digest" = "${pushed_digest:-$digest}" ]]
verify_local_image "$target"
pinned="$repository@$digest"
pinned_output=$(docker pull "$pinned")
test "$(awk '$1 == "Digest:" && NF == 2 {print $2}' <<< "$pinned_output")" = "$digest"
verify_local_image "$pinned"
printf 'source_commit=%s\narchive_build=46\nimage_id=%s\nnew_image_digest_ref=%s\n' \
    "$revision" "$image_id" "$pinned" | tee "$archive_dir/new-image-digest.txt"
