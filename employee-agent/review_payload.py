"""Verify one immutable versioned child payload before execution or installation."""
from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import re
import shutil

DIRECTORY = 'review-payloads'
MANIFEST = 'package-manifest.json'


def payload_slot(expected):
    if not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected):
        raise ValueError('REVIEW_PAYLOAD_NOT_PACKAGED')
    # Windows MAX_PATH applies to bundled driver documentation/scripts too.
    # The full digest is still embedded and checked; a prefix collision refuses
    # the existing directory instead of overwriting it.
    return expected[:16]


def reject_path(path):
    path = Path(path)
    for item in (path, *path.parents):
        if item.exists() or item.is_symlink():
            info = item.lstat()
            if item.is_symlink() or getattr(info, 'st_file_attributes', 0) & 0x400 or info.st_nlink != 1:
                raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
    return path


def verify_payload(root, expected):
    root = reject_path(root)
    if not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected):
        raise ValueError('REVIEW_PAYLOAD_NOT_PACKAGED')
    manifest = reject_path(root / MANIFEST).read_bytes()
    if sha256(manifest).hexdigest() != expected:
        raise ValueError('REVIEW_PAYLOAD_MANIFEST_CHANGED')
    value = json.loads(manifest)
    if value.get('format_version') != 1 or value.get('mode') not in ('NATIVE_REVIEW_CHILD_CANDIDATE', 'LOCAL_SYNTHETIC_TEST_ONLY') or \
            value.get('portal_origin') != 'https://rscsiyu-sit.baozun.com' or value.get('playwright') != '1.63.0' or not isinstance(value.get('files'), list):
        raise ValueError('INVALID_REVIEW_PAYLOAD')
    seen = set()
    for entry in value['files']:
        name = entry['path']; p = PurePosixPath(name)
        if not isinstance(name, str) or p.is_absolute() or p.as_posix() != name or '..' in p.parts or '\\' in name or ':' in name or \
                name in seen or not name.startswith(('runtime/', 'vendor/', 'code/')):
            raise ValueError('INVALID_REVIEW_PAYLOAD_MEMBER')
        raw = reject_path(root / name).read_bytes()
        if len(raw) != entry['bytes'] or sha256(raw).hexdigest() != entry['sha256']:
            raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
        seen.add(name)
    actual = set()
    for path in root.rglob('*'):
        reject_path(path)
        if path.is_file():
            actual.add(path.relative_to(root).as_posix())
    if actual != seen | {MANIFEST} or not {'runtime/python.exe', 'code/employee-agent/review_child.py'} <= seen:
        raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
    return value


def stage_payload(source, destination, expected):
    """Stage an immutable sibling before the original executable transaction."""
    source, destination = Path(source), reject_path(destination)
    verify_payload(source, expected)
    if destination.exists():
        verify_payload(destination, expected)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source, destination)
    verify_payload(destination, expected)
