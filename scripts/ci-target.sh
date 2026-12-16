#!/usr/bin/env bash
# Run from the repository root on a Linux CI worker.
set -euo pipefail
scope=${2:---legacy}
[[ "$scope" == --base-platform || "$scope" == --legacy ]] || { echo "Expected --base-platform or --legacy" >&2; exit 2; }
if [[ "$scope" == --base-platform && "$1" == functions ]]; then
  echo "Historical Functions are not in the base-platform delivery" >&2; exit 2
fi
case "${1:?expected frontend, backend or functions}" in
  frontend)
    if [[ "$scope" == --legacy ]]; then
      export VITE_CORE_OPERATION_RECEIPTS=false VITE_CORE_OPERATION_RECEIPT_UPLOADS=false
      node --test frontend/modules/p2-image/tests/test_core_csrf.cjs
    fi
    if [[ "$scope" == --base-platform ]]; then
      export VITE_CORE_OPERATION_RECEIPTS=true VITE_CORE_OPERATION_RECEIPT_UPLOADS=true
    fi
    cd frontend/frontend
    npm install --global --ignore-scripts --no-audit --no-fund pnpm@11.19.0
    pnpm install --frozen-lockfile
    python3 ../tools/package-review-extension.py --check
    node --test ../anf-extension/extension.test.mjs ../anf-extension/test/*.test.mjs
    pnpm typecheck
    pnpm test --maxWorkers=2
    pnpm build
    ;;
  backend)
    if [[ "$scope" == --base-platform ]]; then
      bash backend/scripts/verify-company-base.sh
    fi
    cd backend
    export GOTOOLCHAIN=local GOWORK=off
    go mod download
    go mod verify
    build_tags=timetzdata
    if [[ "$scope" == --base-platform ]]; then
      build_tags=timetzdata,baseplatform
      # The existing company-base verifier owns the required base tests; include
      # subsequent notification/name/credential regressions without business packs.
      extra_tests='^Test(TaskNotification|ExecutionDisplay|BEETaskNotification|BEESecretProvider)'
      listed=$(go test -mod=readonly -tags=baseplatform -list "$extra_tests" ./internal/core)
      for prefix in TestTaskNotifications TestTaskNotificationBindingDirectoryIsScoped TestExecutionDisplay TestBEETaskNotification TestBEESecretProvider; do
        grep -q "^$prefix" <<< "$listed" || { echo "CORE_BASE_REQUIRED_TEST_MISSING: $prefix" >&2; exit 1; }
      done
      go test -mod=readonly -tags=baseplatform -count=1 -timeout=10m -run "$extra_tests" ./...
      echo 'Company bundled-profile tests: NOT_RUN (company-controlled config is not part of GitHub)'
    else
      go test -mod=readonly -count=1 -timeout=10m ./...
      go vet -mod=readonly ./...
    fi
    scratch=$(mktemp -d)
    trap 'rm -f "$scratch/openapi.json" "$scratch/execution-envelope.schema.json"; rmdir "$scratch"' EXIT
    go run -mod=readonly ./cmd/openapi -output "$scratch/openapi.json"
    cmp docs/openapi.json "$scratch/openapi.json"
    cmp docs/execution-envelope.schema.json "$scratch/execution-envelope.schema.json"
    mkdir -p dist/v2-local
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1 go build -mod=readonly -tags "$build_tags" -trimpath -buildvcs=false \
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
