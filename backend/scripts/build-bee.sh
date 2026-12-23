#!/usr/bin/env bash
# Existing callers must use the same checks and binary as the base image.
set -euo pipefail
exec bash "$(dirname "${BASH_SOURCE[0]}")/build-base-bee.sh"
