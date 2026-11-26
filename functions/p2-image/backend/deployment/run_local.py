"""Start an authenticated loopback workbench after frontend assembly."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from assemble_frontend import verify

ROOT = Path(__file__).resolve().parents[1]

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, required=True, help='Local runtime directory, outside source tree')
    parser.add_argument('--grants', type=Path, required=True, help='Explicit user/brand grants JSON')
    parser.add_argument('--port', type=int, default=8766)
    args = parser.parse_args()
    if not (ROOT / 'image_naming_ui/dist/FRONTEND_MANIFEST.json').is_file():
        parser.error('Run deployment/assemble_frontend.py first')
    verify(ROOT / 'image_naming_ui/dist')
    grants = args.grants.resolve()
    config = json.loads(grants.read_text('utf-8'))
    if config.get('version') != 1 or not config.get('users'):
        parser.error('Configure at least one explicit user grant first')
    runtime = args.data.resolve()
    if runtime.is_relative_to(ROOT):
        parser.error('Keep runtime data outside the backend source tree')
    runtime.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, DAM_AUTH_REQUIRED='1', DAM_SHARED_MANAGEMENT='0',
               DAM_AUTH_DB=str(runtime / 'auth/accounts.sqlite'), DAM_DATA_DIR=str(runtime),
               DAM_BRAND_ACCESS_FILE=str(grants), DAM_COOKIE_SECURE='0',
               DAM_PUBLIC_ORIGIN=f'http://127.0.0.1:{args.port}', PORTAL_SSO_URL='')
    raise SystemExit(subprocess.call([sys.executable, '-B', str(ROOT / 'image_naming_ui/server.py'),
                                     '--host', '127.0.0.1', '--port', str(args.port)], env=env))
