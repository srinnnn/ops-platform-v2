"""Exercise the formal image's host-side package preflight without bundled packages."""

import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest


verify = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/verify-offline-inputs.py"))["verify"]


class OfflineInputsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.bundle = Path(tmp.name)
        self.package = self.bundle / "example.apk"
        self.package.write_bytes(b"example")
        self.lock = self.bundle / "pins"
        self.lock.write_text(f"{hashlib.sha256(b'example').hexdigest()}  example.apk\n", encoding="utf-8")

    def check(self):
        verify(self.bundle, self.lock, ("*.apk",))

    def test_valid(self):
        self.check()

    def test_tampered(self):
        self.package.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "SHA256 mismatch"):
            self.check()

    def test_unexpected(self):
        (self.bundle / "extra.apk").write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "1 extra"):
            self.check()

    def test_missing(self):
        self.package.unlink()
        with self.assertRaisesRegex(ValueError, "1 missing"):
            self.check()
