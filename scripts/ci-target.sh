#!/usr/bin/env bash
# Run from the repository root on a Linux CI worker.
set -euo pipefail
case "${1:?expected frontend, backend or functions}" in
  frontend)
    node --test frontend/modules/p2-image/tests/test_core_csrf.cjs
    cd frontend/frontend
    npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.19.0
    pnpm install --frozen-lockfile
    pnpm typecheck
    pnpm test --maxWorkers=2
    pnpm build
    ;;
  backend)
    cd backend
    export GOTOOLCHAIN=local GOWORK=off
    go mod download
    go mod verify
    go test -mod=readonly -count=1 -timeout=10m ./...
    go vet -mod=readonly ./...
    scratch=$(mktemp -d)
    trap 'rm -f "$scratch/openapi.json" "$scratch/execution-envelope.schema.json"; rmdir "$scratch"' EXIT
    go run -mod=readonly ./cmd/openapi -output "$scratch/openapi.json"
    cmp docs/openapi.json "$scratch/openapi.json"
    cmp docs/execution-envelope.schema.json "$scratch/execution-envelope.schema.json"
    mkdir -p dist/v2-local
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 go build -mod=readonly -tags timetzdata -trimpath -buildvcs=false \
      -ldflags "-X main.sourceCommit=$(git rev-parse HEAD)" -o dist/v2-local/ops-core ./cmd/core
    ;;
  functions)
    scratch=$(mktemp -d)
    for suite in p1-p4 p2; do
      python -m venv "$scratch/$suite"
      pyenv="$scratch/$suite/bin/python"
      if [[ "$suite" == "p2" ]]; then
        "$pyenv" -m pip install --disable-pip-version-check -r functions/p2-image/backend/requirements-web.txt pytest==8.4.2
      else
        "$pyenv" -m pip install --disable-pip-version-check -r functions/requirements-ci.txt
      fi
      "$pyenv" -m pip check
      "$pyenv" -B functions/scripts/check-local.py "$suite"
    done
    python -B functions/scripts/check-local.py p3
    ;;
  *) echo "Unknown build target: $1" >&2; exit 2 ;;
esac
