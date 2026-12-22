"""Verify the owned offline Windows artifact before Portal build/archive.

Company delivery supplies these immutable bytes. The source repository does
not contain an installer and must never fabricate one or follow a remote URL.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re


PINS = json.loads((Path(__file__).resolve().parents[1] /
                   'frontend/src/downloads/employeeClientReleases.json').read_bytes())
PORTAL84_SHA256 = '70f412096d9dad491c6d6ad304b630383f14a70a48ad5666ae7d47e452ef5f1c'
PORTAL84_BYTES = 67_700_877


def _read(root, version, required):
    folder = Path(root).resolve() / 'assets' / 'employee-client' / version
    manifest = folder / 'manifest.json'
    for path in (manifest, folder, folder.parent, folder.parent.parent):
        if path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction()):
            raise ValueError('Client artifact directory cannot be a link')
    if not manifest.exists():
        if required or folder.exists():
            raise ValueError('The exact client release manifest is required')
        return None
    pin = PINS[version]
    if pin is None:
        raise ValueError('Unpublished employee client: verified release provenance is required')
    if not manifest.is_file() or manifest.stat().st_nlink != 1 or manifest.stat().st_size > 4096:
        raise ValueError('Client manifest is not an owned small regular file')
    value = json.loads(manifest.read_text(encoding='utf8'))
    keys = {'version','platform','mode','signed','source_commit','installer_path','installer_sha256','installer_bytes'}
    if (type(value) is not dict or set(value) != keys or value['version'] != version or
            any(value[key] != pin[key] for key in ('source_commit','installer_sha256','installer_bytes')) or
            value['platform'] != 'windows-x64' or value['mode'] != 'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE' or
            value['signed'] is not False or not re.fullmatch('[a-f0-9]{40}', value['source_commit']) or
            not re.fullmatch('[a-f0-9]{64}', value['installer_sha256']) or
            type(value['installer_bytes']) is not int or not 0 < value['installer_bytes'] < 60_000_000):
        raise ValueError('Client manifest differs from the frozen release contract')
    filename = 'OpsEmployeeAgentSetup-' + version + '-' + value['installer_sha256'][:12] + '.exe'
    if value['installer_path'] != '/assets/employee-client/' + version + '/' + filename:
        raise ValueError('Installer must be the exact same-origin versioned file')
    return value


def read_manifest(root, required=False):
    return _read(root, '0.3.1', required)


def verify_owned_bytes(target, expected_size, expected_sha):
    if target.is_symlink() or not target.is_file() or target.stat().st_nlink != 1 or target.stat().st_size != expected_size:
        raise ValueError('Client installer file or size differs from manifest')
    digest = hashlib.sha256()
    with target.open('rb') as stream:
        for block in iter(lambda: stream.read(1024*1024), b''):
            digest.update(block)
    if digest.hexdigest() != expected_sha:
        raise ValueError('Client installer SHA256 differs from manifest')


def verify(root, required=False):
    active = None
    if Path(root).resolve().name == 'dist' and required:
        clients = Path(root).resolve() / 'assets' / 'employee-client'
        if not clients.is_dir() or {p.name for p in clients.iterdir()} != {'0.3.1'}:
            raise ValueError('Published assets must contain only employee client 0.3.1')
    for version in ('0.3.1', '0.3.0'):
        value = _read(root, version, required and version == '0.3.1')
        if value is None:
            continue
        if version == '0.3.1':
            active = value
        target = Path(root).resolve() / value['installer_path'].lstrip('/')
        verify_owned_bytes(target, value['installer_bytes'], value['installer_sha256'])
        allowed = {'manifest.json', target.name}
        # Keep Portal 84's existing URL alongside M10, never as the active installer.
        previous = target.parent / 'OpsEmployeeAgentSetup-0.3.0-70f412096d9d.exe'
        if version == '0.3.0':
            verify_owned_bytes(previous, PORTAL84_BYTES, PORTAL84_SHA256)
            allowed.add(previous.name)
        if set(path.name for path in target.parent.iterdir()) != allowed:
            raise ValueError('Unexpected client artifact in the release directory')
    return active


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', default='frontend/public')
    parser.add_argument('--required', action='store_true')
    args = parser.parse_args()
    release = verify(args.root, args.required)
    print('Employee client artifact: verified' if release else 'Employee client artifact: not supplied')
