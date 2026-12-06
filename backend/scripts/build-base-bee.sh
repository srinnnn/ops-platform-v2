#!/usr/bin/env bash
# Run after selecting the company-provided Go 1.26 toolchain with gvm.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export GOTOOLCHAIN=local GOWORK=off CGO_ENABLED=0
export GOOS=linux GOARCH=amd64 GOAMD64=v1
# Do not inherit compiler experiments or flags from another build job.
export GOFLAGS='' GOEXPERIMENT=''

output=dist/bee
# Reject directory redirection before touching this script's generated outputs.
[[ ! -L dist && ! -L "$output" ]]
mkdir -p "$output"
# Even an early toolchain/source failure must invalidate an older successful build.
rm -f "$output/ops-core" "$output/ops-core.sha256" "$output/build-info.txt" "$output/config.json" "$output/config.json.sha256"
rm -f "$output/rebuild-toolkit"
trap 'rm -f dist/bee/ops-core.tmp dist/bee/ops-core.sha256.tmp dist/bee/build-info.txt.tmp dist/bee/config.json.tmp dist/bee/config.json.sha256.tmp dist/bee/rebuild-toolkit.tmp' EXIT

go_version=$(go env GOVERSION)
if [[ ! "$go_version" =~ ^go1\.26\.[0-9]+$ ]]; then
    echo 'BEE build requires a stable Go 1.26.x toolchain; select it with gvm.' >&2
    exit 1
fi
if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
    echo 'BEE build requires a clean source checkout.' >&2
    exit 1
fi
source_sha=$(git rev-parse HEAD)
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]

# This company-controlled nonsecret profile is not part of the GitHub tree.
# Only the approved company delivery checkout may supply it; never copy it
# into the public monorepo or insert runtime credentials in this file.
if [[ ! -f config/bee-sit.json ]]; then
    echo 'Missing company-controlled config/bee-sit.json; obtain it in the approved company delivery checkout. GitHub does not contain this profile.' >&2
    exit 1
fi
python3 scripts/check-base-config.py config/bee-sit.json

go mod verify
go build -mod=readonly -tags timetzdata,baseplatform -trimpath -buildvcs=false \
    -ldflags "-X main.sourceCommit=$source_sha" -o "$output/ops-core.tmp" ./cmd/core
go version -m "$output/ops-core.tmp" | grep -F -- "-tags=timetzdata,baseplatform"
mv "$output/ops-core.tmp" "$output/ops-core"
# This tracked profile contains nonsecret SIT coordinates and references only.
# Never interpolate runtime secrets or the future Portal domain during a build.
test "$(grep -c '@CORE_SOURCE_SHA@' config/bee-sit.json)" = 1
sed "s/@CORE_SOURCE_SHA@/$source_sha/" config/bee-sit.json > "$output/config.json.tmp"
mv "$output/config.json.tmp" "$output/config.json"
(
    cd "$output"
    sha256sum ops-core > ops-core.sha256.tmp
    mv ops-core.sha256.tmp ops-core.sha256
    sha256sum config.json > config.json.sha256.tmp
    mv config.json.sha256.tmp config.json.sha256
)
{
    printf 'source_commit=%s\ngo_version=%s\n' "$source_sha" "$go_version"
    printf 'goos=linux\ngoarch=amd64\ngoamd64=v1\ncgo_enabled=0\nbuild_tags=timetzdata,baseplatform\n'
    sha256sum go.mod go.sum
    sha256sum config/bee-sit.json
} > "$output/build-info.txt.tmp"
mv "$output/build-info.txt.tmp" "$output/build-info.txt"
cat "$output/build-info.txt" "$output/ops-core.sha256"
