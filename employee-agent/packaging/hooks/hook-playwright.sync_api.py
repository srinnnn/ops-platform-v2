"""Keep the installed-Chrome driver, without recording UI, MCP tools or type docs."""
from PyInstaller.utils.hooks import collect_data_files, copy_metadata
import os
import hashlib
from pathlib import Path

datas = collect_data_files('playwright', includes=['driver/**'], excludes=[
    'driver/package/types/**',
    'driver/package/lib/vite/**',
    'driver/package/lib/tools/**',
    'driver/package/bin/**',
    'driver/node.exe',
    '**/*.md', '**/*.d.ts', '**/*.mjs',
])
node = Path(os.environ['PYI_PLAYWRIGHT_NODE'])
if (node.name != 'node.exe' or not node.is_file() or node.is_symlink()
        or getattr(node.lstat(),'st_file_attributes',0)&0x400 or node.stat().st_nlink != 1
        or node.stat().st_size != 99_791_176):
    raise RuntimeError('Missing the verified browser runtime')
with node.open('rb') as source:
    if hashlib.file_digest(source,'sha256').hexdigest() != '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623':
        raise RuntimeError('Browser runtime integrity mismatch')
datas.append((str(node), 'playwright/driver'))
datas += copy_metadata('playwright')
