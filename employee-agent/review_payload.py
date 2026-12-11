"""Verify one immutable versioned child payload before execution or installation."""
from hashlib import sha256
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import os
import stat

DIRECTORY = 'review-payloads'
MANIFEST = 'package-manifest.json'
PLAYWRIGHT_VERSION = '1.65.3'
PLAYWRIGHT_WHEEL_SHA256 = '679ef01e2b5af0d46338945614abb1d9243bba6c89a541ea1683140f25582cb4'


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
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400 or info.st_nlink != 1:
            raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
    return path


def _payload(root, expected):
    root = reject_path(root)
    if not isinstance(expected, str) or not re.fullmatch('[a-f0-9]{64}', expected):
        raise ValueError('REVIEW_PAYLOAD_NOT_PACKAGED')
    actual = {}
    def scan(directory):
        with os.scandir(directory) as entries:
            for entry in entries:
                # Windows DirEntry.stat omits st_nlink (reports zero).
                # lstat supplies the real hard-link count without following.
                info = os.lstat(entry.path)
                if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400 or info.st_nlink != 1:
                    raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
                path = Path(entry.path)
                if stat.S_ISDIR(info.st_mode):
                    scan(path)
                elif stat.S_ISREG(info.st_mode):
                    actual[path.relative_to(root).as_posix()] = (path, info.st_size)
                else:
                    raise ValueError('REVIEW_PAYLOAD_UNTRUSTED')
    scan(root)
    if MANIFEST not in actual:
        raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
    manifest = actual[MANIFEST][0].read_bytes()
    if sha256(manifest).hexdigest() != expected:
        raise ValueError('REVIEW_PAYLOAD_MANIFEST_CHANGED')
    value = json.loads(manifest)
    if value.get('format_version') != 1 or value.get('mode') not in ('NATIVE_REVIEW_CHILD_CANDIDATE', 'LOCAL_SYNTHETIC_TEST_ONLY') or \
            value.get('portal_origin') != 'https://rscsiyu-sit.baozun.com' or value.get('playwright') != PLAYWRIGHT_VERSION or value.get('playwright_overlay_wheel_sha256') != PLAYWRIGHT_WHEEL_SHA256 or not isinstance(value.get('files'), list):
        raise ValueError('INVALID_REVIEW_PAYLOAD')
    seen = set()
    for entry in value['files']:
        name = entry['path']; p = PurePosixPath(name)
        if not isinstance(name, str) or p.is_absolute() or p.as_posix() != name or '..' in p.parts or '\\' in name or ':' in name or \
                name in seen or not name.startswith(('runtime/', 'vendor/', 'code/')):
            raise ValueError('INVALID_REVIEW_PAYLOAD_MEMBER')
        if name not in actual or actual[name][1] != entry['bytes']:
            raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
        seen.add(name)
    if set(actual) != seen | {MANIFEST} or not {'runtime/python.exe', 'code/employee-agent/review_child.py'} <= seen:
        raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
    return value, actual


def verify_payload(root, expected):
    value, actual = _payload(root, expected)
    def verify_member(entry):
        raw = actual[entry['path']][0].read_bytes()
        if len(raw) != entry['bytes'] or sha256(raw).hexdigest() != entry['sha256']:
            raise ValueError('REVIEW_PAYLOAD_CONTENT_CHANGED')
    with ThreadPoolExecutor(max_workers=4) as pool:
        for _ in pool.map(verify_member, value['files']):
            pass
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


def move_prepared_payload(source, destination, expected):
    """Consume this invocation's owned same-volume native reconstruction."""
    source, destination = Path(source), reject_path(destination)
    verify_payload(source, expected)
    if destination.exists():
        verify_payload(destination, expected)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    os.rename(source, destination)
