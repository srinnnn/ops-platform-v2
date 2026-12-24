"""Release integrity tests use synthetic files and an optional fixed release package."""

from hashlib import file_digest, sha256
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

from p4 import bape_release


class ReleaseIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.release = Path(self.directory.name).resolve()
        files = {
            "bape_launch/__init__.py": b"# synthetic application\n",
            "runtime/python/python.exe": b"synthetic runtime",
            "vendor/dependency.py": b"# synthetic dependency\n",
        }
        entries = []
        for name, content in files.items():
            path = self.release / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            entries.append({"path": name, "bytes": len(content), "sha256": sha256(content).hexdigest()})
        raw = json.dumps({"files": entries}).encode()
        (self.release / "package-manifest.json").write_bytes(raw)
        self.digest = sha256(raw).hexdigest()
        for guard in (patch.dict(bape_release.MANIFESTS, {self.digest: "SYSTEM_CHROME"}),
                      patch.object(bape_release, "SITE_CATALOG_MANIFESTS", {self.digest})):
            guard.start()
            self.addCleanup(guard.stop)

    def test_complete_site_release_requires_site_catalog(self):
        self.assertEqual(bape_release.verify_release(self.release), ("SYSTEM_CHROME", True))

    def test_runtime_only_preserves_site_catalog_requirement(self):
        self.assertEqual(bape_release.verify_release(self.release, runtime_only=True), ("SYSTEM_CHROME", True))

    def test_same_length_source_tampering_is_rejected(self):
        path = self.release / "bape_launch/__init__.py"
        path.write_bytes(b"!" + path.read_bytes()[1:])
        with self.assertRaisesRegex(ValueError, "BAPE_INVALID_RELEASE_DIGEST"):
            bape_release.verify_release(self.release)

    def test_missing_application_member_is_rejected(self):
        (self.release / "bape_launch/__init__.py").unlink()
        with self.assertRaisesRegex(ValueError, "BAPE_INVALID_RELEASE_MEMBER"):
            bape_release.verify_release(self.release)

    def test_unlisted_files_anywhere_in_release_are_rejected(self):
        for name in ("extra.py", "bape_launch/extra.py", "vendor/extra.py"):
            with self.subTest(name=name):
                path = self.release / name
                path.write_bytes(b"# undeclared")
                try:
                    with self.assertRaisesRegex(ValueError, "BAPE_UNLISTED_RELEASE_MEMBER"):
                        bape_release.verify_release(self.release)
                finally:
                    path.unlink()

    def test_changed_manifest_cannot_self_authorize(self):
        path = self.release / "package-manifest.json"
        path.write_bytes(path.read_bytes() + b" ")
        with self.assertRaisesRegex(ValueError, "BAPE_UNRECOGNIZED_V24_PACKAGE"):
            bape_release.verify_release(self.release)

    def test_runtime_tampering_is_rejected_by_runtime_only_check(self):
        (self.release / "vendor/dependency.py").write_bytes(b"modified")
        with self.assertRaisesRegex(ValueError, "BAPE_INVALID_RELEASE_MEMBER"):
            bape_release.verify_release(self.release, runtime_only=True)

    def test_legacy_release_keeps_original_catalog_requirement(self):
        with patch.object(bape_release, "SITE_CATALOG_MANIFESTS", set()):
            self.assertEqual(bape_release.verify_release(self.release), ("SYSTEM_CHROME", False))


class CurrentAccountPackageTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("P4_TEST_CURRENT_ACCOUNT_PACKAGE"), "provide the fixed current-account ZIP")
    def test_fixed_package_loads_and_rejects_tampered_or_incomplete_tree(self):
        package = Path(os.environ["P4_TEST_CURRENT_ACCOUNT_PACKAGE"])
        with package.open("rb") as stream:
            self.assertEqual(file_digest(stream, "sha256").hexdigest(),
                             "26fff65a2e88da4a984c1afc34a14e21a0caeb76bb06ec1e9c4c99fb67099435")
        with tempfile.TemporaryDirectory() as directory, ZipFile(package) as archive:
            raw = archive.read("package-manifest.json")
            self.assertEqual(sha256(raw).hexdigest(), bape_release.CURRENT_ACCOUNT_MANIFEST_SHA256)
            archive.extractall(directory)
            release = Path(directory).resolve()
            self.assertEqual(bape_release.verify_release(release), ("SYSTEM_CHROME", True))
            self.assertEqual(bape_release.verify_release(release, runtime_only=True), ("SYSTEM_CHROME", True))
            path = release / "bape_launch/catalog_export_browser.py"
            original = path.read_bytes()
            path.write_bytes(b"!" + original[1:])
            with self.assertRaisesRegex(ValueError, "BAPE_INVALID_RELEASE_DIGEST"):
                bape_release.verify_release(release)
            path.unlink()
            with self.assertRaisesRegex(ValueError, "BAPE_INVALID_RELEASE_MEMBER"):
                bape_release.verify_release(release)
            path.write_bytes(original)
            (release / "unexpected.py").write_bytes(b"# unlisted")
            with self.assertRaisesRegex(ValueError, "BAPE_UNLISTED_RELEASE_MEMBER"):
                bape_release.verify_release(release)


if __name__ == "__main__":
    unittest.main()
