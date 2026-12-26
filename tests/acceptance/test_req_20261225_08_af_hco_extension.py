"""Locked acceptance tests for REQ-20261225-08: unified Chrome extension AF/HCO Pioneer module."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
EXT_DIR = REPO_ROOT / "frontend" / "extensions" / "af-hco"
ASSEMBLY_MANIFEST = EXT_DIR / "assembly.json"
PACK_SCRIPT = REPO_ROOT / "frontend" / "tools" / "package-review-extension.py"
BEE_ASSETS_SCRIPT = REPO_ROOT / "frontend" / "tools" / "bee-build-assets.py"
FRONTEND_APP_DIR = REPO_ROOT / "frontend" / "frontend"

OTHER_BRAND_TOKENS = (
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import collector from './collector.mjs';
import { resolveScheduledClose } from './deadline.mjs';
import { collectReview } from './review.mjs';

test('resolveScheduledClose handles all real Pioneer deadline and ID scenarios', () => {
  // 1) Normal promotion without timingEndTime
  const r1 = resolveScheduledClose(
    {
      bizId: 'P34816',
      cusServiceId: 'P34816',
      beginTime: '2026-12-25 00:00:00 +0800',
      endTime: '2027-01-17 23:59:59 +0800',
    },
    {
      bizId: 'P34816',
      cusServiceId: 'P34816',
      beginTime: '2026-12-25 00:00:00',
      endTime: '2027-01-17 23:59:59',
    },
  );
  assert.equal(r1.deadline_status, 'ORIGINAL');
  assert.equal(r1.effective_end, '2027-01-17 23:59:59');
  assert.equal(r1.timing_end, null);

  // 2) Confirmed scheduled close matching real Pioneer P34408/P34410 shape (detail timingEndTime has +0800!)
  const r2 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
  );
  assert.equal(r2.deadline_status, 'SCHEDULED_CLOSE_CONFIRMED');
  assert.equal(r2.effective_end, '2026-12-22 23:59:59');
  assert.equal(r2.original_end, '2026-12-24 23:59:59');
  assert.equal(r2.timing_end, '2026-12-22 23:59:59');

  // 3) Single-side timingEndTime (list has it, detail missing) -> MUST be UNCONFIRMED
  const r3 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
    },
  );
  assert.equal(r3.deadline_status, 'UNCONFIRMED');

  // 4) Conflicting timingEndTime between list and detail -> MUST be UNCONFIRMED
  const r4 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
      timingEndTime: '2026-12-23 23:59:59 +0800',
    },
  );
  assert.equal(r4.deadline_status, 'UNCONFIRMED');

  // 5) Different list vs detail endTime WITHOUT timingEndTime -> NEVER infer scheduled close!
  const r5 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-22 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
    },
  );
  assert.equal(r5.deadline_status, 'UNCONFIRMED');

  // 6) cusServiceId !== bizId -> attribution ambiguous -> UNCONFIRMED
  const r6 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P99999',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P99999',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
      timingEndTime: '2026-12-22 23:59:59 +0800',
    },
  );
  assert.equal(r6.deadline_status, 'UNCONFIRMED');

  // 7) Out-of-bounds timingEndTime (later than endTime or earlier than beginTime) -> UNCONFIRMED
  const r7 = resolveScheduledClose(
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-25 23:59:59 +0800',
    },
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00',
      endTime: '2026-12-24 23:59:59',
      timingEndTime: '2026-12-25 23:59:59 +0800',
    },
  );
  assert.equal(r7.deadline_status, 'UNCONFIRMED');
});

test('collector module contract and strict allowlist validation', async () => {
  assert.equal(collector.namespace, 'af-hco-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.equal(typeof collector.handleMessage, 'function');
  assert.ok(Array.isArray(collector.sites) && collector.sites.length >= 1);

  const ping = await collector.handleMessage({ namespace: 'af-hco-review', action: 'ping', payload: {} }, { tabId: 1 });
  assert.equal(ping.ok, true);

  await assert.rejects(
    () => collector.handleMessage({ namespace: 'af-hco-review', action: 'unknownAction', payload: {} }, { tabId: 1 }),
  );
  await assert.rejects(
    () => collector.handleMessage({
      namespace: 'af-hco-review',
      action: 'preflight',
      payload: { brand: 'OTHER', activityId: 'P34408' },
    }, { tabId: 1 }),
  );
  await assert.rejects(
    () => collector.handleMessage({
      namespace: 'af-hco-review',
      action: 'preflight',
      payload: { brand: 'ANF', activityId: 'BAD-ID' },
    }, { tabId: 1 }),
  );
});

test('collectReview uses confirmed timingEndTime for overlap exclusion and keeps leading zeros', async () => {
  const listRows = [
    {
      bizId: 'P34408',
      cusServiceId: 'P34408',
      beginTime: '2026-12-21 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      timingEndTime: '2026-12-22 23:59:59 +0800',
      status: 2,
      finalStatus: 6,
      limitStoreCodes: ['ANF0S01'],
      subType: 'ITEM_ACTIVITY',
      promotionType: 2,
    },
    {
      bizId: 'P34598',
      cusServiceId: 'P34598',
      beginTime: '2026-12-23 00:00:00 +0800',
      endTime: '2026-12-24 23:59:59 +0800',
      status: 2,
      finalStatus: 2,
      limitStoreCodes: ['ANF0S01'],
      subType: 'ITEM_ACTIVITY',
      promotionType: 2,
    },
  ];
  const detailMap = {
    P34408: {
      tenantCode: 'ANF',
      baseInfo: {
        bizId: 'P34408',
        cusServiceId: 'P34408',
        storeCode: 'ANF0S01',
        beginTime: '2026-12-21 00:00:00',
        endTime: '2026-12-24 23:59:59',
        timingEndTime: '2026-12-22 23:59:59 +0800',
        displayTag: '4006696_12612541',
        sharable: true,
        shareType: 'PRICE',
        promotionType: 2,
        subType: 'ITEM_ACTIVITY',
        status: 2,
        lastModifyTime: '2026-12-21 10:00:00 +0800',
        extensionInfo: JSON.stringify({
          rangeType: 'SELECTOR',
          excludeBrandSkuCode: [],
          excludeOriginSpuCode: [],
          excludeSpuCode: [],
          excludeExternalSkuCode: [],
          selectedExcludeSpuCode: [],
          showExcludeFilter: false,
          filterExcludeSpu: false,
        }),
      },
      baseLimit: {
        limitStoreCode: true,
        storeCode: 'ANF0S01',
        stores: [{ storeCode: 'ANF0S01' }],
        limitAll: false,
        limitCategory: true,
        categories: [{ categoryId: 'CAT1' }],
        displayRange: ['specify_category'],
        excludeItems: {},
      },
    },
  };
  const fakeApi = {
    async request(url, body) {
      if (url.endsWith('/promotion/list')) {
        return { success: true, data: { total: listRows.length, content: listRows } };
      }
      if (url.endsWith('/products/search-list')) {
        return { success: true, data: { count: 2, results: [{ spuCode: '00123456' }, { spuCode: '00007777' }] } };
      }
      throw new Error('Unexpected URL: ' + url);
    },
    async detail(id) {
      if (!detailMap[id]) throw new Error('Unknown detail: ' + id);
      return detailMap[id];
    },
  };

  const result = await collectReview({
    brand: 'ANF',
    activityId: 'P34408',
    api: fakeApi,
    now: () => Date.parse('2026-12-22T23:59:59+08:00'),
  });
  assert.equal(result.brand, 'ANF');
  assert.equal(result.shop_id, 'ANF0S01');
  assert.deepEqual(result.first_codes, ['00123456', '00007777']);
  assert.equal(result.evidence.target.deadline_status, 'SCHEDULED_CLOSE_CONFIRMED');
  assert.equal(result.evidence.target.end, '2026-12-22 23:59:59');
  assert.equal(result.evidence.target.original_end, '2026-12-24 23:59:59');
  assert.equal(result.evidence.target.timing_end, '2026-12-22 23:59:59');
  assert.equal(result.evidence.peers.length, 0);
});
'''


class TestREQ2026122508AfHcoExtension(unittest.TestCase):
    def test_required_files_and_cross_brand_isolation(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for rel in (
            "assembly.json",
            "collector.mjs",
            "deadline.mjs",
            "pioneer-api.mjs",
            "activity-list.mjs",
            "activity-scope.mjs",
            "product-query.mjs",
            "async-verify.mjs",
            "review.mjs",
            "pioneer-content.js",
        ):
            path = EXT_DIR / rel
            self.assertTrue(path.is_file(), f"Missing extension module file: {path.relative_to(REPO_ROOT).as_posix()}")
            match = other_re.search(path.read_text(encoding="utf-8"))
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

    def test_node_unit_and_locked_acceptance_suite(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node executable is required")
        temp_test = EXT_DIR / ".acceptance_req_20261225_08.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(EXT_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(f"Node acceptance tests failed (exit {proc.returncode}):\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

        unit_dir = EXT_DIR / "test"
        unit_files = sorted(str(p) for p in unit_dir.glob("*.test.mjs")) if unit_dir.is_dir() else []
        self.assertTrue(unit_files, "Expected frontend/extensions/af-hco/test/*.test.mjs unit tests")
        proc_unit = subprocess.run(
            [node, "--test", *unit_files],
            cwd=str(EXT_DIR),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
        )
        if proc_unit.returncode != 0:
            self.fail(f"Module unit tests failed:\nSTDOUT:\n{proc_unit.stdout}\nSTDERR:\n{proc_unit.stderr}")

    def test_unified_extension_assembly_and_single_zip_shipping(self) -> None:
        for cmd in (
            [sys.executable, str(PACK_SCRIPT), "--modules", str(ASSEMBLY_MANIFEST), "--check"],
            [sys.executable, str(BEE_ASSETS_SCRIPT), "--source"],
        ):
            proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True)
            if proc.returncode != 0:
                self.fail(f"Command {cmd} failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

        # Verify exactly one unified ZIP in Portal download directory containing af-hco-review module
        assets_dir = FRONTEND_APP_DIR / "public" / "assets" / "review-extension"
        zips = sorted(assets_dir.glob("*.zip"))
        self.assertEqual(len(zips), 1, f"Expected exactly 1 unified Chrome extension ZIP, found: {zips}")
        release = json.loads((FRONTEND_APP_DIR / "public" / "review-extension.json").read_text(encoding="utf-8"))
        pin = json.loads((FRONTEND_APP_DIR / "src" / "downloads" / "chromeRelease.json").read_text(encoding="utf-8"))
        self.assertEqual(release.get("namespaces"), ["af-hco-review"])
        self.assertEqual(pin["sha256"], hashlib.sha256(zips[0].read_bytes()).hexdigest())
        with zipfile.ZipFile(zips[0]) as zf:
            names = set(zf.namelist())
            self.assertIn("modules/af-hco-review/collector.mjs", names)
            self.assertIn("modules/af-hco-review/deadline.mjs", names)
            self.assertIn("modules/af-hco-review/pioneer-content.js", names)
            manifest = json.loads(zf.read("manifest.json"))
            self.assertEqual(manifest["permissions"], ["alarms"])
            self.assertEqual(
                sorted(manifest.get("optional_host_permissions", [])),
                ["https://pioneer.baozun.com/*", "https://unexapi.baozun.com/*"],
            )


if __name__ == "__main__":
    unittest.main()
