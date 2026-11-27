#!/usr/bin/env bash
set -euo pipefail
# Only DAM authentication is reverted. Existing image fixes and business data remain.
python3 - <<'PY'
from pathlib import Path
from datetime import datetime
import re
import shutil
root=Path.home()/'dam-workbench'
stamp=datetime.now().strftime('%Y%m%d-%H%M%S-%f')
compose=root/'compose.yaml'
old=compose.read_text()
new,count=re.subn(r'(?m)^(\s+DAM_AUTH_REQUIRED:)\s*[^\n]+$',r'\1 "0"',old)
if count!=1: raise SystemExit('Unexpected Compose configuration; no changes made')
deploy=root/'deployment/deploy.sh'
old_deploy=deploy.read_text()
needle='from image_naming_ui.workbench_auth import AuthStore; import os,sys;'
replacement='import os,sys; sys.exit(0) if os.environ.get("DAM_AUTH_REQUIRED")!="1" else None; from image_naming_ui.workbench_auth import AuthStore;'
new_deploy=old_deploy.replace(needle,replacement)
if new_deploy==old_deploy and 'enabled=os.environ.get("DAM_AUTH_REQUIRED")' not in old_deploy and replacement not in old_deploy:
    raise SystemExit('Unexpected deploy script; no changes made')
for path,content in [(compose,new),(deploy,new_deploy)]:
    shutil.copy2(path,path.with_name(path.name+'.before-auth-rollback-'+stamp))
    path.write_text(content)
print('DAM login disabled; previous configurations backed up')
PY
compose=(docker compose -p dam-workbench -f "$HOME/dam-workbench/compose.yaml")
"${compose[@]}" up -d --no-build
"${compose[@]}" exec -T workbench python -c 'import os; assert os.environ.get("DAM_AUTH_REQUIRED")!="1", "Authentication still enabled"'
if [[ -d "$HOME/dam-workbench-data/runtime/auth" ]]; then
  saved="$HOME/dam-workbench-data/auth-backup-$(date +%Y%m%d-%H%M%S)-$$"
  mv "$HOME/dam-workbench-data/runtime/auth" "$saved"
  echo "Previous account database archived: $saved"
fi
"${compose[@]}" ps
echo 'Rollback complete. Keep SSH tunnel open and refresh http://127.0.0.1:19103'
