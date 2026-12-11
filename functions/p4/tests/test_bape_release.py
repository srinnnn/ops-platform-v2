"""Release integrity tests use synthetic files and an optional fixed release package."""

from hashlib import file_digest, sha256
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import warnings
from zipfile import ZipFile, ZipInfo

from p4 import bape_release


def delivery_module(filename):
    path = Path(__file__).resolve().parents[2] / "delivery/p4" / filename
    spec = importlib.util.spec_from_file_location(filename.removesuffix(".py").replace("-", "_"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


toolkit = delivery_module("prepare-bape-toolkit.py")
desktop = delivery_module("package-pilot-desktop.py")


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


class RuntimeDeliveryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.members = {"runtime/python/python.exe": b"synthetic runtime", "vendor/dependency.py": b"dependency"}
        self.raw = json.dumps({"files": [
            {"path": name, "bytes": len(data), "sha256": sha256(data).hexdigest()}
            for name, data in self.members.items()
        ]}).encode()
        self.digest = sha256(self.raw).hexdigest()

    def source_files(self, selected):
        values = {"SIT_MANIFEST_SHA256": "0" * 64, "CURRENT_ACCOUNT_MANIFEST_SHA256": "1" * 64}
        if selected:
            values[selected] = self.digest
        return {"p4/bape_release.py": "\n".join(f'{name} = "{value}"' for name, value in values.items()).encode()}

    def package(self, members=None, extra=(), raw=None, linked=None):
        package = self.root / "runtime.zip"
        with ZipFile(package, "w") as archive:
            archive.writestr("package-manifest.json", self.raw if raw is None else raw)
            for name, data in (self.members if members is None else members).items():
                info = ZipInfo(name)
                info.create_system = 3
                info.external_attr = ((stat.S_IFLNK if name == linked else stat.S_IFREG) | 0o644) << 16
                archive.writestr(info, data)
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", UserWarning)
                for name in extra:
                    archive.writestr(name, b"undeclared")
        return package

    def test_old_and_current_manifests_select_pinned_committed_source(self):
        package = self.package()
        for selected in ("SIT_MANIFEST_SHA256", "CURRENT_ACCOUNT_MANIFEST_SHA256"):
            with self.subTest(selected=selected):
                files = self.source_files(selected)
                desktop.add_v24_runtime(files, package)
                for name, data in self.members.items():
                    self.assertEqual(files["v24-runtime/" + name], data)
                self.assertEqual(files["v24-runtime/package-manifest.json"], self.raw)

    def test_unknown_manifest_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "P4_V24_SIT_MANIFEST_MISMATCH"):
            desktop.add_v24_runtime(self.source_files(None), self.package())

    def test_manifest_edit_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "P4_V24_SIT_MANIFEST_MISMATCH"):
            desktop.add_v24_runtime(self.source_files("CURRENT_ACCOUNT_MANIFEST_SHA256"),
                                    self.package(raw=self.raw + b" "))

    def test_same_length_runtime_tampering_is_rejected(self):
        members = {**self.members, "vendor/dependency.py": b"!ependency"}
        with self.assertRaisesRegex(ValueError, "P4_V24_RUNTIME_DIGEST_MISMATCH"):
            desktop.add_v24_runtime(self.source_files("CURRENT_ACCOUNT_MANIFEST_SHA256"), self.package(members))

    def test_missing_runtime_member_is_rejected(self):
        members = {name: data for name, data in self.members.items() if name != "runtime/python/python.exe"}
        with self.assertRaisesRegex(ValueError, "P4_V24_RUNTIME_MEMBER_MISMATCH"):
            desktop.add_v24_runtime(self.source_files("CURRENT_ACCOUNT_MANIFEST_SHA256"), self.package(members))

    def test_extra_duplicate_and_directory_members_are_rejected(self):
        for name in ("vendor/extra.py", "vendor/dependency.py", "runtime/python/", "vendor/../escape.py"):
            with self.subTest(name=name):
                with self.assertRaisesRegex(ValueError, "P4_V24_RUNTIME_MEMBER_MISMATCH"):
                    desktop.add_v24_runtime(self.source_files("CURRENT_ACCOUNT_MANIFEST_SHA256"),
                                            self.package(extra=(name,)))

    def test_linked_runtime_member_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "P4_V24_RUNTIME_MEMBER_MISMATCH"):
            desktop.add_v24_runtime(self.source_files("CURRENT_ACCOUNT_MANIFEST_SHA256"),
                                    self.package(linked="vendor/dependency.py"))

    def test_prepare_rejects_unrecognized_zip_without_output(self):
        output = self.root / "prepared"
        with self.assertRaisesRegex(ValueError, "BAPE_V24_PACKAGE_HASH_MISMATCH"):
            toolkit.prepare(self.package(), "synthetic-brand", output)
        self.assertFalse(output.exists())

    def test_prepare_rejects_invalid_brand_without_output(self):
        output = self.root / "prepared"
        with self.assertRaisesRegex(ValueError, "INVALID_BAPE_BRAND_ID"):
            toolkit.prepare(self.package(), "../other-brand", output)
        self.assertFalse(output.exists())

    @unittest.skipUnless(os.environ.get("P4_TEST_CURRENT_ACCOUNT_PACKAGE"), "provide the fixed current-account ZIP")
    def test_current_package_prepares_real_catalog_and_embedded_runtime(self):
        package = Path(os.environ["P4_TEST_CURRENT_ACCOUNT_PACKAGE"])
        output = self.root / "prepared"
        toolkit.prepare(package, "synthetic-brand", output)
        catalog = json.loads((output / "catalog.json").read_text())
        self.assertEqual(catalog, {"brand_id": "synthetic-brand", "application_id": "p4-bape-price-verification",
                                  "items": [{"id": "bape-v24", "version": "bape-lite-current-account-20261208",
                                             "size": 62345273, "sha256": toolkit.SHA256}]})
        copied = output / (toolkit.SHA256 + ".zip")
        self.assertEqual(toolkit.digest(copied), "26fff65a2e88da4a984c1afc34a14e21a0caeb76bb06ec1e9c4c99fb67099435")
        for line in (output / "SHA256SUMS").read_text().splitlines():
            expected, name = line.split()
            self.assertEqual(toolkit.digest(output / name), expected)
        before = (output / "catalog.json").read_bytes()
        with self.assertRaises(FileExistsError):
            toolkit.prepare(package, "synthetic-brand", output)
        self.assertEqual((output / "catalog.json").read_bytes(), before)
        release_source = Path(bape_release.__file__).read_bytes()
        files = {"p4/bape_release.py": release_source}
        desktop.add_v24_runtime(files, copied)
        with ZipFile(package) as archive:
            manifest = json.loads(archive.read("package-manifest.json"))
            expected_paths = {"v24-runtime/" + entry["path"] for entry in manifest["files"]
                              if entry["path"].startswith(("runtime/python/", "vendor/"))}
            self.assertEqual({name for name in files if name.startswith("v24-runtime/")},
                             expected_paths | {"v24-runtime/package-manifest.json"})
            for entry in manifest["files"]:
                if "v24-runtime/" + entry["path"] in expected_paths:
                    data = files["v24-runtime/" + entry["path"]]
                    self.assertEqual(len(data), entry["bytes"])
                    self.assertEqual(sha256(data).hexdigest(), entry["sha256"])


if __name__ == "__main__":
    unittest.main()
