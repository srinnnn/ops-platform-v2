"""The public P1 root is required, and an application cannot take its place."""

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import check_boundaries as checks


class DataBoundaryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        substitution = patch.object(checks, "ROOT", root)
        substitution.start()
        self.addCleanup(substitution.stop)
        self.functions = root / "functions"
        for roots in checks.DOMAIN_ROOTS.values():
            for name in roots:
                (self.functions / name).mkdir(parents=True)

    def test_require_shared_implementation(self):
        (self.functions / "p1_platform").rmdir()
        with self.assertRaisesRegex(ValueError, "missing implementation root"):
            checks.check_domain_imports()

    def test_reject_returned_daily_roots(self):
        for name in ("sample-daily-report后端", "sample-daily-report前端", "p1_sample_daily"):
            with self.subTest(name=name):
                folder = self.functions / name
                folder.mkdir()
                with self.assertRaisesRegex(ValueError, "application checkout"):
                    checks.check_domain_imports()
                folder.rmdir()

    def test_cross_domain_and_removed_imports(self):
        path = self.functions / "p1_platform" / "jobs.py"
        path.write_text("from p1_platform import Actor", encoding="utf-8")
        self.assertEqual(checks.check_domain_imports(), 1)
        for source in ("from sample_daily_report.jobs import run", "import p1_sample_daily", "import p3"):
            with self.subTest(source=source):
                path.write_text(source, encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "imports"):
                    checks.check_domain_imports()
        path.unlink()
        (self.functions / "p4/sit_container.py").write_text("import p1_platform.gateway", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "imports"):
            checks.check_domain_imports()
