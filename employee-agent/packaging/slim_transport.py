"""Lossless, manifest-bound transport of an unchanged offline release."""
import hashlib
import json
import lzma
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import zlib

HEX = re.compile(r'[a-f0-9]{64}')
MAX_BYTES = 700 * 1024 * 1024
MAX_FILES = 6000


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def relative(name):
    if not isinstance(name, str) or not name or '\\' in name or ':' in name:
        raise ValueError('INVALID_TRANSPORT_PATH')
    p = PurePosixPath(name)
    if p.is_absolute() or p.as_posix() != name or any(part in ('.', '..') or part.endswith(('.', ' ')) for part in p.parts):
        raise ValueError('INVALID_TRANSPORT_PATH')
    for part in p.parts:
        stem = part.split('.')[0].upper()
        if stem in {'CON', 'PRN', 'AUX', 'NUL'} or re.fullmatch(r'(COM|LPT)[1-9]', stem):
            raise ValueError('INVALID_TRANSPORT_PATH')
    return p


def restore(archive, expected_sha, destination):
    """Only restore into an empty owned directory; never execute its contents."""
    archive, destination = Path(archive), Path(destination)
    if not HEX.fullmatch(expected_sha) or archive.is_symlink() or digest(archive) != expected_sha:
        raise ValueError('TRANSPORT_DIGEST_MISMATCH')
    for p in (destination, *destination.parents):
        if p.is_symlink() or (p.exists() and getattr(p.lstat(), 'st_file_attributes', 0) & 0x400):
            raise ValueError('TRANSPORT_DESTINATION_LINK')
    if not destination.is_dir() or any(destination.iterdir()):
        raise ValueError('TRANSPORT_DESTINATION_NOT_EMPTY')
    blobs = destination / '.transport-blobs'
    blobs.mkdir()
    layout = None
    seen = set()
    total = 0
    # Streaming and explicit writes avoid tar extraction/link semantics.
    with lzma.open(archive, 'rb') as source, tarfile.open(fileobj=source, mode='r|') as tar:
        for member in tar:
            if not member.isfile() or member.name in seen or member.size < 0:
                raise ValueError('INVALID_TRANSPORT_MEMBER')
            seen.add(member.name)
            if len(seen) > MAX_FILES:
                raise ValueError('TRANSPORT_TOO_MANY_FILES')
            total += member.size
            if total > MAX_BYTES:
                raise ValueError('TRANSPORT_TOO_LARGE')
            with tar.extractfile(member) as stream:
                if member.name == 'layout.json':
                    if layout is not None or len(seen) != 1 or member.size > 4 * 1024 * 1024:
                        raise ValueError('INVALID_TRANSPORT_LAYOUT')
                    layout = json.loads(stream.read())
                    continue
                if not layout or not member.name.startswith('blobs/') or not HEX.fullmatch(member.name[6:]):
                    raise ValueError('INVALID_TRANSPORT_MEMBER')
                target = blobs / member.name[6:]
                with target.open('xb') as out:
                    shutil.copyfileobj(stream, out, 1024 * 1024)
                if digest(target) != target.name:
                    raise ValueError('TRANSPORT_BLOB_CHANGED')
    _materialize(layout, blobs, destination, seen)
    # Only paths created in this invocation are removed.
    for item in blobs.iterdir():
        item.unlink()
    blobs.rmdir()
    return layout


