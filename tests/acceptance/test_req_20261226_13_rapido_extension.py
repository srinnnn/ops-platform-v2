"""Locked acceptance tests for REQ-20261226-13: RAPIDO unified Chrome extension module & assembly."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_ROOT = REPO_ROOT / "frontend"
FRONTEND_APP_DIR = FRONTEND_ROOT / "frontend"
RAPIDO_EXT_DIR = FRONTEND_ROOT / "extensions" / "rapido"
PACK_SCRIPT = FRONTEND_ROOT / "tools" / "package-review-extension.py"
BEE_ASSETS_SCRIPT = FRONTEND_ROOT / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rituals",
    "biore",
)

FORBIDDEN_MERCHANT_WRITE_TOKENS = (
    "act=insert",
    "act=remove",
    "act=delete",
    "act=save",
    "act=validate_goods_id",
    "act=export_goods",
)

REQUIRED_FILES = (
    RAPIDO_EXT_DIR / "assembly.json",
    RAPIDO_EXT_DIR / "collector.mjs",
    RAPIDO_EXT_DIR / "inno-api.mjs",
    RAPIDO_EXT_DIR / "coupon-collector.mjs",
    RAPIDO_EXT_DIR / "promotion-collector.mjs",
    RAPIDO_EXT_DIR / "content-entry.mjs",
    RAPIDO_EXT_DIR / "inno-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import collector from './collector.mjs';
import {
  EXPECTED_SHOP,
  INNO_IMAGE_ORIGIN,
  INNO_ORIGIN,
  MERCHANT_SUBJECT,
  verifyMerchantSubject,
} from './inno-api.mjs';
import { collectCoupons } from './coupon-collector.mjs';
import { collectPromotion, listPromotions } from './promotion-collector.mjs';

const require = createRequire(
  process.env.JSDOM_PACKAGE_JSON || new URL('../../frontend/package.json', import.meta.url),
);
const { JSDOM } = require('jsdom');

function parseHtml(html, url = INNO_ORIGIN + '/inno/bonus.php') {
  return new JSDOM(html, { url }).window.document;
}

const subjectHtml = '<span class="login_brand">三星法绅</span>';

test('collector module exports exact SDK 0.2.0 metadata and sites', () => {
  assert.equal(collector.namespace, 'rapido-review');
  assert.equal(collector.requiresDeviceBinding, false);
  assert.deepEqual(collector.sites, [
    { id: 'rapido-innoadmin', label: 'RAPIDO 商家后台（三星法绅）', origins: [INNO_ORIGIN + '/*'] },
  ]);
  assert.equal(MERCHANT_SUBJECT, '三星法绅');
  assert.equal(EXPECTED_SHOP.internal_scope, 'sit-rapido-review');
});

test('L-004 & L-008: requires site permission, skips discarded and unrefreshed tabs, probes ping', async () => {
  const prevChrome = globalThis.chrome;
  try {
    // Missing permission -> SITE_PERMISSION_REQUIRED
    globalThis.chrome = {
      permissions: { contains: async () => false },
      tabs: { query: async () => [], sendMessage: async () => null },
    };
    const denied = await collector.handleMessage({ namespace: 'rapido-review', action: 'preflight', payload: {} }, { tabId: 1 });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'SITE_PERMISSION_REQUIRED');

    // No open tabs -> MERCHANT_TAB_REQUIRED
    globalThis.chrome = {
      permissions: { contains: async () => true },
      tabs: { query: async () => [], sendMessage: async () => null },
    };
    const noTab = await collector.handleMessage({ namespace: 'rapido-review', action: 'preflight', payload: {} }, { tabId: 1 });
    assert.equal(noTab.ok, false);
    assert.equal(noTab.code, 'MERCHANT_TAB_REQUIRED');

    // Tab 10 discarded, Tab 11 unrefreshed (ping rejects), Tab 12 alive -> selects Tab 12
    const pinged = [];
    globalThis.chrome = {
      permissions: { contains: async () => true },
      tabs: {
        query: async () => [
          { id: 10, url: INNO_ORIGIN + '/inno/bonus.php', discarded: true },
          { id: 11, url: INNO_ORIGIN + '/inno/bonus.php', discarded: false },
          { id: 12, url: INNO_ORIGIN + '/inno/promotion_rule.php', discarded: false },
        ],
        sendMessage: async (tabId, msg) => {
          pinged.push([tabId, msg.action]);
          if (tabId === 11) throw new Error('Receiving end does not exist');
          if (msg.action === 'ping') return { ok: true };
          return { ok: true, subject: MERCHANT_SUBJECT };
        },
      },
    };
    const live = await collector.handleMessage({ namespace: 'rapido-review', action: 'preflight', payload: {} }, { tabId: 1 });
    assert.equal(live.ok, true);
    assert.deepEqual(pinged, [[11, 'ping'], [12, 'ping'], [12, 'preflight']]);

    // All tabs fail ping -> MERCHANT_TAB_REFRESH_REQUIRED
    globalThis.chrome = {
      permissions: { contains: async () => true },
      tabs: {
        query: async () => [{ id: 11, url: INNO_ORIGIN + '/inno/bonus.php', discarded: false }],
        sendMessage: async () => { throw new Error('Receiving end does not exist'); },
      },
    };
    const stale = await collector.handleMessage({ namespace: 'rapido-review', action: 'preflight', payload: {} }, { tabId: 1 });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'MERCHANT_TAB_REFRESH_REQUIRED');
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('coupon collector reads paginated list + detail, strips query signatures and private inputs', async () => {
  const listPage1 = subjectHtml +
    '<script>listTable.filter.page="1";listTable.filter.page_count="2";listTable.filter.from="pre";</script>' +
    '<div>共 2 条记录</div>' +
    '<table><thead><tr><th>编号</th><th>发布状态</th><th>操作</th></tr></thead>' +
    '<tbody><tr><td>2026122601-YHQ</td><td>已发布</td><td><a href="' + INNO_ORIGIN + '/inno/bonus.php?act=edit&type_id=99">编辑</a></td></tr></tbody></table>' +
    '<a href="javascript:pageLink(3)">下一页</a>';
  const listPage2 = subjectHtml +
    '<script>listTable.filter.page="2";listTable.filter.page_count="2";listTable.filter.from="pre";</script>' +
    '<div>共 2 条记录</div>' +
    '<table><thead><tr><th>编号</th><th>发布状态</th><th>操作</th></tr></thead>' +
    '<tbody><tr><td>2026122602-YHQ</td><td>已发布</td><td><a href="' + INNO_ORIGIN + '/inno/bonus.php?act=edit&type_id=12">编辑</a></td></tr></tbody></table>';
  const detail12 = subjectHtml + '<form><input type="hidden" name="type_id" value="12">' +
    '<input name="account" value="PRIVATE_SECRET">' +
    '<table>' +
    '<tr><td class="label">优惠券名称</td><td><input name="type_name" value="冬季测试券"></td></tr>' +
    '<tr><td class="label">优惠券类型</td><td><select><option value="1" selected>满减券</option></select></td></tr>' +
    '<tr><td class="label">订单满</td><td><input value="300"><input value="50"></td></tr>' +
    '<tr><td class="label">有效期类型</td><td><input value="规定时间"></td></tr>' +
    '<tr><td class="label">有效期</td><td><input value="2026-12-26 00:00"><input value="2026-12-31 23:59"></td></tr>' +
    '<tr><td class="label">是否开启自叠加</td><td><label><input type="radio" checked>否</label></td></tr>' +
    '<tr><td class="label">是否与其它券叠加</td><td><span class="btn_rc_rewrite selected">否</span></td></tr>' +
    '<tr><td class="label">分享图片</td><td><label class="addLabel"><img src="' + INNO_IMAGE_ORIGIN + '/coupon/a.jpg?sig=PRIVATE"></label></td></tr>' +
    '</table></form>';

  const responses = new Map([
    [INNO_ORIGIN + '/inno/bonus.php?from=pre', listPage1],
    [INNO_ORIGIN + '/inno/bonus.php?from=pre&page=2', listPage2],
    [INNO_ORIGIN + '/inno/bonus.php?act=edit&type_id=12', detail12],
  ]);
  const fetchImpl = async (url, init) => {
    const full = url.startsWith('http') ? url : INNO_ORIGIN + url;
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.credentials, 'same-origin');
    const html = responses.get(full);
    assert.ok(html, 'Unexpected fetch URL: ' + full);
    return { status: 200, ok: true, redirected: false, url: full, text: async () => html };
  };

  const packet = await collectCoupons({
    fetchImpl,
    parseHtml,
    couponIds: ['12'],
    taskId: 'a'.repeat(32),
    standardSha256: 'b'.repeat(64),
  });
  assert.equal(packet.collection_complete, true);
  assert.equal(packet.platform_identity.subject, MERCHANT_SUBJECT);
  assert.equal(packet.platform_identity.coupon_shop_scope, 'UNKNOWN');
  assert.equal(packet.platform_identity.coupon_brand_scope, 'UNKNOWN');
  assert.equal(packet.records.length, 1);
  assert.equal(packet.records[0].fields['优惠券名称'], '冬季测试券');
  assert.equal(packet.records[0].fields['分享图片'].items[0].url, INNO_IMAGE_ORIGIN + '/coupon/a.jpg');
  assert.doesNotMatch(JSON.stringify(packet), /PRIVATE_SECRET|sig=PRIVATE/);
});

test('promotion collector lists activities and verifies double-read detail + goods + brand stats', async () => {
  const listHtml = subjectHtml +
    '<div id="listDiv"><input id="pageSize" value="15"><span id="totalRecords">1</span><span id="totalPages">1</span><span id="pageCurrent">1</span></div>' +
    '<table><tr><td>冬季满减</td><td>商品金额</td><td>启用</td><td>2026-12-26 00:00:00</td><td>2026-12-31 23:59:59</td><td><a href="?act=edit&rule_id=77">编辑</a></td></tr></table>';
  const editHtml = subjectHtml + '<form id="rule_form">' +
    '<input name="act" value="update"><input name="rule_type" value="0"><input name="condition_type" value="1">' +
    '<input name="rule_id" value="77"><input name="rule_name" value="冬季满减">' +
    '<input name="start_time" value="2026-12-26 00:00:00"><input name="end_time" value="2026-12-31 23:59:59">' +
    '<input name="time_type" value="0"><input name="limit_weekdays" value="[]"><input name="limit_days" value="[]">' +
    '<input name="valid_start_time" value="00:00:00"><input name="valid_end_time" value="23:59:59">' +
    '<input name="goods_ids" value=\'{"100":"100"}\'>' +
    '<input type="radio" name="is_all_goods" value="1"><input type="radio" name="is_all_goods" value="0" checked>' +
    '<input type="checkbox" name="user_rank[]" value="1" checked>' +
    '<input type="checkbox" name="is_enable" value="on" checked>' +
    '<input type="checkbox" name="is_limit" value="1">' +
    '<input type="checkbox" name="is_allow_coupon" value="1" checked>' +
    '<input type="checkbox" name=" is_allow_point" value="1">' +
    '<input type="checkbox" name="is_allow_cashcoupon" value="1">' +
    '<input type="checkbox" name="restore_market_price" value="1">' +
    '<input type="checkbox" name="is_allow_redpack" value="1">' +
    '<input type="checkbox" name="is_allow_balance" value="1">' +
    '<input name="condition_number[1]" value="300">' +
    '<input type="checkbox" name="gift_type[9][1][8]" value="8" checked>' +
    '<input name="gift_val[9][1][8]" value="50">' +
    '</form>';
  const goodsListHtml = subjectHtml +
    '<script>var optionsListJSON = `[{"goods_brand_id":"190","goods_brand_name":"RAPIDO"},{"goods_brand_id":"191","goods_brand_name":"BEANPOLE"},{"goods_brand_id":"192","goods_brand_name":"BEANPOLE SPORT"}]`;</script>';

  const fetchImpl = async (url, init) => {
    const full = url.startsWith('http') ? url : INNO_ORIGIN + url;
    if (full === INNO_ORIGIN + '/inno/promotion_rule.php') {
      return { status: 200, ok: true, redirected: false, url: full, text: async () => listHtml };
    }
    if (full === INNO_ORIGIN + '/inno/promotion_rule.php?act=edit&rule_id=77') {
      return { status: 200, ok: true, redirected: false, url: full, text: async () => editHtml };
    }
    if (full === INNO_ORIGIN + '/inno/promotion_rule.php?act=goods_query') {
      return {
        status: 200, ok: true, redirected: false, url: full,
        json: async () => ({
          error: 0, count: 1, goods_obj: '{"100":"100"}',
          content: '<ul><li><input type="checkbox" name="rule_goods_id" value="100" goods_id="100" checked><div class="cont">RAPIDO外套</div><p>货号：RD001</p></li></ul>',
        }),
      };
    }
    if (full === INNO_ORIGIN + '/inno/goods.php?act=list') {
      return { status: 200, ok: true, redirected: false, url: full, text: async () => goodsListHtml };
    }
    if (full === INNO_ORIGIN + '/inno/goods.php?is_ajax=1') {
      const bodyStr = String(init?.body ?? '');
      const brand = new URLSearchParams(bodyStr).get('goods_brand_id');
      const hit = brand === '0' || brand === '190';
      return {
        status: 200, ok: true, redirected: false, url: full,
        json: async () => ({
          error: 0,
          filter: { goods_brand_id: brand, brand_id: '66', page: 1, record_count: hit ? 1 : 0 },
          content: hit ? '<table><tr><td><input name="checkboxes[]" value="100"></td><td>x</td><td>y</td><td>RD001</td></tr></table>' : '<table></table>',
        }),
      };
    }
    throw new Error('Unexpected URL: ' + full);
  };

  const listed = await listPromotions({ fetchImpl, parseHtml });
  assert.equal(listed.activities.length, 1);
  assert.equal(listed.activities[0].rule_id, '77');

  const captured = await collectPromotion({ fetchImpl, parseHtml, scope: listed.activities[0] });
  assert.equal(captured.packet.before.subject, MERCHANT_SUBJECT);
  assert.deepEqual(captured.packet.before, captured.packet.after);
  assert.equal(captured.packet.selection.count, 1);
  assert.equal(captured.evidence.stats[1].count, 1);
});

test('verifyMerchantSubject rejects missing or non-matching subject and login inputs', () => {
  assert.throws(() => verifyMerchantSubject(parseHtml('<span class="login_brand">其他主体</span>')));
  assert.throws(() => verifyMerchantSubject(parseHtml(subjectHtml + '<input type="password">')));
});
'''


def _ensure_jsdom_package_json() -> str:
    local_jsdom = FRONTEND_APP_DIR / "node_modules" / "jsdom"
    if local_jsdom.is_dir():
        return str(FRONTEND_APP_DIR / "package.json")
    cache_dir = Path(tempfile.gettempdir()) / "ops-rapido-jsdom-26-1-0"
    cached_jsdom = cache_dir / "node_modules" / "jsdom"
    if not cached_jsdom.is_dir():
        cache_dir.mkdir(parents=True, exist_ok=True)
        npm = shutil.which("npm")
        if not npm:
            raise RuntimeError("npm is required to bootstrap jsdom when frontend/node_modules is absent")
        subprocess.run(
            [npm, "install", "--prefix", str(cache_dir), "--no-save", "--no-audit", "--no-fund", "jsdom@26.1.0"],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
        )
    pkg = cache_dir / "package.json"
    if not pkg.is_file():
        pkg.write_text('{"name":"rapido-jsdom-cache","private":true}\n', encoding="utf-8")
    return str(pkg)


class TestREQ2026122613RapidoExtension(unittest.TestCase):
    def test_required_files_isolation_and_no_write_endpoints(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing RAPIDO extension file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )
            for forbidden in FORBIDDEN_MERCHANT_WRITE_TOKENS:
                self.assertNotIn(forbidden, text, f"Forbidden merchant write token {forbidden} found in {path.name}")

    def test_locked_node_acceptance_suite(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node is required to verify RAPIDO extension module")
        temp_test = RAPIDO_EXT_DIR / ".acceptance_req_20261226_13.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            env = {**os.environ, "JSDOM_PACKAGE_JSON": _ensure_jsdom_package_json()}
            proc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(RAPIDO_EXT_DIR),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(f"Locked REQ-20261226-13 Node tests failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

    def test_packaged_unified_extension_zip_and_manifest(self) -> None:
        manifest_cfg = RAPIDO_EXT_DIR / "assembly.json"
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
        self.assertEqual(release.get("namespaces"), ["rapido-review"])
        self.assertEqual(pin["sha256"], hashlib.sha256(zips[0].read_bytes()).hexdigest())
        with zipfile.ZipFile(zips[0]) as zf:
            names = set(zf.namelist())
            self.assertIn("modules/rapido-review/collector.mjs", names)
            self.assertIn("modules/rapido-review/inno-api.mjs", names)
            self.assertIn("modules/rapido-review/coupon-collector.mjs", names)
            self.assertIn("modules/rapido-review/promotion-collector.mjs", names)
            self.assertIn("modules/rapido-review/inno-content.js", names)
            manifest = json.loads(zf.read("manifest.json"))
            self.assertEqual(manifest["permissions"], ["alarms"])
            self.assertEqual(
                sorted(manifest.get("optional_host_permissions", [])),
                ["https://innoadmin.innourl.cn/*"],
            )


if __name__ == "__main__":
    unittest.main()
