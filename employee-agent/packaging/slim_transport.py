"""Lossless, manifest-bound transport of an unchanged offline release."""
import hashlib
import json
import lzma
from pathlib import Path, PurePosixPath
import re
import shutil
import tarfile
import zlib
import stat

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


def restore_directory(source, expected_layout_sha, destination, *, _writer=None):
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
    _materialize(layout, blobs, destination, seen,writer=_writer)
    return layout


def restore_tar(archive, expected_layout_sha, destination, *, _writer=None):
    """The existing TAR members, read twice through one uncompressed handle."""
    try:
        return _restore_tar(archive,expected_layout_sha,destination,_writer=_writer)
    except (tarfile.TarError,EOFError,KeyError,TypeError) as exc:
        raise ValueError('INVALID_TRANSPORT_LAYOUT') from exc


def _restore_tar(archive, expected_layout_sha, destination, *, _writer=None):
    archive,destination=Path(archive),Path(destination)
    for root in (archive,destination):
        for path in (root,*root.parents):
            try:info=path.lstat()
            except FileNotFoundError:continue
            if stat.S_ISLNK(info.st_mode) or getattr(info,'st_file_attributes',0)&0x400:
                raise ValueError('TRANSPORT_DESTINATION_LINK')
    info=archive.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:
        raise ValueError('INVALID_TRANSPORT_MEMBER')
    if not destination.is_dir() or any(destination.iterdir()):
        raise ValueError('TRANSPORT_DESTINATION_NOT_EMPTY')
    members={};seen=set();total=0;layout=None
    with archive.open('rb') as source,tarfile.open(fileobj=source,mode='r:') as tar:
        for member in tar:
            if not member.isfile() or member.name in seen or member.size<0:
                raise ValueError('INVALID_TRANSPORT_MEMBER')
            seen.add(member.name);total+=member.size
            if len(seen)>MAX_FILES or total>MAX_BYTES:
                raise ValueError('TRANSPORT_TOO_LARGE')
            if member.name=='layout.json':
                if len(seen)!=1 or member.size>4*1024*1024:
                    raise ValueError('INVALID_TRANSPORT_LAYOUT')
                raw=tar.extractfile(member).read()
                if not isinstance(expected_layout_sha,str) or not HEX.fullmatch(expected_layout_sha) or hashlib.sha256(raw).hexdigest()!=expected_layout_sha:
                    raise ValueError('TRANSPORT_DIGEST_MISMATCH')
                layout=json.loads(raw)
                continue
            if layout is None or not member.name.startswith('blobs/') or not HEX.fullmatch(member.name[6:]):
                raise ValueError('INVALID_TRANSPORT_MEMBER')
            key=member.name[6:];checksum=hashlib.sha256();count=0
            with tar.extractfile(member) as inp:
                for chunk in iter(lambda:inp.read(1024*1024),b''):
                    checksum.update(chunk);count+=len(chunk)
            if count!=member.size or checksum.hexdigest()!=key:
                raise ValueError('TRANSPORT_BLOB_CHANGED')
            members[key]=member
        _validate_tar_layout(layout,{key:value.size for key,value in members.items()})
        def open_blob(key):
            if key not in members:raise ValueError('MISSING_TRANSPORT_BLOB')
            member=members[key]
            return tar.extractfile(member),member.size
        _materialize(layout,None,destination,seen,open_blob=open_blob,writer=_writer)
    return layout


def _validate_tar_layout(layout,sizes):
    if not isinstance(layout,dict) or layout.get('format')!='OPS_LOSSLESS_RELEASE_V1' or not HEX.fullmatch(layout.get('original_exe_sha256','')):
        raise ValueError('INVALID_TRANSPORT_LAYOUT')
    if not all(isinstance(layout.get(name),list) for name in ('parent','fragments','release_files')):
        raise ValueError('INVALID_TRANSPORT_LAYOUT')
    references=set()
    def size(row):
        key=row.get('blob',row.get('sha256'))
        if not isinstance(key,str) or not HEX.fullmatch(key) or key not in sizes:
            raise ValueError('INVALID_TRANSPORT_REFERENCE')
        references.add(key);return sizes[key]
    cursor=0
    for offset,row,coded in sorted([(r['offset'],r,False) for r in layout['fragments']]+[(r['offset'],r,True) for r in layout['parent']],key=lambda item:item[0]):
        if type(offset)is not int or offset!=cursor:raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
        length=size(row)
        if coded:
            if type(row['compressed'])is not bool or length!=row['raw_bytes'] or type(row['encoded_bytes'])is not int or row['encoded_bytes']<0:
                raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
            cursor+=row['encoded_bytes']
        else:
            if length!=row['bytes']:raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
            cursor+=length
    if type(layout['original_exe_bytes'])is not int or not 0<cursor==layout['original_exe_bytes']<MAX_BYTES:
        raise ValueError('INVALID_TRANSPORT_EXE')
    paths={'agent.exe','.transport-blobs','layout.json'}
    for row in layout['release_files']:
        name=row['path'];relative(name);folded=name.casefold()
        if (name not in ('review-release.json','installation-files.json') and not name.startswith(('review-payloads/','_internal/'))) or folded in paths or type(row['bytes'])is not int or row['bytes']<0 or size(row)!=row['bytes']:
            raise ValueError('INVALID_TRANSPORT_RELEASE_FILE')
        paths.add(folded)
    if references!=set(sizes):raise ValueError('TRANSPORT_EXTRA_BLOB')


def _materialize(layout, blobs, destination, seen, *, open_blob=None, writer=None):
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
        if open_blob is not None:
            return open_blob(key)
        path = blobs / key
        if not path.is_file():
            raise ValueError('MISSING_TRANSPORT_BLOB')
        return path.open('rb'),path.stat().st_size
    segments = [(r['offset'], r, False) for r in fragments] + [(r['offset'], r, True) for r in parent]
    if type(layout['original_exe_bytes']) is not int or not 0 < layout['original_exe_bytes'] < MAX_BYTES:
        raise ValueError('INVALID_TRANSPORT_EXE')
    cursor = 0
    write=writer if writer is not None else lambda path:path.open('xb')
    with write(destination / 'agent.exe') as out:
        for offset, row, coded in sorted(segments, key=lambda item: item[0]):
            if type(offset) is not int or offset != cursor:
                raise ValueError('TRANSPORT_EXE_SEGMENT_MISMATCH')
            inp,_=content(row)
            with inp:raw=inp.read()
            if hashlib.sha256(raw).hexdigest() != row.get('blob', row.get('sha256')):
                raise ValueError('TRANSPORT_BLOB_CHANGED')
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
        inp,size = content(row)
        if size != row['bytes']:
            inp.close()
            raise ValueError('TRANSPORT_FILE_SIZE_MISMATCH')
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        with inp, write(target) as out:
            checksum = hashlib.sha256()
            count = 0
            for chunk in iter(lambda: inp.read(1024 * 1024), b''):
                checksum.update(chunk)
                count += len(chunk)
                out.write(chunk)
        if count != row['bytes'] or checksum.hexdigest() != row.get('blob', row.get('sha256')):
            raise ValueError('TRANSPORT_BLOB_CHANGED')
    if seen != references | {'layout.json'}:
        raise ValueError('TRANSPORT_EXTRA_BLOB')
