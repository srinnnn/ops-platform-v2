"""Locked acceptance tests for REQ-20261226-23: Biore unified Chrome extension module (QN + OMS)."""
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
BIORE_EXT_DIR = FRONTEND_ROOT / "extensions" / "biore"
BEE_ASSETS_SCRIPT = FRONTEND_ROOT / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "columbia", "tory", "burch",
)

REQUIRED_FILES = (
    BIORE_EXT_DIR / "assembly.json",
    BIORE_EXT_DIR / "collector.mjs",
    BIORE_EXT_DIR / "qn-api.mjs",
    BIORE_EXT_DIR / "oms-api.mjs",
    BIORE_EXT_DIR / "qn-content.js",
    BIORE_EXT_DIR / "oms-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import collector from './collector.mjs';
import { QN_ORIGIN, QN_EXPECTED_SHOP, verifyQnShop } from './qn-api.mjs';
import { OMS_ORIGIN, OMS_EXPECTED_SHOP, OMS_ALLOWED_PATHS, verifyOmsShop } from './oms-api.mjs';

test('Biore collector exports SDK 0.2.0 dual-channel contract', () => {
  assert.equal(collector.namespace, 'biore-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.siteOrigins, ['https://qn.taobao.com/*', 'https://oms4.baozun.com/*']);
});

test('QN and OMS readonly guards enforce exact shop identity and allowlist', () => {
  assert.equal(QN_ORIGIN, 'https://qn.taobao.com');
  assert.equal(QN_EXPECTED_SHOP, '碧柔官方旗舰店');
  assert.equal(verifyQnShop(QN_EXPECTED_SHOP), true);
  assert.throws(() => verifyQnShop('其他店铺'), err => err && err.code === 'WRONG_SHOP');

  assert.equal(OMS_ORIGIN, 'https://oms4.baozun.com');
  assert.equal(OMS_EXPECTED_SHOP, '碧柔天猫官方旗舰店（新）');
  assert.deepEqual([...OMS_ALLOWED_PATHS].sort(), ['searchSingleSpInfo', 'searchSpInfoList']);
  assert.equal(verifyOmsShop(OMS_EXPECTED_SHOP), true);
  assert.throws(() => verifyOmsShop('未知店铺'), err => err && err.code === 'WRONG_SHOP');
});
'''


class TestREQ2026122623BioreExtension(unittest.TestCase):
    def test_required_files_isolation_and_assembly(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in BIORE_EXT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".mjs", ".js", ".json"):
                continue
            self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")

        assembly = json.loads((BIORE_EXT_DIR / "assembly.json").read_text(encoding="utf-8"))
        self.assertEqual(assembly["version"], "0.4.0")
        self.assertEqual(assembly["modules"][0]["namespace"], "biore-review")

    def test_node_contract_and_bee_assets_verification(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node binary not available")
        probe = BIORE_EXT_DIR / "_req23_acceptance.test.mjs"
        probe.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(["node", "--test", str(probe)], cwd=BIORE_EXT_DIR, capture_output=True, text=True)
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
