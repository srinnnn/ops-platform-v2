import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('verify_client',Path(__file__).with_name('verify-employee-client.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)


class ClientArtifactTests(unittest.TestCase):
    def test_missing_is_explicit_and_required_build_rejects_it(self):
        with tempfile.TemporaryDirectory() as temp:
            self.assertIsNone(module.verify(temp))
            with self.assertRaises(ValueError):module.verify(temp,True)

    def test_exact_bytes_and_path_are_required(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);folder=root/'assets/employee-client/0.3.0';folder.mkdir(parents=True)
            body=b'synthetic-installer';digest=hashlib.sha256(body).hexdigest()
            filename='OpsEmployeeAgentSetup-0.3.0-'+digest[:12]+'.exe';target=folder/filename;target.write_bytes(body)
            data=dict(version='0.3.0',platform='windows-x64',mode='NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE',signed=False,source_commit='a'*40,installer_path='/assets/employee-client/0.3.0/'+filename,installer_sha256=digest,installer_bytes=len(body))
            manifest=folder/'manifest.json'
            def save(value):manifest.write_text(json.dumps(value),encoding='utf8')
            save(data);self.assertEqual(module.verify(root,True),data)
            for delta in ({'installer_path':'https://evil.invalid/setup.exe'},{'source_commit':'bad'},{'installer_sha256':'bad'},{'installer_bytes':True},{'installer_bytes':60_000_000},{'installer_bytes':60_000_001},{'version':'0.2.0'},{'mode':'SIT_BASE_CONNECTION_CANDIDATE'},{'signed':True},{'mode':'SIMULATION_ONLY'},{'extra':True}):
                save(dict(data,**delta))
                with self.assertRaises((ValueError,TypeError)):module.verify(root,True)
            save(data);target.write_bytes(b'wrong-binary')
            with self.assertRaises(ValueError):module.verify(root,True)
            target.write_bytes(body);(folder/'unexpected.exe').write_bytes(b'old')
            with self.assertRaises(ValueError):module.verify(root,True)


if __name__=='__main__':unittest.main()
