"""Locked acceptance tests for REQ-20261226-26: Columbia unified Chrome extension module (Weimob)."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_ROOT = REPO_ROOT / "frontend"
COLUMBIA_EXT_DIR = FRONTEND_ROOT / "extensions" / "columbia"
BEE_ASSETS_SCRIPT = FRONTEND_ROOT / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "biore", "tory", "burch",
)

REQUIRED_FILES = (
    COLUMBIA_EXT_DIR / "assembly.json",
    COLUMBIA_EXT_DIR / "collector.mjs",
    COLUMBIA_EXT_DIR / "weimob-reader.mjs",
    COLUMBIA_EXT_DIR / "weimob-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import collector from './collector.mjs';
import { WEIMOB_ORIGIN, SUPPORTED_LAYOUTS } from './weimob-reader.mjs';

test('Columbia collector exports SDK 0.2.0 Weimob readonly contract', () => {
  assert.equal(collector.namespace, 'columbia-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.siteOrigins, ['https://master.weimob.com/*']);
  assert.equal(WEIMOB_ORIGIN, 'https://master.weimob.com');
  for (const kind of ['coupon', 'web-tasks', 'coupon-products', 'web-detail']) {
    assert.ok(SUPPORTED_LAYOUTS.includes(kind), `missing layout ${kind}`);
  }
});
'''


class TestREQ2026122626ColumbiaExtension(unittest.TestCase):
    def test_required_files_isolation_and_assembly(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in COLUMBIA_EXT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".mjs", ".js", ".json"):
                continue
            self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")

        assembly = json.loads((COLUMBIA_EXT_DIR / "assembly.json").read_text(encoding="utf-8"))
        self.assertEqual(assembly["version"], "0.4.0")
        self.assertEqual(assembly["modules"][0]["namespace"], "columbia-review")

    def test_node_contract_and_bee_assets_verification(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node binary not available")
        probe = COLUMBIA_EXT_DIR / "_req26_acceptance.test.mjs"
        probe.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(["node", "--test", str(probe)], cwd=COLUMBIA_EXT_DIR, capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, f"Node acceptance failed:\n{proc.stdout}\n{proc.stderr}")
        finally:
            probe.unlink(missing_ok=True)

        verify_proc = subprocess.run(
            [sys.executable, str(BEE_ASSETS_SCRIPT), "--source"],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        self.assertEqual(verify_proc.returncode, 0, f"bee-build-assets failed:\n{verify_proc.stdout}\n{verify_proc.stderr}")


if __name__ == "__main__":
    unittest.main()
