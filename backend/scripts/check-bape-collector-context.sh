#!/usr/bin/env bash
# Run BuildKit against the real repository root and its .dockerignore.
set -euo pipefail
cd "$(dirname "$0")/.."
catalog=delivery/core-release/bape-collector
delta=delivery/core-release/pilot/collector
output=$(mktemp -d)
catalog_probe=
delta_probe=
cleanup() {
    [[ -z "$catalog_probe" ]] || rm -f -- "$catalog_probe"
    [[ -z "$delta_probe" ]] || rm -f -- "$delta_probe"
    rm -rf -- "$output"
}
trap cleanup EXIT
catalog_probe=$(mktemp "$catalog/unregistered-XXXXXX.json")
delta_probe=$(mktemp "$delta/unregistered-XXXXXX.delta")

docker buildx build --network=none --output "type=local,dest=$output/material" -f - . <<'DOCKERFILE'
FROM scratch
COPY delivery/core-release/bape-collector/ /catalog/
COPY delivery/core-release/pilot/collector/ /delta/
DOCKERFILE

# Check bytes as well as names. The probes must never enter the context.
cmp "$catalog/catalog.json" "$output/material/catalog/catalog.json"
cmp "$catalog/SHA256SUMS" "$output/material/catalog/SHA256SUMS"
shopt -s nullglob
specs=("$delta"/[0-9a-f]*.json)
[[ ${#specs[@]} -eq 1 ]]
name=$(basename "${specs[0]}" .json)
[[ "$name" =~ ^[0-9a-f]{64}$ ]]
cmp "$delta/$name.json" "$output/material/delta/$name.json"
cmp "$delta/$name.delta" "$output/material/delta/$name.delta"
[[ $(find "$output/material" -type f | wc -l) -eq 4 ]]

# The tracked source configuration must itself remain outside the root context.
test -f config/bee-sit.json
if docker buildx build --network=none --output "type=local,dest=$output/negative" -f - . >"$output/negative.log" 2>&1 <<'DOCKERFILE'
FROM scratch
COPY config/bee-sit.json /not-allowed
DOCKERFILE
then
    echo "Unregistered internal configuration entered the build context" >&2
    exit 1
fi
grep -Eq 'not found|excluded' "$output/negative.log"
echo "Verified four registered BAPE artifacts and excluded both unregistered files and root source configuration."
