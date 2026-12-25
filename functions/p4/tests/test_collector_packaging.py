"""Verify the exact files shipped by the standalone coordinator."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class TestCollectorPackaging(unittest.TestCase):
    def test_standalone_sources_are_complete_without_a_business_bundle(self):
        expected = {"p4/__init__.py", "p4/cli.py", "p4/platform.py", "p4/core_files.py",
                    "p4/file_archive.py", "functions_listener.py",
                    "delivery/p4/container-entrypoint.sh", "delivery/p4/runtime/SHA256SUMS"}
        context = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        self.assertEqual(context[0], "**")
        self.assertEqual(set(context[1:]), {"!" + path for path in expected} |
                         {"!p4/", "!delivery/", "!delivery/p4/", "!delivery/p4/runtime/"})
        image = (ROOT / "Dockerfile").read_text(encoding="utf-8")
        sources = {item for line in image.splitlines()
                   if line.startswith("COPY ") and not line.startswith("COPY --from=")
                   for item in line.split()[1:-1]}
        self.assertEqual(sources, expected)
        self.assertFalse((ROOT / "Dockerfile.integration").exists())
        with tempfile.TemporaryDirectory() as tmp:
            for path in expected:
                dest = Path(tmp) / path
                dest.parent.mkdir(exist_ok=True, parents=True)
                shutil.copyfile(ROOT / path, dest)
            code = """
import importlib.util
import sys
sys.path.insert(0, sys.argv[1])
import functions_listener
from p4 import cli, platform
assert not platform.TOOLS
assert importlib.util.find_spec("p4.tools") is None
assert callable(functions_listener.compose_listener)
app = platform.create_app("http://127.0.0.1:9", sys.argv[1], {})
try:
    functions_listener.compose_listener(app)
    assert {(r.path, method) for r in app.routes if r.path.startswith("/api/")
            for method in r.methods} == {
        ("/api/p4/v1/tasks", "POST"),
        ("/api/p4/v1/tasks/{tid}", "GET"),
        ("/api/p4/v1/tasks/{tid}/dispatch", "POST"),
    }
finally:
    app.state.store.db.close()
"""
            subprocess.run([sys.executable, "-I", "-B", "-c", code, tmp], cwd=tmp, check=True)

    def test_checkout_does_not_expose_legacy_services(self):
        for module in ("pilot", "brand_review", "web_review", "sit_container", "tools"):
            with self.subTest(module=module):
                self.assertFalse((ROOT / "p4" / f"{module}.py").exists())
                self.assertFalse((ROOT / "p4" / module).exists())

    def test_formal_image_pins_musl_node_and_offline_smoke(self):
        content = (ROOT / 'Dockerfile').read_text(encoding='utf-8')
        self.assertRegex(content, r'FROM node:24-alpine3\.22@sha256:[a-f0-9]{64} AS review-node')
        self.assertIn('libstdc++.so.6*', content)
        self.assertIn('libgcc_s.so.1', content)
        self.assertIn('RUN --network=none PYTHONPATH=/app', content)
        self.assertIn('FROM p4-runtime AS p4-only', content)
        self.assertNotIn('FROM p4-runtime AS sit-pilots', content)
        self.assertIn('pdfium.PdfDocument.new()', content)
        self.assertIn('pdfplumber.open(buffer)', content)
        self.assertIn('p4.tools', content)


if __name__ == '__main__':
    unittest.main()
