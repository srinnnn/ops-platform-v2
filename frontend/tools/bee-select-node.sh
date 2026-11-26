#!/usr/bin/env bash
# Only select a company-installed Node; do not download or alter global defaults.
set -eo pipefail
export NVM_DIR=/service/software/nvm
test -r "$NVM_DIR/nvm.sh"
source "$NVM_DIR/nvm.sh" --no-use
if ! nvm use --silent 24 >&2; then
    printf 'Company Node 24 is not selectable. Installed versions:\n' >&2
    nvm ls --no-colors >&2 || true
    exit 1
fi
set -u
node -e 'if (process.versions.node.split(".")[0] !== "24") process.exit(1)'
node_bin=$(dirname "$(command -v node)")
test -x "$node_bin/node"
test -x "$node_bin/npm"
printf '%s\n' "$node_bin"
