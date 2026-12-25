#!/usr/bin/env bash
# Exercise both checked-in context policies with synthetic files only.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
src="$work/context"
mkdir -p "$src/dist/bee" "$src/config" "$src/delivery/core-release" "$src/dist/previous"
cp .dockerignore Dockerfile.base.dockerignore "$src/"
outputs=(ops-core ops-core.sha256 build-info.txt config.json config.json.sha256)
for name in "${outputs[@]}"; do
    printf 'synthetic %s\n' "$name" > "$src/dist/bee/$name"
done
for probe in config/bee-sit.json delivery/core-release/catalog.json \
             dist/previous/unregistered.zip dist/bee/unregistered.zip dist/bee/rebuild-toolkit; do
    printf 'must stay outside the image\n' > "$src/$probe"
done

for recipe in Dockerfile Dockerfile.base; do
    dest="$work/$recipe"
    cat > "$src/$recipe" <<'DOCKERFILE'
FROM scratch
COPY . /material/
DOCKERFILE
    docker buildx build --network=none --output "type=local,dest=$dest" -f "$src/$recipe" "$src"
    for name in "${outputs[@]}"; do
        cmp "$src/dist/bee/$name" "$dest/material/dist/bee/$name"
    done
    [[ $(find "$dest/material" -type f | wc -l) -eq ${#outputs[@]} ]]
    test ! -e "$dest/material/config/bee-sit.json"
    test ! -e "$dest/material/delivery/core-release/catalog.json"
    test ! -e "$dest/material/dist/bee/rebuild-toolkit"

    # A targeted COPY must fail too. Test both default and recipe-specific
    # ignore policies against a known existing synthetic profile.
    test -f "$src/config/bee-sit.json"
    cat > "$src/$recipe" <<'DOCKERFILE'
FROM scratch
COPY config/bee-sit.json /not-allowed
DOCKERFILE
    if docker buildx build --network=none --output "type=local,dest=$dest-negative" \
        -f "$src/$recipe" "$src" >"$dest-negative.log" 2>&1; then
        echo "$recipe admitted a source profile into the build context" >&2
        exit 1
    fi
    grep -Eiq 'not found|excluded|no such file' "$dest-negative.log"
done
echo 'Verified both public Core build contexts against five expected files.'
