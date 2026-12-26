"""Locked acceptance tests for REQ-20261226-16: Rituals unified extension dual-channel collector."""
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
FRONTEND_DIR = REPO_ROOT / "frontend"
FRONTEND_APP_DIR = FRONTEND_DIR / "frontend"
RITUALS_EXT_DIR = FRONTEND_DIR / "extensions" / "rituals"
PACK_SCRIPT = FRONTEND_DIR / "tools" / "package-review-extension.py"
BEE_ASSETS_SCRIPT = FRONTEND_DIR / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "biore",
)

FORBIDDEN_MERCHANT_WRITE_PATHS = (
    "/item/batch/export",
    "/item/update",
    "/item/edit",
    "/storeprice/update",
    "/storeprice/edit",
    "/goods/update",
    "/goods/edit",
    "/scanProductPreview",
)

REQUIRED_FILES = (
    RITUALS_EXT_DIR / "assembly.json",
    RITUALS_EXT_DIR / "weisas-api.mjs",
    RITUALS_EXT_DIR / "wechat-api.mjs",
    RITUALS_EXT_DIR / "account-dom.mjs",
    RITUALS_EXT_DIR / "collector.mjs",
    RITUALS_EXT_DIR / "weisas-content.js",
    RITUALS_EXT_DIR / "wechat-content.js",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEISAS_ORIGIN,
  LOGIN_EXPIRED_CODES,
  readWeisasAuthorization,
  parseWeisasResponse,
  verifyMiniIdentity,
  createMiniWeisasClient,
  collectMiniChannel,
} from './weisas-api.mjs';
import {
  WECHAT_ORIGIN,
  WECHAT_GOODS_PATH,
  WECHAT_ACCOUNT_PATH,
  MIN_GAP_MS,
  MAX_GAP_MS,
  readBizMagicFromCookie,
  parseRetryAfter,
  classifyWechatFailure,
  groupCodesIntoBatches,
  createWechatClient,
  collectWechatChannel,
} from './wechat-api.mjs';
import { WECHAT_ACCOUNT_URL, readAccountPage } from './account-dom.mjs';
import collector, { pickReadyTab, createWechatAccountReader } from './collector.mjs';

