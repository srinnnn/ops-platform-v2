"""Keep the installed-Chrome driver, without recording UI, MCP tools or type docs."""
from PyInstaller.utils.hooks import collect_data_files, copy_metadata
import os
from pathlib import Path

datas = collect_data_files('playwright', includes=['driver/**'], excludes=[
    'driver/package/types/**',
    'driver/package/lib/vite/**',
    'driver/package/lib/tools/**',
    'driver/package/bin/**',
    'driver/node.exe',
    '**/*.md', '**/*.d.ts', '**/*.mjs',
])
node_archive = Path(os.environ['PYI_PLAYWRIGHT_NODE_XZ'])
if not node_archive.is_file():
    raise RuntimeError('Missing the verified compressed browser runtime')
datas.append((str(node_archive), 'playwright/driver'))
datas += copy_metadata('playwright')
