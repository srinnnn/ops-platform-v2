"""Reproducible content-addressed transport; no runtime files are removed."""
import argparse
import hashlib
import json
import lzma
from pathlib import Path
import tarfile
import zlib


def pack(release, output):
    from PyInstaller.archive.readers import CArchiveReader
    release, output = Path(release), Path(output)
    if output.exists() or not output.is_absolute():
        raise ValueError('NEW_ABSOLUTE_OUTPUT_REQUIRED')
    record = json.loads((release / 'review-release.json').read_text('utf8'))
    original = (release / 'agent.exe').read_bytes()
    if hashlib.sha256(original).hexdigest() != record['agent_sha256']:
        raise ValueError('ORIGINAL_EXE_CHANGED')
    output.mkdir(parents=True)
    blobs = output / 'blobs'
    blobs.mkdir()
    sizes = {}
    def blob(raw):
        key = hashlib.sha256(raw).hexdigest()
        if key not in sizes:
            (blobs / key).write_bytes(raw)
            sizes[key] = len(raw)
        return key
    reader = CArchiveReader(str(release / 'agent.exe'))
    parent = []
    for name, entry in reader.toc.items():
        offset, length, rawlen, flag, kind = entry
        raw = reader.extract(name)
        start = reader._start_offset + offset
        packed = zlib.compress(raw, 9) if flag else raw
        if len(raw) != rawlen or original[start:start + length] != packed:
            raise ValueError('CARCHIVE_CANNOT_BE_REPRODUCED')
        parent.append({'offset':start, 'encoded_bytes':length, 'raw_bytes':rawlen,
                       'compressed':bool(flag), 'blob':blob(raw)})
    fragments = []
    cursor = 0
    for row in sorted(parent, key=lambda r:r['offset']):
        if row['offset'] < cursor:
            raise ValueError('CARCHIVE_OVERLAP')
        gap = original[cursor:row['offset']]
        if gap:
            fragments.append({'offset':cursor, 'bytes':len(gap), 'blob':blob(gap)})
        cursor = row['offset'] + row['encoded_bytes']
    if cursor < len(original):
        raw = original[cursor:]
        fragments.append({'offset':cursor, 'bytes':len(raw), 'blob':blob(raw)})
    files = []
    # Explicit release inputs; never include the previous installer itself.
    inputs = [release / 'review-release.json'] + sorted(p for p in (release / 'review-payloads').rglob('*') if p.is_file())
    if (release/'installation-files.json').exists():
        from client_layout import source_record
        source_record(release)
        inputs += [release/'installation-files.json'] + sorted(p for p in (release/'_internal').rglob('*') if p.is_file())
    for path in inputs:
        if path.is_symlink() or path.stat().st_nlink != 1:
            raise ValueError('RELEASE_INPUT_LINK')
        raw = path.read_bytes()
        files.append({'path':path.relative_to(release).as_posix(), 'bytes':len(raw), 'sha256':blob(raw)})
    layout = {'format':'OPS_LOSSLESS_RELEASE_V1', 'original_exe_sha256':record['agent_sha256'],
              'original_exe_bytes':len(original), 'parent':parent, 'fragments':fragments, 'release_files':files}
    metadata = output / 'layout.json'
    metadata.write_text(json.dumps(layout, sort_keys=True, separators=(',', ':')), encoding='utf8')
    archive = output / 'release.tar.xz'
    with archive.open('xb') as dest, lzma.LZMAFile(dest, 'w', format=lzma.FORMAT_XZ, check=lzma.CHECK_SHA256,
            filters=[{'id':lzma.FILTER_X86}, {'id':lzma.FILTER_LZMA2, 'preset':6, 'dict_size':128*1024*1024}]) as stream, tarfile.open(fileobj=stream, mode='w|') as tar:
        for path in [metadata] + [blobs / key for key in sorted(sizes, key=lambda k:(-sizes[k], k))]:
            info = tarfile.TarInfo('layout.json' if path == metadata else 'blobs/' + path.name)
            info.size = path.stat().st_size
            info.mode = 0o600
            info.mtime = 0
            with path.open('rb') as inp:
                tar.addfile(info, inp)
    print(json.dumps({'archive':str(archive), 'bytes':archive.stat().st_size, 'blobs':len(sizes)}))
    return archive


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--release', type=Path, required=True)
    p.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    pack(args.release, args.output)
