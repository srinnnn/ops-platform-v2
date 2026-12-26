"""Locked acceptance tests for REQ-20261226-08: BAPE unified Chrome extension module & assembly."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_ROOT = REPO_ROOT / "frontend"
FRONTEND_APP_DIR = FRONTEND_ROOT / "frontend"
BAPE_EXT_DIR = FRONTEND_ROOT / "extensions" / "bape"
PACK_SCRIPT = FRONTEND_ROOT / "tools" / "package-review-extension.py"
BEE_ASSETS_SCRIPT = FRONTEND_ROOT / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

FORBIDDEN_MERCHANT_WRITE_PATHS = (
    "/api/storeprice/update.json",
    "/api/admin/v1/item/batch/spu/edit",
    "/api/admin/v1/item/batch/sku/edit",
    "/api/admin/v1/item/batch/import",
    "/api/admin/v1/item/batch/on-off/shelve",
)

REQUIRED_FILES = (
    BAPE_EXT_DIR / "assembly.json",
    BAPE_EXT_DIR / "collector.mjs",
    BAPE_EXT_DIR / "weisas-api.mjs",
    BAPE_EXT_DIR / "inventory.mjs",
    BAPE_EXT_DIR / "export-flow.mjs",
    BAPE_EXT_DIR / "weisas-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import collector from './collector.mjs';
import {
  AUTH_STORAGE_KEY,
  BAPE_SHOP_ID,
  BAPE_SHOP_NAME,
  WEISAS_ORIGIN,
  createWeisasClient,
  readWeisasAuthorization,
  verifyBapeIdentity,
} from './weisas-api.mjs';
import {
  collectFullInventory,
  computeInventorySha256,
  expectedExportParts,
  parseSalePriceCents,
} from './inventory.mjs';
import {
  base64ToBytes,
  bytesToBase64,
  createTransferStore,
  matchExportHistory,
} from './export-flow.mjs';

const GOLDEN_INVENTORY_SHA256 = 'c008373cbca1e2def4d0a15cfad75c5092f52b6cd9bd0fe459ab4fa53bf00720';

test('collector module exports exact SDK 0.2.0 contract for BAPE store 22', () => {
  assert.equal(collector.namespace, 'bape-price-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.equal(typeof collector.handleMessage, 'function');
  assert.equal(collector.sites.length, 1);
  assert.deepEqual(collector.sites[0].origins, ['https://weisas-admin.baozun.com/*']);
});

test('weisas-api decodes Base64 localStorage Authorization and enforces BAPE store 22 & login checks', async () => {
  assert.equal(AUTH_STORAGE_KEY, 'QXV0aG9yaXphdGlvbg==');
  const encodedVal = Buffer.from(JSON.stringify('Bearer test-token-123'), 'utf8').toString('base64');
  const storage = { getItem: (k) => (k === AUTH_STORAGE_KEY ? encodedVal : null) };
  assert.equal(readWeisasAuthorization(storage), 'Bearer test-token-123');

  const seenHeaders = [];
  const okClient = createWeisasClient({
    origin: WEISAS_ORIGIN,
    storage,
    fetchImpl: async (url, init) => {
      seenHeaders.push(init?.headers || {});
      assert.equal(init?.credentials, 'include');
      assert.equal(init?.redirect, 'error');
      if (url.endsWith('/api/admin/v1/store/detail')) {
        return new Response(JSON.stringify({ statusCode: '100010', data: { id: 22, name: 'Bape商城' } }), { status: 200 });
      }
      if (url.includes('/api/admin/v1/user/info?appId=1')) {
        return new Response(JSON.stringify({ statusCode: '100010', data: { id: 789 } }), { status: 200 });
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });
  const id = await verifyBapeIdentity(okClient);
  assert.equal(id.shopId, BAPE_SHOP_ID);
  assert.equal(id.shopName, BAPE_SHOP_NAME);
  assert.equal(id.operatorId, '789');
  assert.equal(seenHeaders[0].Authorization, 'Bearer test-token-123');

  // Wrong shop MUST throw WRONG_SHOP
  const wrongShopClient = createWeisasClient({
    origin: WEISAS_ORIGIN,
    storage,
    fetchImpl: async (url) => {
      if (url.endsWith('/api/admin/v1/store/detail')) {
        return new Response(JSON.stringify({ statusCode: '100010', data: { id: 99, name: 'OtherStore' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ statusCode: '100010', data: { id: 789 } }), { status: 200 });
    },
  });
  await assert.rejects(() => verifyBapeIdentity(wrongShopClient), (err) => err?.code === 'WRONG_SHOP');

  // statusCode 110101 MUST throw LOGIN_REQUIRED
  const expiredClient = createWeisasClient({
    origin: WEISAS_ORIGIN,
    storage,
    fetchImpl: async () => new Response(JSON.stringify({ statusCode: '110101', msg: 'expired' }), { status: 200 }),
  });
  await assert.rejects(() => verifyBapeIdentity(expiredClient), (err) => err?.code === 'LOGIN_REQUIRED');
});

test('inventory computes exact cross-layer golden SHA-256 and handles single-page 504 retry', async () => {
  assert.equal(parseSalePriceCents('1299.00'), 129900);
  assert.equal(parseSalePriceCents('899.5'), 89950);
  assert.equal(parseSalePriceCents('0'), 0);
  assert.throws(() => parseSalePriceCents('-1.00'));
  assert.throws(() => parseSalePriceCents('12.345'));
  assert.equal(expectedExportParts(0), 1);
  assert.equal(expectedExportParts(10000), 1);
  assert.equal(expectedExportParts(10001), 2);

  const hash = await computeInventorySha256(
    [['10', '0012345678901'], ['2', '0ZXSWM001151R']],
    [
      ['20', '001234567890101', '0012345678901', 129900, true],
      ['3', '0ZXSWM001151R01', '0ZXSWM001151R', 89950, false],
    ],
  );
  assert.equal(hash, GOLDEN_INVENTORY_SHA256);

  let skuAttempt = 0;
  const invToken = Buffer.from(JSON.stringify('Bearer inv-token-123'), 'utf8').toString('base64');
  const client = createWeisasClient({
    origin: WEISAS_ORIGIN,
    storage: { getItem: (k) => (k === AUTH_STORAGE_KEY ? invToken : null) },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/admin/v1/store/detail')) {
        return new Response(JSON.stringify({ statusCode: '100010', data: { id: 22, name: 'Bape商城' } }), { status: 200 });
      }
      if (url.includes('/api/admin/v1/user/info')) {
        return new Response(JSON.stringify({ statusCode: '100010', data: { id: 123 } }), { status: 200 });
      }
      if (url.endsWith('/api/admin/v1/item/list')) {
        const body = JSON.parse(init.body);
        const list = body.listStatus === '2'
          ? [{ id: 10, code: '0012345678901' }]
          : [{ id: 2, code: '0ZXSWM001151R' }];
        return new Response(JSON.stringify({
          statusCode: '100010',
          data: { list, paginator: { page: 1, pageSize: 100, totalCount: 1, totalPages: 1, hasNextPage: false } },
        }), { status: 200 });
      }
      if (url.endsWith('/api/storeprice/list.json')) {
        skuAttempt += 1;
        if (skuAttempt === 1) return new Response('Gateway Timeout', { status: 504 });
        return new Response(JSON.stringify({
          statusCode: '100010',
          data: {
            list: [
              { skuId: 20, skuCode: '001234567890101', itemCode: '0012345678901', storeSalePrice: '1299.00', skuStatus: 1 },
              { skuId: 3, skuCode: '0ZXSWM001151R01', itemCode: '0ZXSWM001151R', storeSalePrice: '899.50', skuStatus: 0 },
            ],
            paginator: { page: 1, pageSize: 500, totalCount: 2, totalPages: 1, hasNextPage: false },
          },
        }), { status: 200 });
      }
      if (url.endsWith('/api/admin/v1/file/export/page/list')) {
        return new Response(JSON.stringify({
          statusCode: '100010',
          data: {
            list: [{ id: 88, storeId: 22, userId: 123, eventType: 102, createTime: '2026-12-26 09:00:00' }],
            paginator: { page: 1, pageSize: 10, totalCount: 1, totalPages: 1, hasNextPage: false },
          },
        }), { status: 200 });
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  const inv = await collectFullInventory(client, {});
  assert.equal(inv.operatorId, '123');
  assert.equal(inv.expectedProducts, 2);
  assert.equal(inv.expectedSkus, 2);
  assert.equal(inv.inventorySha256, GOLDEN_INVENTORY_SHA256);
  assert.deepEqual(inv.baselineIds, ['88']);
  assert.equal(skuAttempt, 2);
});

test('export-flow enforces operator/store/baseline isolation, AMBIGUOUS protection (L-001), and chunked ZIP transfer', async () => {
  const baseMs = Date.parse('2026-12-26T10:00:00+08:00');
  const records = [
    // Baseline record: ignored
    { id: 88, storeId: 22, userId: 123, eventType: 102, eventStatus: 3, fileResult: true, queryContent: '{"type":2,"storeId":22}', createTime: '2026-12-26 10:00:05' },
    // Other operator record: ignored
    { id: 99, storeId: 22, userId: 456, eventType: 102, eventStatus: 3, fileResult: true, queryContent: '{"type":2,"storeId":22}', createTime: '2026-12-26 10:00:10' },
    // Matching target record
    { id: 101, storeId: 22, userId: 123, eventType: 102, eventStatus: 3, fileResult: true, fileName: 'catalog.zip', queryContent: '{"type":2,"storeId":22}', createTime: '2026-12-26 10:00:12' },
  ];
  const matched = matchExportHistory(records, { operatorId: '123', baselineIds: ['88'], submittedAfterMs: baseMs });
  assert.equal(matched.state, 'COMPLETE');
  assert.equal(String(matched.record.id), '101');

  // Two matching non-baseline records for same operator -> AMBIGUOUS (never blindly pick first)
  const dup = matchExportHistory(
    [...records, { id: 102, storeId: 22, userId: 123, eventType: 102, eventStatus: 3, fileResult: true, queryContent: '{"type":2,"storeId":22}', createTime: '2026-12-26 10:00:15' }],
    { operatorId: '123', baselineIds: ['88'], submittedAfterMs: baseMs },
  );
  assert.equal(dup.state, 'AMBIGUOUS');

  // Chunked ZIP transfer validates PK magic & round-trips bytes
  const store = createTransferStore({ chunkSize: 16, maxBytes: 1024 });
  await assert.rejects(() => store.put(new Uint8Array(30)), /INVALID|ZIP/i);
  const fakeZip = new Uint8Array(40);
  fakeZip[0] = 0x50; fakeZip[1] = 0x4b; fakeZip[2] = 0x03; fakeZip[3] = 0x04;
  for (let i = 4; i < fakeZip.length; i++) fakeZip[i] = i;
  const handle = await store.put(fakeZip);
  assert.equal(handle.size, 40);
  assert.equal(handle.totalChunks, 3);
  const parts = [];
  for (let i = 0; i < handle.totalChunks; i++) {
    const chunk = store.readChunk(handle.transferId, i);
    parts.push(base64ToBytes(chunk.dataBase64));
  }
  const merged = new Uint8Array(40);
  let off = 0;
  for (const p of parts) { merged.set(p, off); off += p.length; }
  assert.equal(bytesToBase64(merged), bytesToBase64(fakeZip));
  store.release(handle.transferId);
  assert.throws(() => store.readChunk(handle.transferId, 0));
});
'''


class TestREQ2026122608BapeExtension(unittest.TestCase):
    def test_required_files_isolation_and_no_write_endpoints(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing BAPE extension file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )
            for forbidden in FORBIDDEN_MERCHANT_WRITE_PATHS:
                self.assertNotIn(forbidden, text, f"Forbidden merchant write endpoint {forbidden} found in {path.name}")

    def test_locked_node_acceptance_suite(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node is required to verify BAPE extension module")
        temp_test = BAPE_EXT_DIR / ".acceptance_req_20261226_08.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(BAPE_EXT_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(f"Locked REQ-20261226-08 Node tests failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

    def test_packaged_unified_extension_zip_and_manifest(self) -> None:
        manifest_cfg = BAPE_EXT_DIR / "assembly.json"
        for cmd in (
            [sys.executable, str(PACK_SCRIPT), "--modules", str(manifest_cfg), "--check"],
            [sys.executable, str(BEE_ASSETS_SCRIPT), "--source"],
        ):
            proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True, encoding="utf-8", errors="replace")
            if proc.returncode != 0:
                self.fail(f"Packaging check {cmd} failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

        assets_dir = FRONTEND_APP_DIR / "public" / "assets" / "review-extension"
        zips = sorted(assets_dir.glob("*.zip"))
        self.assertEqual(len(zips), 1, f"Expected exactly 1 unified Chrome extension ZIP, found: {zips}")
        release = json.loads((FRONTEND_APP_DIR / "public" / "review-extension.json").read_text(encoding="utf-8"))
        pin = json.loads((FRONTEND_APP_DIR / "src" / "downloads" / "chromeRelease.json").read_text(encoding="utf-8"))
        self.assertEqual(release.get("namespaces"), ["bape-price-review"])
        self.assertEqual(pin["sha256"], hashlib.sha256(zips[0].read_bytes()).hexdigest())
        with zipfile.ZipFile(zips[0]) as zf:
            names = set(zf.namelist())
            self.assertIn("modules/bape-price-review/collector.mjs", names)
            self.assertIn("modules/bape-price-review/weisas-api.mjs", names)
            self.assertIn("modules/bape-price-review/inventory.mjs", names)
            self.assertIn("modules/bape-price-review/export-flow.mjs", names)
            self.assertIn("modules/bape-price-review/weisas-content.js", names)
            manifest = json.loads(zf.read("manifest.json"))
            self.assertEqual(manifest["permissions"], ["alarms"])
            self.assertEqual(
                sorted(manifest.get("optional_host_permissions", [])),
                ["https://weisas-admin.baozun.com/*"],
            )


if __name__ == "__main__":
    unittest.main()