def restore_directory(source, expected_layout_sha, destination):
    """Read the native container's pinned, content-addressed release only."""
    source, destination = Path(source), Path(destination)
    for root in (source, destination):
        for path in (root, *root.parents):
            if path.is_symlink() or (path.exists() and getattr(path.lstat(), 'st_file_attributes', 0) & 0x400):
                raise ValueError('TRANSPORT_DESTINATION_LINK')
    if not destination.is_dir() or any(destination.iterdir()):
        raise ValueError('TRANSPORT_DESTINATION_NOT_EMPTY')
    if {p.name for p in source.iterdir()} != {'layout.json', 'blobs'}:
        raise ValueError('INVALID_TRANSPORT_MEMBER')
    layout_path, blobs = source / 'layout.json', source / 'blobs'
    if not HEX.fullmatch(expected_layout_sha) or layout_path.is_symlink() or \
            layout_path.stat().st_nlink != 1 or layout_path.stat().st_size > 4 * 1024 * 1024 or \
            digest(layout_path) != expected_layout_sha:
        raise ValueError('TRANSPORT_DIGEST_MISMATCH')
    if blobs.is_symlink() or not blobs.is_dir() or getattr(blobs.lstat(), 'st_file_attributes', 0) & 0x400:
        raise ValueError('INVALID_TRANSPORT_MEMBER')
    seen, total = {'layout.json'}, 0
    for item in blobs.iterdir():
        if not HEX.fullmatch(item.name) or not item.is_file() or item.is_symlink() or \
                item.stat().st_nlink != 1 or getattr(item.lstat(), 'st_file_attributes', 0) & 0x400:
            raise ValueError('INVALID_TRANSPORT_MEMBER')
        seen.add('blobs/' + item.name)
        total += item.stat().st_size
        if len(seen) > MAX_FILES or total > MAX_BYTES:
            raise ValueError('TRANSPORT_TOO_LARGE')
        if digest(item) != item.name:
            raise ValueError('TRANSPORT_BLOB_CHANGED')
    layout = json.loads(layout_path.read_bytes())
    _materialize(layout, blobs, destination, seen)
    return layout


def _materialize(layout, blobs, destination, seen):
    if not isinstance(layout, dict) or layout.get('format') != 'OPS_LOSSLESS_RELEASE_V1':
        raise ValueError('INVALID_TRANSPORT_LAYOUT')
    if not HEX.fullmatch(layout.get('original_exe_sha256', '')):
        raise ValueError('INVALID_TRANSPORT_LAYOUT')
    parent, fragments, files = layout['parent'], layout['fragments'], layout['release_files']
    if not isinstance(parent, list) or not isinstance(fragments, list) or not isinstance(files, list):
        raise ValueError('INVALID_TRANSPORT_LAYOUT')
    references = set()
    def content(row):
        key = row.get('blob', row.get('sha256'))
        if not isinstance(key, str) or not HEX.fullmatch(key):
            raise ValueError('INVALID_TRANSPORT_REFERENCE')
        references.add('blobs/' + key)
        path = blobs / key
        if not path.is_file():
            raise ValueError('MISSING_TRANSPORT_BLOB')
        return path
    segments = [(r['offset'], r, False) for r in fragments] + [(r['offset'], r, True) for r in parent]
    if type(layout['original_exe_bytes']) is not int or not 0 < layout['original_exe_bytes'] < MAX_BYTES:
        raise ValueError('INVALID_TRANSPORT_EXE')
    cursor = 0
    with (destination / 'agent.exe').open('xb') as out:
        for offset, row, coded in sorted(segments, key=lambda item: item[0]):
            if type(offset) is not int or offset != cursor:
                raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
            raw = content(row).read_bytes()
            if coded:
                if len(raw) != row['raw_bytes'] or type(row['compressed']) is not bool:
                    raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
                raw = zlib.compress(raw, 9) if row['compressed'] else raw
                if len(raw) != row['encoded_bytes']:
                    raise ValueError('TRANSPORT_ZLIB_VERSION_MISMATCH')
            elif len(raw) != row['bytes']:
                raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
            cursor += len(raw)
            if cursor > layout['original_exe_bytes']:
                raise ValueError('TRANSPORT_EXE_TOO_LARGE')
            out.write(raw)
    if cursor != layout['original_exe_bytes'] or digest(destination / 'agent.exe') != layout['original_exe_sha256']:
        raise ValueError('TRANSPORT_EXE_CHANGED')
    paths = {'agent.exe', '.transport-blobs', 'layout.json'}
    for row in files:
        name = row['path']
        relative(name)
        if name not in ('review-release.json','installation-files.json') and not name.startswith(('review-payloads/','_internal/')):
            raise ValueError('INVALID_TRANSPORT_RELEASE_FILE')
        folded = name.casefold()
        if folded in paths or type(row['bytes']) is not int or row['bytes'] < 0:
            raise ValueError('INVALID_TRANSPORT_RELEASE_FILE')
        paths.add(folded)
        source = content(row)
        if source.stat().st_size != row['bytes']:
            raise ValueError('TRANSPORT_FILE_SIZE_MISMATCH')
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with source.open('rb') as inp, target.open('xb') as out:
            shutil.copyfileobj(inp, out, 1024 * 1024)
    if seen != references | {'layout.json'}:
        raise ValueError('TRANSPORT_EXTRA_BLOB')
