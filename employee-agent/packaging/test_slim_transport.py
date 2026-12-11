import hashlib
import io
import json
import lzma
from pathlib import Path
import tarfile
import tempfile
import unittest
import zlib

from slim_transport import restore


def archive_at(root, change=None, extra=None, release_files=None):
    prefix, raw, suffix = b'owned-stub', b'original-runtime' * 20, b'toc-cookie'
    encoded = zlib.compress(raw, 9)
    exe = prefix + encoded + suffix
    blobs = {}
    def blob(data):
        key = hashlib.sha256(data).hexdigest()
        blobs[key] = data
        return key
    layout = {'format':'OPS_LOSSLESS_RELEASE_V1', 'original_exe_sha256':hashlib.sha256(exe).hexdigest(),
        'original_exe_bytes':len(exe), 'fragments':[{'offset':0, 'bytes':len(prefix), 'blob':blob(prefix)},
          {'offset':len(prefix)+len(encoded), 'bytes':len(suffix), 'blob':blob(suffix)}],
        'parent':[{'offset':len(prefix), 'raw_bytes':len(raw), 'encoded_bytes':len(encoded),
                   'compressed':True, 'blob':blob(raw)}],
        'release_files':[{'path':'review-release.json', 'bytes':2, 'sha256':blob(b'{}')}]}
    for name,raw in (release_files or {}).items():
        layout['release_files'].append({'path':name,'bytes':len(raw),'sha256':blob(raw)})
    if change:
        change(layout)
    path = root / 'release.tar.xz'
    with lzma.open(path, 'wb') as stream, tarfile.open(fileobj=stream, mode='w|') as tar:
        members = [('layout.json', json.dumps(layout).encode())] + [('blobs/' + key, data) for key, data in blobs.items()]
        if extra:
            members.append(extra)
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return path, hashlib.sha256(path.read_bytes()).hexdigest(), exe


class SlimTransportTests(unittest.TestCase):
    def test_exact_original_bytes_and_no_internal_blobs_left(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); path, sha, expected = archive_at(root)
            dest = root / 'restored'; dest.mkdir()
            restore(path, sha, dest)
            self.assertEqual((dest / 'agent.exe').read_bytes(), expected)
            self.assertEqual({p.name for p in dest.iterdir()}, {'agent.exe', 'review-release.json'})

    def test_onedir_parent_and_original_af_payload_have_exact_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);files={"_internal/_ssl.pyd":b"parent-extension","installation-files.json":b"fixture-layout",
                "review-payloads/af-keep/code/worker.py":b"original-isolated-child"}
            path,sha,exe=archive_at(root,release_files=files);dest=root/"restore";dest.mkdir();restore(path,sha,dest)
            self.assertEqual((dest/"agent.exe").read_bytes(),exe)
            for name,raw in files.items():self.assertEqual((dest/name).read_bytes(),raw)

    def test_corrupt_transport_rejected_before_writes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); path, _, _ = archive_at(root)
            dest = root / 'restored'; dest.mkdir()
            with self.assertRaises(ValueError): restore(path, '0' * 64, dest)
            self.assertEqual(list(dest.iterdir()), [])

    def test_existing_destination_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp); path, sha, _ = archive_at(root)
            dest = root / 'restored'; dest.mkdir(); (dest / 'sentinel').write_bytes(b'keep')
            with self.assertRaises(ValueError): restore(path, sha, dest)
            self.assertEqual((dest / 'sentinel').read_bytes(), b'keep')

    def test_child_path_escape_rejected(self):
        for name in ('../outside', '/outside', 'review-payloads/../outside', 'review-payloads/A:stream', 'review-payloads/CON'):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                path, sha, _ = archive_at(root, lambda x:x['release_files'][0].update(path=name))
                dest = root / 'restored'; dest.mkdir()
                with self.assertRaises(ValueError): restore(path, sha, dest)
                self.assertFalse((root / 'outside').exists())

    def test_unreferenced_blob_and_archive_path_rejected(self):
        for extra in [('blobs/' + hashlib.sha256(b'extra').hexdigest(), b'extra'), ('../outside', b'extra')]:
            with self.subTest(extra=extra[0]), tempfile.TemporaryDirectory() as temp:
                root = Path(temp); path, sha, _ = archive_at(root, extra=extra)
                dest = root / 'restored'; dest.mkdir()
                with self.assertRaises(ValueError): restore(path, sha, dest)
                self.assertFalse((root / 'outside').exists())

    def test_agent_digest_and_segment_offsets_enforced(self):
        changes = [lambda x:x.update(original_exe_sha256='0'*64), lambda x:x['parent'][0].update(offset=0)]
        for change in changes:
            with tempfile.TemporaryDirectory() as temp:
                root = Path(temp); path, sha, _ = archive_at(root, change)
                dest = root / 'restored'; dest.mkdir()
                with self.assertRaises(ValueError): restore(path, sha, dest)


if __name__ == '__main__':
    unittest.main()
