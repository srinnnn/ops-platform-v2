"""Exercise the assembled public extension in memory, without a browser profile."""
import hashlib
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile


HERE = Path(__file__).resolve().parent
PACK = runpy.run_path(str(HERE.parents[1] / "tools/package-review-extension.py"))


class PublicExtension(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data, cls.build, cls.metadata = PACK["package"]()
        with zipfile.ZipFile(io.BytesIO(cls.data)) as archive:
            cls.entries = {file: archive.read(file).decode() for file in archive.namelist()}

    def test_only_host_and_public_sdk_are_shipped(self):
        self.assertEqual(self.data, PACK["package"]()[0])
        self.assertEqual(self.metadata["sha256"], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(json.loads(self.entries["build.json"]), self.build)
        digest = hashlib.sha256()
        for name in sorted(set(self.entries) - {"build.json"}):
            digest.update(name.encode() + b"\0" + self.entries[name].encode() + b"\0")
        self.assertEqual(self.build["source_sha256"], digest.hexdigest())
        expected = {"manifest.json", "build.json", "worker.mjs",
                    "popup.html", "popup.css", "popup.mjs", "options.html", "options.css", "options.mjs"}
        sdk = PACK["SDK"]
        for name in ("index.mjs", "worker.mjs", "vault.mjs", "connection.mjs", "release.mjs", "portal.js"):
            expected.add("sdk/" + name)
            self.assertEqual(self.entries["sdk/" + name], (sdk / name).read_text(encoding="utf8"))
        self.assertEqual(set(self.entries), expected)
        for stem in ("popup", "options"):
            files = re.findall(r'(?:href|src)="([^"]+)"', self.entries[stem + ".html"])
            self.assertEqual(sorted(files), [stem + ".css", stem + ".mjs"])

    def test_only_one_installable_and_matching_build_can_ship(self):
        verify = runpy.run_path(str(HERE.parents[1] / "tools/bee-build-assets.py"))["verify"]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            metadata = root / "src/downloads/chromeRelease.json"
            metadata.parent.mkdir(parents=True)
            metadata.write_text(json.dumps(self.metadata), encoding="utf8")
            for stage in ("public", "dist"):
                output = root / stage
                package = output / self.metadata["path"][1:]
                package.parent.mkdir(parents=True)
                package.write_bytes(self.data)
                release = output / "review-extension.json"
                release.write_text(json.dumps(self.build), encoding="utf8")
                self.assertEqual(verify(root, output), self.metadata["path"])
                for name in ("setup.exe", "setup.MSI", "backup.zip", "template.xlsx", "other.crx"):
                    extra = output / name
                    extra.write_bytes(b"unexpected")
                    with self.assertRaises(ValueError):
                        verify(root, output)
                    extra.unlink()
                release.write_text(json.dumps(dict(self.build, source_sha256="0"*64)), encoding="utf8")
                with self.assertRaises(ValueError):
                    verify(root, output)
                release.write_text(json.dumps(self.build), encoding="utf8")
                package.write_bytes(self.data + b"changed")
                with self.assertRaises(ValueError):
                    verify(root, output)

    def test_unpacked_sources_cannot_diverge_from_the_download(self):
        checks = runpy.run_path(str(HERE.parents[1] / "tools/bee-build-assets.py"))
        with tempfile.TemporaryDirectory() as temp, zipfile.ZipFile(io.BytesIO(self.data)) as archive:
            host = Path(temp).resolve() / "extension"
            host.mkdir()
            for name in PACK["FILES"]:
                (host / name).write_bytes(archive.read(name))
            with patch.dict(checks["PACK"], SOURCE=host):
                checks["verify_source"](archive)
                (host / "popup.mjs").write_text("// changed", encoding="utf8")
                with self.assertRaisesRegex(ValueError, "popup.mjs"):
                    checks["verify_source"](archive)
            pin = json.loads(checks["SDK_SOURCE"].read_bytes())
            pin["files"]["worker.mjs"] = "0"*64
            changed = host.parent / "changed.json"
            changed.write_text(json.dumps(pin), encoding="utf8")
            with patch.dict(checks["verify_source"].__globals__, SDK_SOURCE=changed):
                with self.assertRaisesRegex(ValueError, "worker.mjs"):
                    checks["verify_source"](archive)

    def test_permission_expansion_and_entry_changes_fail(self):
        manifest = json.loads(self.entries["manifest.json"])
        for change in ({"optional_permissions": ["tabs"]}, {"permissions": ["alarms", "storage"]},
                       {"host_permissions": ["https://example.invalid/*"]}, {"content_scripts": []},
                       {"background": {"service_worker": "other.js"}}, {"version": "1.70000.0"}):
            with self.subTest(change=change), self.assertRaises(SystemExit):
                PACK["check_manifest"]({**manifest, **change})

    def test_installed_pages(self):
        subprocess.run(["node", "--experimental-vm-modules", HERE / "pages.mjs"],
                       input=json.dumps(self.entries).encode(), check=True, timeout=20)


if __name__ == "__main__":
    unittest.main()
