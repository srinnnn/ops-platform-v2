"""Verify the owned offline Windows artifact before Portal build/archive.

Company delivery supplies these immutable bytes. The source repository does
not contain an installer and must never fabricate one or follow a remote URL.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re


def verify(root, required=False):
    root = Path(root).resolve()
    folder = root / 'assets' / 'employee-client' / '0.3.0'
    manifest = folder / 'manifest.json'
    for path in (folder, folder.parent, folder.parent.parent):
        if path.is_symlink():
            raise ValueError('Client artifact directory cannot be a link')
    if not manifest.exists():
        if required or folder.exists():
            raise ValueError('The exact client release manifest is required')
        return None
    if manifest.is_symlink() or manifest.stat().st_nlink != 1 or manifest.stat().st_size > 4096:
        raise ValueError('Client manifest is not an owned small regular file')
    value = json.loads(manifest.read_text(encoding='utf8'))
    keys = {'version','platform','mode','signed','source_commit','installer_path','installer_sha256','installer_bytes'}
    if (type(value) is not dict or set(value) != keys or value['version'] != '0.3.0' or
            value['platform'] != 'windows-x64' or value['mode'] != 'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE' or
            value['signed'] is not False or not re.fullmatch('[a-f0-9]{40}', value['source_commit']) or
            not re.fullmatch('[a-f0-9]{64}', value['installer_sha256']) or
            type(value['installer_bytes']) is not int or not 0 < value['installer_bytes'] < 60_000_000):
        raise ValueError('Client manifest differs from the frozen release contract')
    filename = 'OpsEmployeeAgentSetup-0.3.0-' + value['installer_sha256'][:12] + '.exe'
    if value['installer_path'] != '/assets/employee-client/0.3.0/' + filename:
        raise ValueError('Installer must be the exact same-origin versioned file')
    target = folder / filename
    if target.is_symlink() or not target.is_file() or target.stat().st_nlink != 1 or target.stat().st_size != value['installer_bytes']:
        raise ValueError('Client installer file or size differs from manifest')
    digest = hashlib.sha256()
    with target.open('rb') as stream:
        for block in iter(lambda: stream.read(1024*1024), b''):
            digest.update(block)
    if digest.hexdigest() != value['installer_sha256']:
        raise ValueError('Client installer SHA256 differs from manifest')
    if set(path.name for path in folder.iterdir()) != {'manifest.json', filename}:
        raise ValueError('Unexpected client artifact in the release directory')
    return value


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', default='frontend/public')
    parser.add_argument('--required', action='store_true')
    args = parser.parse_args()
    release = verify(args.root, args.required)
    print('Employee client artifact: verified' if release else 'Employee client artifact: not supplied')
