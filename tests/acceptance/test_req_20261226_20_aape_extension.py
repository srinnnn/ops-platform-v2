"""Locked acceptance tests for REQ-20261226-20: AAPE unified Chrome extension module & assembly."""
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
AAPE_EXT_DIR = FRONTEND_ROOT / "extensions" / "aape"
BEE_ASSETS_SCRIPT = FRONTEND_ROOT / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)

FORBIDDEN_MERCHANT_WRITE_PATHS = (
    "/api/storeprice/update.json",
    "/api/admin/v1/item/batch/spu/edit",
    "/api/admin/v1/item/batch/sku/edit",
    "/api/admin/v1/item/batch/import",
    "/api/admin/v1/item/batch/on-off/shelve",
)

REQUIRED_FILES = (
    AAPE_EXT_DIR / "assembly.json",
    AAPE_EXT_DIR / "collector.mjs",
    AAPE_EXT_DIR / "weisas-api.mjs",
    AAPE_EXT_DIR / "inventory.mjs",
    AAPE_EXT_DIR / "export-flow.mjs",
    AAPE_EXT_DIR / "weisas-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import collector from './collector.mjs';
import { WEISAS_ORIGIN, verifyAapeIdentity, createWeisasClient } from './weisas-api.mjs';
import { computeInventorySha256 } from './inventory.mjs';

test('AAPE collector exports SDK 0.2.0 contract', () => {
  assert.equal(collector.namespace, 'aape-price-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.siteOrigins, ['https://weisas-admin.baozun.com/*']);
});

test('verifyAapeIdentity enforces configured expectedShopId and rejects wrong shop', async () => {
  const mkClient = (shopId, shopName, userId = '7001') => ({
    async getStoreDetail() { return { id: shopId, name: shopName }; },
    async getUserInfo() { return { id: userId }; },
  });
  const ok = await verifyAapeIdentity(mkClient('35', 'Aape商城'), { expectedShopId: '35', expectedStoreName: 'Aape商城' });
  assert.equal(ok.shopId, '35');
  assert.equal(ok.operatorId, '7001');

  await assert.rejects(
    () => verifyAapeIdentity(mkClient('99', 'Other商城'), { expectedShopId: '35' }),
    err => err && err.code === 'WRONG_SHOP',
  );
  await assert.rejects(
    () => verifyAapeIdentity(mkClient('35', 'Aape商城', '7002'), { expectedShopId: '35', expectedOperatorId: '7001' }),
    err => err && err.code === 'OPERATOR_CHANGED',
  );
  await assert.rejects(
    () => verifyAapeIdentity(mkClient('35', 'Aape商城'), { expectedShopId: '' }),
    err => err && err.code === 'WRONG_SHOP',
  );
});

test('createWeisasClient rejects non-weisas origin', () => {
  assert.throws(() => createWeisasClient({ fetchImpl: async () => ({}), origin: 'https://evil.example' }));
  assert.equal(WEISAS_ORIGIN, 'https://weisas-admin.baozun.com');
  const digest = computeInventorySha256([{ product_code: 'AAP001', sku_code: 'AAP00101', sale_price_cents: 10000 }]);
  assert.match(digest, /^[a-f0-9]{64}$/);
});
'''


class TestREQ2026122620AapeExtension(unittest.TestCase):
    def test_required_files_isolation_and_readonly_boundary(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in AAPE_EXT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".mjs", ".js", ".json"):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertEqual(token_re.findall(text), [], f"Cross-brand token in {path}")
            for forbidden in FORBIDDEN_MERCHANT_WRITE_PATHS:
                self.assertNotIn(forbidden, text, f"Forbidden write API {forbidden} in {path}")

        assembly = json.loads((AAPE_EXT_DIR / "assembly.json").read_text(encoding="utf-8"))
        self.assertEqual(assembly["version"], "0.4.0")
        self.assertEqual(assembly["modules"][0]["namespace"], "aape-price-review")

    def test_node_contract_and_bee_assets_verification(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node binary not available")
        probe = AAPE_EXT_DIR / "_req20_acceptance.test.mjs"
        probe.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(["node", "--test", str(probe)], cwd=AAPE_EXT_DIR, capture_output=True, text=True)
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
