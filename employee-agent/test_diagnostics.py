import tempfile
import unittest
from pathlib import Path
from diagnostics import check_static, REQUIRED_DEPENDENCIES, SCHEMA_PATH


class DiagnosticTests(unittest.TestCase):
    def test_pinned_schema_and_dependencies(self):
        check_static(version=lambda name: REQUIRED_DEPENDENCIES[name])

    def test_tampered_schema_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "schema.json"
            path.write_bytes(SCHEMA_PATH.read_bytes() + b" ")
            with self.assertRaisesRegex(RuntimeError, "SCHEMA_INTEGRITY_FAILED"):
                check_static(path, lambda name: REQUIRED_DEPENDENCIES[name])

    def test_wrong_dependency_version_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "DEPENDENCY_VERSION_MISMATCH"):
            check_static(version=lambda _: "0.0.0")
