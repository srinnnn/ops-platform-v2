"""Owned temporary files only; no registry, executable or real user profile."""
import os
from pathlib import Path
import shutil
import hashlib
import json
import tempfile
import unittest
from unittest.mock import patch

import client_layout
import installer
from review_payload import verify_payload, stage_payload
from test_installer_review_payload import release, fileset


class PreparedLayoutTests(unittest.TestCase):
    def native_prepared(self, base, tag):
        source,_=release(base/tag,tag);record=fileset(source)
        transport=base/('transport-'+tag);blobs=transport/'blobs';blobs.mkdir(parents=True)
        def blob(raw):
            key=hashlib.sha256(raw).hexdigest();(blobs/key).write_bytes(raw);return key
        exe=source.read_bytes()
        layout={'format':'OPS_LOSSLESS_RELEASE_V1','original_exe_sha256':hashlib.sha256(exe).hexdigest(),
            'original_exe_bytes':len(exe),'parent':[],'fragments':[{'offset':0,'bytes':len(exe),'blob':blob(exe)}],
            'release_files':[]}
        for path in source.parent.rglob('*'):
            if path.is_file() and path!=source:
                raw=path.read_bytes();layout['release_files'].append({'path':path.relative_to(source.parent).as_posix(),'bytes':len(raw),'sha256':blob(raw)})
        raw=json.dumps(layout).encode();(transport/'layout.json').write_bytes(raw)
        prepared=client_layout.PreparedLayout(base/'owned');self.addCleanup(prepared.close)
        prepared.restore(transport,hashlib.sha256(raw).hexdigest())
        return prepared,record

    def prepared(self, base, tag):
        source, _ = release(base/tag, tag)
        record = fileset(source)
        prepared = client_layout.PreparedLayout(base/'owned')
        self.addCleanup(prepared.close)
        shutil.copytree(source.parent, prepared.root, dirs_exist_ok=True)
        return prepared, record

    def test_native_owned_release_moves_without_copy_and_retains_af_contract(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); prepared, record=self.prepared(base,'new'); root=base/'installed'
            with patch('client_layout.copy_layout', side_effect=AssertionError('unexpected parent copy')), \
                 patch('review_payload.shutil.copytree', side_effect=AssertionError('unexpected AF copy')):
                self.assertEqual(installer.install_product(prepared,root),'安装完成')
            client_layout.verify_layout(root,record)
            self.assertFalse((prepared.root/'agent.exe').exists())
            payload=next((root/'review-payloads').iterdir())
            import json
            expected=json.loads((prepared.root/'review-release.json').read_text())['payload_sha256']
            self.assertEqual(verify_payload(payload,expected)['playwright'],'1.65.3')

    def test_finalization_failure_restores_original_runtime_and_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp); first,old=self.native_prepared(base,'old'); root=base/'installed'
            installer.install_product(first,root)
            (root/'af-private.json').write_bytes(b'keep')
            prepared,new=self.native_prepared(base,'new')
            def fail(source,target,**options):
                return source.apply(target,upgrade_existing=True,finalize=lambda:(_ for _ in ()).throw(RuntimeError('synthetic registration')))
            with patch('client_layout.install_with_integration',side_effect=fail),self.assertRaisesRegex(RuntimeError,'synthetic registration'):
                installer.install_product(prepared,root,upgrading=True)
            client_layout.verify_layout(root,old)
            self.assertEqual((root/'af-private.json').read_bytes(),b'keep')
            self.assertEqual(len(list((root/'review-payloads').iterdir())),2)

    def test_modified_parent_and_af_never_replace_old_runtime(self):
        for relative in ('_internal/python312.dll','AF'):
            with self.subTest(relative=relative),tempfile.TemporaryDirectory() as temp:
                base=Path(temp); old_source,old=self.prepared(base,'old'); root=base/'installed'
                installer.install_product(old_source,root)
                prepared,_=self.prepared(base,'new')
                target=prepared.root/relative if relative!='AF' else next((prepared.root/'review-payloads').glob('*/code/employee-agent/review_child.py'))
                target.write_bytes(b'tampered')
                with self.assertRaises((ValueError,RuntimeError)):
                    installer.install_product(prepared,root,upgrading=True)
                client_layout.verify_layout(root,old)

    def test_hardlink_and_extra_member_rejected(self):
        for change in ('hardlink','extra'):
            with self.subTest(change=change),tempfile.TemporaryDirectory() as temp:
                base=Path(temp); prepared,_=self.prepared(base,'new')
                payload=next((prepared.root/'review-payloads').iterdir())
                child=payload/'code/employee-agent/review_child.py'
                if change=='hardlink':os.link(child,base/'other-link')
                else:(payload/'unexpected').write_bytes(b'unknown')
                with self.assertRaises(ValueError):
                    stage_payload(payload,base/'destination',__import__('hashlib').sha256((payload/'package-manifest.json').read_bytes()).hexdigest())

    def test_native_restore_reuses_only_its_own_verified_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);prepared,record=self.native_prepared(base,'new');root=base/'installed'
            with patch('client_layout.source_record',side_effect=AssertionError('must reuse native parent bytes')), \
                 patch('review_payload.verify_payload',wraps=verify_payload) as af_verify:
                installer.install_product(prepared,root)
            af_verify.assert_not_called()
            client_layout.verify_layout(root,record)

    def test_same_length_af_edit_and_restored_mtime_cannot_install(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);first,old=self.native_prepared(base,'old');root=base/'installed'
            installer.install_product(first,root)
            prepared,_=self.native_prepared(base,'new')
            child=next((prepared.root/'review-payloads').glob('*/code/employee-agent/review_child.py'))
            info=child.stat();original=child.read_bytes()
            with self.assertRaises(PermissionError):child.write_bytes(b'X'*len(original))
            os.utime(child,ns=(info.st_atime_ns,info.st_mtime_ns))
            self.assertEqual(child.read_bytes(),original)
            installer.install_product(prepared,root,upgrading=True)
            self.assertFalse(prepared._af_handles)
            expected=json.loads((prepared.root/'review-release.json').read_text())['payload_sha256']
            verify_payload(root/'review-payloads'/expected[:16],expected)

    def test_after_native_restore_changed_replaced_linked_or_extra_files_reject(self):
        for change in ('content','replace','hardlink','extra','af','release-record'):
            with self.subTest(change=change),tempfile.TemporaryDirectory() as temp:
                base=Path(temp);prepared,_=self.native_prepared(base,'new');root=base/'installed'
                target=prepared.root/'_internal/python312.dll'
                if change=='content':target.write_bytes(b'X'*target.stat().st_size)
                elif change=='replace':
                    raw=target.read_bytes();target.unlink();target.write_bytes(raw)
                elif change=='hardlink':os.link(target,base/'link')
                elif change=='extra':(prepared.root/'_internal/extra').write_bytes(b'unknown')
                elif change=='af':
                    with self.assertRaises(PermissionError):next((prepared.root/'review-payloads').glob('*/code/employee-agent/review_child.py')).write_bytes(b'tampered')
                    continue
                else:(prepared.root/'review-release.json').write_bytes(b'{}')
                with self.assertRaises((ValueError,RuntimeError)):
                    installer.install_product(prepared,root)
                self.assertFalse((root/'agent.exe').exists())

    def test_failed_af_rename_consumes_proof_and_retry_requires_current_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);prepared,_=self.native_prepared(base,'new');root=base/'installed'
            child=next((prepared.root/'review-payloads').glob('*/code/employee-agent/review_child.py'))
            before=child.stat()
            with patch('client_layout.os.rename',side_effect=OSError('synthetic rename failure')),self.assertRaises(OSError):
                installer.install_product(prepared,root)
            self.assertFalse(prepared._af_handles)
            child.write_bytes(b'X'*before.st_size);os.utime(child,ns=(before.st_atime_ns,before.st_mtime_ns))
            with self.assertRaisesRegex(ValueError,'REVIEW_PAYLOAD_CONTENT_CHANGED'):
                installer.install_product(prepared,root)
            self.assertFalse((root/'agent.exe').exists())


if __name__=='__main__':unittest.main()
