"""The original TAR layout, one input handle, synthetic contents only."""
import hashlib
import lzma
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from build_compact_installer import pack_transport,container_script
from slim_transport import restore_tar
from test_slim_transport import archive_at


class TarTransportTests(unittest.TestCase):
    def tar(self,root,**options):
        archive,_,exe=archive_at(root,**options)
        target=root/'release.tar'
        with lzma.open(archive,'rb') as inp,target.open('wb') as out:out.write(inp.read())
        with tarfile.open(target,'r:') as tar:sha=hashlib.sha256(tar.extractfile('layout.json').read()).hexdigest()
        return target,sha,exe

    def test_original_members_and_single_input_open(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);archive,_,exe=archive_at(root,release_files={'_internal/synthetic.dll':b'runtime'})
            target=root/'release.tar';sha=pack_transport(archive,target)
            before=hashlib.sha256(archive.read_bytes()).hexdigest();dest=root/'dest';dest.mkdir()
            opened=[];original=Path.open
            def track(path,*args,**kw):
                if path==target:opened.append(path)
                return original(path,*args,**kw)
            with patch.object(Path,'open',track):restore_tar(target,sha,dest)
            self.assertEqual(len(opened),1)
            self.assertEqual((dest/'agent.exe').read_bytes(),exe)
            self.assertEqual((dest/'_internal/synthetic.dll').read_bytes(),b'runtime')
            self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(),before)
            shell=root/'shell';shell.mkdir();(shell/'ui.exe').write_bytes(b'ui')
            transport=root/'transport';transport.mkdir();target.rename(transport/'release.tar')
            script=container_script(shell,transport,root/'setup.exe')
            self.assertIn('File /oname=release.tar',script)
            self.assertNotIn('File /oname=layout.json',script)

    def test_corrupt_blob_is_rejected_before_any_output(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);target,sha,_=self.tar(root)
            with tarfile.open(target,'r:') as tar:member=next(m for m in tar if m.name.startswith('blobs/'))
            with target.open('r+b') as stream:stream.seek(member.offset_data);stream.write(b'X')
            dest=root/'dest';dest.mkdir()
            with self.assertRaises(ValueError):restore_tar(target,sha,dest)
            self.assertEqual(list(dest.iterdir()),[])

    def test_unreferenced_and_path_escape_members_reject_before_output(self):
        changes=[{'extra':('blobs/'+hashlib.sha256(b'extra').hexdigest(),b'extra')},
                 {'extra':('../outside',b'extra')},
                 {'change':lambda layout:layout['release_files'][0].update(path='../outside')}]
        for options in changes:
            with self.subTest(options=options),tempfile.TemporaryDirectory() as temp:
                root=Path(temp);target,sha,_=self.tar(root,**options);dest=root/'dest';dest.mkdir()
                with self.assertRaises(ValueError):restore_tar(target,sha,dest)
                self.assertEqual(list(dest.iterdir()),[])

    def test_archive_hardlink_and_foreign_target_reject(self):
        import os
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);target,sha,_=self.tar(root);dest=root/'dest';dest.mkdir()
            os.link(target,root/'other')
            with self.assertRaises(ValueError):restore_tar(target,sha,dest)
            (root/'other').unlink();(dest/'keep').write_bytes(b'keep')
            with self.assertRaises(ValueError):restore_tar(target,sha,dest)
            self.assertEqual((dest/'keep').read_bytes(),b'keep')

    def test_duplicate_link_and_truncated_archives_reject_without_outputs(self):
        for bad in ('duplicate','link','truncated'):
            with self.subTest(bad=bad),tempfile.TemporaryDirectory() as temp:
                root=Path(temp);target,sha,_=self.tar(root)
                if bad=='truncated':target.write_bytes(b'invalid-tar')
                else:
                    with tarfile.open(target,'a:') as tar:
                        member=tarfile.TarInfo('layout.json' if bad=='duplicate' else 'blobs/'+'a'*64)
                        member.type=tarfile.SYMTYPE;member.linkname='../outside';tar.addfile(member)
                dest=root/'dest';dest.mkdir()
                with self.assertRaises(ValueError):restore_tar(target,sha,dest)
                self.assertEqual(list(dest.iterdir()),[])


if __name__=='__main__':unittest.main()