test('weisas-api: read-only identity, auth decoding, catalogue/price capture and drift detection', async () => {
  assert.equal(WEISAS_ORIGIN, 'https://weisas-admin.baozun.com');
  assert.ok(LOGIN_EXPIRED_CODES.has('110101'));

  const authKey = globalThis.btoa('Authorization');
  const encodedVal = globalThis.btoa(JSON.stringify('Bearer test-session-token'));
  const fakeStorage = { getItem: k => (k === authKey ? encodedVal : null) };
  assert.equal(readWeisasAuthorization(fakeStorage), 'Bearer test-session-token');
  assert.equal(readWeisasAuthorization({ getItem: () => '!!!bad-base64' }), '');

  assert.throws(() => parseWeisasResponse(401, null), err => err.code === 'LOGIN');
  assert.throws(() => parseWeisasResponse(200, { statusCode: '110101' }), err => err.code === 'LOGIN');

  let driftPrice = false;
  const seenHeaders = [];
  const fetchImpl = async (url, init) => {
    seenHeaders.push(init?.headers || {});
    if (url.endsWith('/api/admin/v1/store/detail')) {
      return Response.json({ statusCode: '100010', data: { id: 118, name: 'Rituals官方商城', status: 1 } });
    }
    if (url.endsWith('/api/admin/v1/user/info?appId=1')) {
      return Response.json({ statusCode: '100010', data: { id: 9001 } });
    }
    if (url.endsWith('/api/admin/v1/item/list')) {
      return Response.json({
        statusCode: '100010',
        data: {
          paginator: { page: 1, totalCount: 1, totalPages: 1 },
          list: [{ id: 5001, code: '1105678', status: 3, skuIdList: [6001] }],
        },
      });
    }
    if (url.endsWith('/api/storeprice/list.json')) {
      const body = JSON.parse(init.body);
      const price = driftPrice ? '199.00' : '185.00';
      return Response.json({
        statusCode: '100010',
        data: {
          paginator: { page: 1, totalCount: 1, totalPages: 1 },
          list: [{
            itemId: 5001, itemCode: '1105678', skuId: 6001, skuCode: body.skuCode,
            skuStatus: 1, itemName: 'Sakura Cream', storeSalePrice: price,
          }],
        },
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const client = createMiniWeisasClient({ fetchImpl, storage: fakeStorage, origin: WEISAS_ORIGIN });
  const id = await verifyMiniIdentity(client, '118');
  assert.equal(id.shopId, '118');
  assert.equal(id.operatorId, '9001');
  await assert.rejects(() => verifyMiniIdentity(client, '999'), err => err.code === 'SHOP');
  await assert.rejects(() => verifyMiniIdentity(client, '118', '9002'), err => err.code === 'OPERATOR_CHANGED');

  const cap = await collectMiniChannel({ client, expectedShopId: '118', codes: ['1105678'] });
  assert.equal(cap.channel, 'mini_program');
  assert.equal(cap.shop_before.id, '118');
  assert.equal(cap.shop_after.id, '118');
  assert.deepEqual(cap.before, cap.after);
  assert.ok(seenHeaders.some(h => h.Authorization === 'Bearer test-session-token'));
  assert.equal(JSON.stringify(cap).includes('test-session-token'), false);

  // Price drift between first read and recheck must fail
  let callNo = 0;
  const driftClient = createMiniWeisasClient({
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/storeprice/list.json')) {
        callNo += 1;
        driftPrice = callNo > 1;
      }
      return fetchImpl(url, init);
    },
    storage: fakeStorage,
    origin: WEISAS_ORIGIN,
  });
  await assert.rejects(() => collectMiniChannel({ client: driftClient, expectedShopId: '118', codes: ['1105678'] }));
});

test('account-dom: reads only visible 微信小店ID, ignores open-platform and hidden fields, detects notices', () => {
  assert.equal(WECHAT_ACCOUNT_URL, 'https://store.weixin.qq.com/shop/setting/home');

  const makeEl = ({ tag = 'DIV', text = '', visible = true, children = [], cells = [] } = {}) => {
    const el = {
      nodeType: 1,
      tagName: tag,
      innerText: text,
      textContent: text,
      childNodes: children,
      get childElementCount() { return children.filter(c => c.nodeType === 1).length; },
      cells,
      parentElement: null,
      getClientRects: () => (visible ? [{ width: 10, height: 10 }] : []),
      checkVisibility: () => visible,
      querySelectorAll: () => children.filter(c => c.nodeType === 1),
    };
    for (const c of children) if (c.nodeType === 1) c.parentElement = el;
    for (const c of cells) c.parentElement = el;
    return el;
  };

  const makeRow = (label, value, { visible = true, cellVisible = true } = {}) => {
    const l = makeEl({ tag: 'TD', text: label, visible });
    const v = makeEl({ tag: 'TD', text: value, visible: cellVisible });
    return makeEl({ tag: 'TR', visible, cells: [l, v] });
  };

  const makeDoc = (rows, banners = []) => ({
    querySelectorAll: sel => (sel === 'tr' ? rows : banners),
  });
  const styleOf = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
  const goodLoc = { href: WECHAT_ACCOUNT_URL };

  // Valid visible shop ID while ignoring open platform account and hidden duplicate
  const ok = readAccountPage(makeDoc([
    makeRow('开放平台账号', 'wx9999999999999999'),
    makeRow('微信小店ID', 'wx1234567890abcdef'),
    makeRow('微信小店ID', 'wx0000000000000000', { visible: false }),
    makeRow('店铺名称', 'Rituals 微信小店'),
  ]), goodLoc, styleOf);
  assert.deepEqual(ok, { data: { shop: [{ id: 'wx1234567890abcdef', name: 'Rituals 微信小店' }] } });

  // Duplicate visible shop ID -> SHOP error
  const dup = readAccountPage(makeDoc([
    makeRow('微信小店ID', 'wx1234567890abcdef'),
    makeRow('微信小店ID', 'wxabcdef1234567890'),
    makeRow('店铺名称', 'Rituals'),
  ]), goodLoc, styleOf);
  assert.deepEqual(dup, { error: 'SHOP' });

  // Split inline notice for rate limit -> LIMIT
  const splitBanner = makeEl({
    tag: 'DIV',
    children: [
      makeEl({ tag: 'SPAN', text: '当前操作' }),
      makeEl({ tag: 'SPAN', text: '频繁，请稍后再试' }),
    ],
  });
  const limited = readAccountPage(makeDoc([], [splitBanner]), goodLoc, styleOf);
  assert.deepEqual(limited, { error: 'LIMIT' });

  // Wrong URL -> LOGIN
  assert.deepEqual(readAccountPage(makeDoc([]), { href: 'https://store.weixin.qq.com/login' }, styleOf), { error: 'LOGIN' });
});

test('wechat-api: biz_magic header without leak, 403 immediate stop, batching & serial pacing', async () => {
  assert.equal(WECHAT_ORIGIN, 'https://store.weixin.qq.com');
  assert.equal(WECHAT_GOODS_PATH, '/shop/goods/list');
  assert.equal(WECHAT_ACCOUNT_PATH, '/shop/setting/home');
  assert.equal(MIN_GAP_MS, 1000);
  assert.equal(MAX_GAP_MS, 3000);

  assert.equal(readBizMagicFromCookie('foo=1; biz_magic=magic%2Bsecret; bar=2'), 'magic+secret');
  assert.equal(readBizMagicFromCookie('foo=1'), '');
  assert.deepEqual(groupCodesIntoBatches(['1105678', '1105679', '1105680']), [['1105678', '1105679'], ['1105680']]);

  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfter('45', now), now + 45_000);
  assert.deepEqual(classifyWechatFailure('products', 403, null, null, null), { code: 'ACCESS', issue: 'FORBIDDEN', retryAt: null });
  assert.deepEqual(classifyWechatFailure('products', 429, null, null, now + 5000), { code: 'LIMIT', issue: 'RATE', retryAt: now + 5000 });
  assert.deepEqual(classifyWechatFailure('details', 401, null, null, null), { code: 'LOGIN', issue: 'AUTH', retryAt: null });

  // 403 must stop immediately with 0 retries and never leak biz_magic
  let attempts403 = 0;
  let capturedMagicHeader = '';
  const client403 = createWechatClient({
    fetchImpl: async (_url, init) => {
      attempts403 += 1;
      capturedMagicHeader = init?.headers?.biz_magic || '';
      return new Response('forbidden', { status: 403 });
    },
    cookieReader: () => 'biz_magic=TOP_SECRET_MAGIC',
    origin: WECHAT_ORIGIN,
    pathname: WECHAT_GOODS_PATH,
  });
  await assert.rejects(
    () => collectWechatChannel({
      client: client403,
      verifyAccount: async () => ({ id: 'wx1234567890abcdef', name: 'Rituals 微信小店' }),
      expectedShopId: 'wx1234567890abcdef',
      codes: ['1105678'],
      sleepFn: async () => {},
    }),
    err => {
      assert.equal(err.code, 'ACCESS');
      assert.equal(err.issue, 'FORBIDDEN');
      assert.equal(err.stage, 'products');
      assert.equal(JSON.stringify(err).includes('TOP_SECRET_MAGIC'), false);
      return true;
    },
  );
  assert.equal(attempts403, 1);
  assert.equal(capturedMagicHeader, 'TOP_SECRET_MAGIC');

  // Successful dual-pass collection with serial pacing
  const sleeps = [];
  let verifyCalls = 0;
  const okClient = createWechatClient({
    fetchImpl: async (url) => {
      if (url.includes('searchProduct')) {
        return Response.json({
          ret: 0, success: true, totalNum: 1,
          productList: [{
            productId: '88001', title: 'Sakura Cream', status: 5,
            skuIdList: { skuIds: ['99001'] },
            skuList: [{ skuId: '99001', skuSnapId: 'snap-1', price: 18500 }],
          }],
        });
      }
      if (url.includes('getProductSkusPreview')) {
        return Response.json({
          code: 0,
          skus: [{
            skuKey: { productKey: { productId: '88001' }, skuId: '99001', skuSnapId: 'snap-1' },
            status: 5,
            productSkuInfo: { skuCode: '1105678', salePrice: 18500 },
          }],
        });
      }
      throw new Error('Unexpected wechat URL: ' + url);
    },
    cookieReader: () => 'biz_magic=TOP_SECRET_MAGIC',
    origin: WECHAT_ORIGIN,
    pathname: WECHAT_GOODS_PATH,
  });
  const cap = await collectWechatChannel({
    client: okClient,
    verifyAccount: async () => { verifyCalls += 1; return { id: 'wx1234567890abcdef', name: 'Rituals 微信小店' }; },
    expectedShopId: 'wx1234567890abcdef',
    codes: ['1105678'],
    sleepFn: async ms => { sleeps.push(ms); },
  });
  assert.equal(cap.channel, 'wechat_shop');
  assert.equal(cap.identity_source, 'account-shop-id-v1');
  assert.equal(cap.shop_before[0].id, 'wx1234567890abcdef');
  assert.equal(cap.shop_after[0].id, 'wx1234567890abcdef');
  assert.ok(verifyCalls >= 2);
  assert.ok(sleeps.length >= 2 && sleeps.every(ms => ms >= MIN_GAP_MS && ms <= MAX_GAP_MS));
  assert.equal(JSON.stringify(cap).includes('TOP_SECRET_MAGIC'), false);
});

test('collector: L-004 sites, L-008 pickReadyTab skips discarded/stale tabs, background account tab respects user takeover', async () => {
  assert.equal(collector.namespace, 'rituals-price-audit');
  assert.equal(collector.requiresDeviceBinding, false);
  const siteIds = collector.sites.map(s => s.id).sort();
  assert.deepEqual(siteIds, ['rituals-wechat', 'rituals-weisas']);

  // L-008: skip discarded tab and stale unrefreshed tab, pick live ready tab
  const pinged = [];
  const fakeChrome = {
    tabs: {
      query: async () => [
        { id: 1, discarded: true, status: 'complete', url: 'https://store.weixin.qq.com/shop/goods/list' },
        { id: 2, discarded: false, status: 'complete', url: 'https://store.weixin.qq.com/shop/goods/list' },
        { id: 3, discarded: false, status: 'complete', url: 'https://store.weixin.qq.com/shop/goods/list' },
      ],
      sendMessage: async (tabId, msg) => {
        pinged.push(tabId);
        if (tabId === 2) throw new Error('Receiving end does not exist');
        if (msg.action === 'ping') return { ok: true, ready: true };
        return { ok: false };
      },
    },
  };
  const chosen = await pickReadyTab(fakeChrome, 'https://store.weixin.qq.com/*', /^\/shop\/goods\/list(?:[?#]|$)/, 'rituals-price-audit');
  assert.equal(chosen.tab.id, 3);
  assert.deepEqual(pinged, [2, 3]);

  // All stale -> explicit refresh error
  const allStale = {
    tabs: {
      query: async () => [{ id: 10, discarded: false, status: 'complete', url: 'https://store.weixin.qq.com/shop/goods/list' }],
      sendMessage: async () => { throw new Error('Receiving end does not exist'); },
    },
  };
  const resStale = await pickReadyTab(allStale, 'https://store.weixin.qq.com/*', /^\/shop\/goods\/list(?:[?#]|$)/, 'rituals-price-audit');
  assert.equal(resStale.ok, false);
  assert.match(resStale.message, /刷新/);

  // Background account tab: closes when untouched, NEVER closes when user activates it
  let removed = [];
  let activatedListeners = [];
  const makeChromeForAccount = (simulateTakeover) => {
    removed = [];
    activatedListeners = [];
    return {
      tabs: {
        create: async opts => {
          assert.equal(opts.active, false);
          return { id: 77, windowId: 5, active: false, pinned: false, incognito: false, status: 'complete', url: WECHAT_ACCOUNT_URL };
        },
        get: async id => (id === 55
          ? { id: 55, windowId: 5, active: true, pinned: false, incognito: false, status: 'complete', url: 'https://store.weixin.qq.com/shop/goods/list' }
          : { id: 77, windowId: 5, active: false, pinned: false, incognito: false, status: 'complete', url: WECHAT_ACCOUNT_URL }),
        sendMessage: async (_id, msg) => {
          if (simulateTakeover) for (const fn of activatedListeners) fn({ tabId: 77 });
          if (msg.action === 'readAccount') return { ok: true, data: { shop: [{ id: 'wx1234567890abcdef', name: 'Rituals' }] } };
          return { ok: true, ready: true };
        },
        remove: async id => { removed.push(id); },
        onActivated: {
          addListener: fn => activatedListeners.push(fn),
          removeListener: fn => { activatedListeners = activatedListeners.filter(x => x !== fn); },
        },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      },
    };
  };

  const readerClean = createWechatAccountReader(makeChromeForAccount(false), { id: 55, windowId: 5, incognito: false }, 'rituals-price-audit');
  const readRes = await readerClean.read();
  assert.equal(readRes.data.shop[0].id, 'wx1234567890abcdef');
  await readerClean.close();
  assert.deepEqual(removed, [77]);

  const readerTaken = createWechatAccountReader(makeChromeForAccount(true), { id: 55, windowId: 5, incognito: false }, 'rituals-price-audit');
  await readerTaken.read();
  await readerTaken.close();
  assert.deepEqual(removed, []);
});
'''


class TestREQ2026122616RitualsExtension(unittest.TestCase):
    def test_required_files_isolation_no_write_endpoints_and_classic_content_scripts(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing Rituals extension file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )
            for forbidden in FORBIDDEN_MERCHANT_WRITE_PATHS:
                self.assertNotIn(forbidden, text, f"Forbidden merchant path {forbidden} found in {path.name}")
            # Avoid hardcoded base64 literal that trips gitleaks; use btoa('Authorization')
            self.assertNotIn("QXV0aG9yaXphdGlvbg==", text, f"Hardcoded base64 literal found in {path.name}")

        for classic in (RITUALS_EXT_DIR / "weisas-content.js", RITUALS_EXT_DIR / "wechat-content.js"):
            content = classic.read_text(encoding="utf-8")
            self.assertNotRegex(content, r"^\s*(?:import|export)\s+", f"{classic.name} must be a classic MV3 script")

    def test_locked_node_acceptance_suite(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node is required to verify Rituals extension module")
        temp_test = RITUALS_EXT_DIR / ".acceptance_req_20261226_16.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(RITUALS_EXT_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(f"Locked REQ-20261226-16 Node tests failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")

    def test_packaged_unified_extension_zip_and_manifest(self) -> None:
        manifest_cfg = RITUALS_EXT_DIR / "assembly.json"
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
        self.assertEqual(release.get("namespaces"), ["rituals-price-audit"])
        self.assertEqual(pin["sha256"], hashlib.sha256(zips[0].read_bytes()).hexdigest())
        with zipfile.ZipFile(zips[0]) as zf:
            names = set(zf.namelist())
            for expected_file in (
                "modules/rituals-price-audit/collector.mjs",
                "modules/rituals-price-audit/weisas-api.mjs",
                "modules/rituals-price-audit/wechat-api.mjs",
                "modules/rituals-price-audit/account-dom.mjs",
                "modules/rituals-price-audit/weisas-content.js",
                "modules/rituals-price-audit/wechat-content.js",
            ):
                self.assertIn(expected_file, names)
            manifest = json.loads(zf.read("manifest.json"))
            self.assertEqual(manifest["permissions"], ["alarms"])
            self.assertEqual(
                sorted(manifest.get("optional_host_permissions", [])),
                ["https://store.weixin.qq.com/*", "https://weisas-admin.baozun.com/*"],
            )


if __name__ == "__main__":
    unittest.main()
