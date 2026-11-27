#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd -P)"
expected="$(realpath "$HOME/dam-workbench")"
[[ "$root" == "$expected" ]] || { echo 'Place code in ~/dam-workbench first'; exit 1; }
cd "$root"
export DAM_DEPLOY_ROOT="${DAM_DEPLOY_ROOT:-$HOME/dam-workbench-data}"
docker compose version
test -s "$HOME/dam-workbench-data/runtime/config/dam_control.local.json" || { echo 'Missing DAM config: see deployment/README.md'; exit 1; }
test -s "$HOME/dam-workbench-data/models/chinese-clip-vit-base-patch16/pytorch_model.bin" || { echo 'Missing model: upload data.zip first'; exit 1; }
compose=(docker compose -p dam-workbench -f "$root/compose.yaml")
if [[ -f "$HOME/dam-workbench-data/https.env" ]]; then
  compose=(docker compose --env-file "$HOME/dam-workbench-data/https.env" -p dam-workbench -f "$root/compose.yaml")
fi
if ss -ltnH | awk '{print $4}' | grep -Eq ':19100$'; then
  [[ -n "$("${compose[@]}" ps -q --status running)" ]] || { echo 'Port 19100 occupied; stopping without changing other services'; exit 1; }
fi
"${compose[@]}" build
if ! "${compose[@]}" run --rm -T --no-deps workbench python -c 'import os,sys; sys.exit(0) if os.environ.get("DAM_AUTH_REQUIRED")!="1" else None; from image_naming_ui.workbench_auth import AuthStore; s=AuthStore(os.environ["DAM_AUTH_DB"]); c=s.connect(); db=c.__enter__(); found=db.execute("SELECT 1 FROM users WHERE role=? AND enabled=1",("admin",)).fetchone(); c.__exit__(None,None,None); sys.exit(0 if found else 1)'; then
  [[ -t 0 ]] || { echo 'Create an admin account from an interactive SSH terminal first'; exit 1; }
  echo 'First setup: create DAM admin account. Enter a new password twice; at least 12 characters.'
  "${compose[@]}" run --rm --no-deps workbench python image_naming_ui/workbench_auth.py add admin --role admin
fi
"${compose[@]}" up -d
"${compose[@]}" ps
echo 'Use SSH tunnel to access. Check: docker compose -p dam-workbench -f ~/dam-workbench/compose.yaml logs --tail=80'
