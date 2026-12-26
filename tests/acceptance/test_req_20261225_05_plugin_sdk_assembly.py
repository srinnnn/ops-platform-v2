"""Acceptance tests for REQ-20261225-05: plugin-sdk 0.2.0 and unified module assembly."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile

REPO_ROOT = Path(__file__).resolve().parents[2]
SDK_PLUGIN_DIR = REPO_ROOT / "sdk" / "plugin"
PUB_EXT_DIR = REPO_ROOT / "frontend" / "public-extension"
TOOLS_DIR = REPO_ROOT / "frontend" / "tools"
PACK_SCRIPT = TOOLS_DIR / "package-review-extension.py"
BEE_ASSETS_SCRIPT = TOOLS_DIR / "bee-build-assets.py"

FORBIDDEN_BRAND_TOKENS = (
    "anf",
    "abercrombie",
    "hco",
    "hollister",
    "bape",
    "aape",
    "rapido",
    "rituals",
    "biore",
)

NODE_ACCEPTANCE_SCRIPT = r'''
import test from 'node:test';
import assert from 'node:assert/strict';
import * as sdk from './index.mjs';

const PORTAL_ORIGIN = 'https://rscsiyu-sit.baozun.com';

function makeEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    emit: (...args) => { for (const fn of listeners) fn(...args); },
  };
}

function makeIndexedDB() {
  const rows = new Map();
  return {
    open() {
      const req = {
        result: {
          createObjectStore() {},
          close() {},
          transaction() {
            const store = {
              get(k) { return { result: structuredClone(rows.get(k)) }; },
              put(v, k) { rows.set(k, structuredClone(v)); return { result: k }; },
              delete(k) { rows.delete(k); return {}; },
            };
            const tx = { objectStore: () => store };
            queueMicrotask(() => tx.oncomplete());
            return tx;
          },
        },
      };
      queueMicrotask(() => { req.onupgradeneeded(); req.onsuccess(); });
      return req;
    },
  };
}

function makeFakeBrowser(modules = []) {
  const alarms = new Map();
  const granted = new Set();
  const onMessage = makeEvent();
  const getURL = (file) => 'chrome-extension://ext-id/' + file;
  const optionsUrl = getURL('options.html');
  const deliver = (message, sender, reply) => {
    for (const fn of onMessage.listeners) {
      if (fn(message, sender, reply) === true) return true;
    }
    return false;
  };
  const runtime = {
    id: 'ext-id',
    onMessage,
    getURL,
    onStartup: makeEvent(),
    onInstalled: makeEvent(),
    getManifest: () => ({ version: '0.3.0', options_ui: { page: 'options.html', open_in_tab: true } }),
    sendMessage(message, senderOverride) {
      const from = senderOverride ?? { id: 'ext-id', frameId: 0, url: optionsUrl, tab: { id: 9, url: optionsUrl } };
      return new Promise((resolve) => {
        if (!deliver(message, from, resolve)) resolve(undefined);
      });
    },
  };
  const browser = {
    runtime,
    tabs: { create: async () => ({}) },
    alarms: {
      onAlarm: makeEvent(),
      get: async (n) => alarms.get(n),
      create: async (n, o) => alarms.set(n, o),
      clear: async (n) => alarms.delete(n),
    },
    permissions: {
      contains: async ({ origins }) => origins.every((o) => granted.has(o)),
      request: async ({ origins }) => { origins.forEach((o) => granted.add(o)); return true; },
    },
  };
  sdk.installWorker(browser, { modules });
  return { browser, runtime, deliver, optionsUrl, granted };
}

test('test_portal_bridge_rejects_foreign_origin_and_subframe', async () => {
  const sentToWorker = [];
  const postedToPage = [];
  const listeners = new Set();
  const fakeWindow = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    postMessage(data, targetOrigin) { postedToPage.push({ data, targetOrigin }); },
  };
  fakeWindow.top = fakeWindow;

  const fakeRuntime = {
    id: 'ext-id',
    onMessage: makeEvent(),
    async sendMessage(msg) {
      sentToWorker.push(msg);
      return { ok: true, data: { echo: msg.action } };
    },
  };

  const stop = sdk.installPortalBridge({
    origin: PORTAL_ORIGIN,
    namespaces: ['demo_mod'],
    maxPayloadBytes: 512,
    targetWindow: fakeWindow,
    runtime: fakeRuntime,
  });

  // Foreign origin -> ignored
  for (const fn of listeners) {
    fn({ source: fakeWindow, origin: 'https://evil.example.invalid', data: { kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r1', namespace: 'demo_mod', action: 'ping', payload: {} } });
  }
  // Foreign source (subframe/other window) -> ignored
  for (const fn of listeners) {
    fn({ source: {}, origin: PORTAL_ORIGIN, data: { kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r2', namespace: 'demo_mod', action: 'ping', payload: {} } });
  }
  // Unregistered namespace -> ignored
  for (const fn of listeners) {
    fn({ source: fakeWindow, origin: PORTAL_ORIGIN, data: { kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r3', namespace: 'unknown_mod', action: 'ping', payload: {} } });
  }
  // Oversized payload -> ignored
  for (const fn of listeners) {
    fn({ source: fakeWindow, origin: PORTAL_ORIGIN, data: { kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r4', namespace: 'demo_mod', action: 'ping', payload: { blob: 'x'.repeat(1024) } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentToWorker.length, 0);
  assert.equal(postedToPage.length, 0);

  // Valid same-origin top-window RPC succeeds
  for (const fn of listeners) {
    fn({ source: fakeWindow, origin: PORTAL_ORIGIN, data: { kind: 'OPS_WORKSTATION_RPC_V1', requestId: 'r5', namespace: 'demo_mod', action: 'ping', payload: { v: 1 } } });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentToWorker.length, 1);
  assert.equal(postedToPage.length, 1);
  assert.equal(postedToPage[0].targetOrigin, PORTAL_ORIGIN);
  assert.equal(postedToPage[0].data.kind, 'OPS_WORKSTATION_RPC_RESULT_V1');
  assert.equal(postedToPage[0].data.requestId, 'r5');
  assert.equal(postedToPage[0].data.ok, true);
  stop();
});

test('test_module_error_isolated_from_device_and_peers', async (t) => {
  globalThis.indexedDB = makeIndexedDB();
  t.after(() => { delete globalThis.indexedDB; });

  const broken = {
    namespace: 'broken_mod',
    requiresDeviceBinding: false,
    async handleMessage() { throw new Error('boom'); },
  };
  const healthy = {
    namespace: 'healthy_mod',
    requiresDeviceBinding: false,
    sites: [{ id: 'demo-site', label: '示例商家后台', origins: ['https://merchant.example.invalid/*'] }],
    async handleMessage(req) { return { handled: req.action }; },
  };

  const { runtime, deliver } = makeFakeBrowser([broken, healthy]);
  const portalSender = { id: 'ext-id', frameId: 0, origin: PORTAL_ORIGIN, url: PORTAL_ORIGIN + '/workspace', tab: { id: 3, url: PORTAL_ORIGIN + '/workspace' } };

  // Broken module returns controlled error without crashing worker
  const errReply = await new Promise((resolve) => {
    assert.equal(deliver({ kind: 'ops-collector-rpc-v1', namespace: 'broken_mod', action: 'run', payload: {} }, portalSender, resolve), true);
  });
  assert.equal(errReply.ok, false);
  assert.equal(errReply.error, 'MODULE_EXECUTION_FAILED');

  // Peer module still succeeds
  const okReply = await new Promise((resolve) => {
    assert.equal(deliver({ kind: 'ops-collector-rpc-v1', namespace: 'healthy_mod', action: 'check', payload: {} }, portalSender, resolve), true);
  });
  assert.equal(okReply.ok, true);
  assert.deepEqual(okReply.data, { handled: 'check' });

  // Device client still healthy and returns empty mode
  const device = sdk.createDeviceClient(runtime);
  assert.equal((await device.view()).mode, 'empty');

  // Site access client lists and requests registered site
  const siteClient = sdk.createSiteAccessClient(runtime);
  const before = await siteClient.list();
  assert.equal(before.length, 1);
  assert.equal(before[0].id, 'demo-site');
  assert.equal(before[0].granted, false);
  const after = await siteClient.request('demo-site');
  assert.equal(after.granted, true);
});

test('test_unbound_module_runs_while_device_paused', async (t) => {
  globalThis.indexedDB = makeIndexedDB();
  t.after(() => { delete globalThis.indexedDB; });

  const unbound = {
    namespace: 'unbound_mod',
    requiresDeviceBinding: false,
    async handleMessage(req, ctx) { return { tabId: ctx.tabId, action: req.action }; },
  };
  const { deliver } = makeFakeBrowser([unbound]);
  const portalSender = { id: 'ext-id', frameId: 0, origin: PORTAL_ORIGIN, url: PORTAL_ORIGIN + '/', tab: { id: 7, url: PORTAL_ORIGIN + '/' } };

  const reply = await new Promise((resolve) => {
    assert.equal(deliver({ kind: 'ops-collector-rpc-v1', namespace: 'unbound_mod', action: 'pull', payload: {} }, portalSender, resolve), true);
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.data, { tabId: 7, action: 'pull' });
});

test('test_duplicate_collector_namespace_rejected', () => {
  const dup = { namespace: 'same_ns', async handleMessage() { return {}; } };
  assert.throws(() => makeFakeBrowser([dup, dup]), /INVALID_OR_DUPLICATE_COLLECTOR_MODULE/);
});

test('test_site_access_request_preserves_user_gesture_before_ipc', async (t) => {
  globalThis.indexedDB = makeIndexedDB();
  t.after(() => { delete globalThis.indexedDB; });

  const events = [];
  const granted = new Set();
  const onMessage = makeEvent();
  const optionsUrl = 'chrome-extension://ext-gesture/options.html';
  const sender = { id: 'ext-gesture', frameId: 0, url: optionsUrl, tab: { id: 12, url: optionsUrl } };

  const runtime = {
    id: 'ext-gesture',
    onMessage,
    getURL: (file) => 'chrome-extension://ext-gesture/' + file,
    onStartup: makeEvent(),
    onInstalled: makeEvent(),
    getManifest: () => ({ version: '0.3.0', options_ui: { page: 'options.html', open_in_tab: true } }),
    sendMessage(message) {
      events.push('ipc:' + message.action);
      return new Promise((resolve) => {
        let handled = false;
        for (const fn of onMessage.listeners) {
          if (fn(message, sender, resolve) === true) { handled = true; break; }
        }
        if (!handled) resolve(undefined);
      });
    },
  };

  // Worker permissions MUST NOT be used for interactive request() when page permissions exist.
  const workerPermissions = {
    contains: async ({ origins }) => origins.every((o) => granted.has(o)),
    request: async () => { throw new Error('MUST_NOT_REQUEST_IN_SERVICE_WORKER'); },
  };
  const pagePermissions = {
    contains: async ({ origins }) => origins.every((o) => granted.has(o)),
    request({ origins }) {
      events.push('page.permissions.request');
      origins.forEach((o) => granted.add(o));
      return Promise.resolve(true);
    },
  };

  sdk.installWorker(
    {
      runtime,
      tabs: { create: async () => ({}) },
      alarms: { onAlarm: makeEvent(), get: async () => undefined, create: async () => {}, clear: async () => true },
      permissions: workerPermissions,
    },
    {
      modules: [
        {
          namespace: 'gesture_mod',
          sites: [{ id: 'gesture-site', label: '示例商家', origins: ['https://gesture.example.invalid/*'] }],
          async handleMessage() { return {}; },
        },
      ],
    },
  );

  const client = sdk.createSiteAccessClient(runtime, pagePermissions);
  const initial = await client.list();
  assert.equal(initial.length, 1);
  assert.equal(initial[0].granted, false);

  // Clear log and verify page.permissions.request runs SYNCHRONOUSLY before any IPC sendMessage!
  events.length = 0;
  const reqPromise = client.request('gesture-site');
  assert.equal(events[0], 'page.permissions.request', 'permissions.request must run synchronously in click stack before any IPC');
  const updated = await reqPromise;
  assert.equal(updated.id, 'gesture-site');
  assert.equal(updated.granted, true);

  // Unregistered siteId must reject without invoking page.permissions.request
  events.length = 0;
  await assert.rejects(client.request('unregistered-site'));
  assert.equal(events.includes('page.permissions.request'), false);
});
'''


class TestReq2026122505PluginSdkAndAssembly(unittest.TestCase):
    def test_sdk_plugin_metadata_exports_and_zero_brand(self) -> None:
        pkg = json.loads((SDK_PLUGIN_DIR / "package.json").read_text(encoding="utf-8"))
        self.assertEqual(pkg["version"], "0.2.0")
        self.assertFalse(pkg.get("dependencies"), "@ops-platform/plugin-sdk must keep zero runtime dependencies")

        brand_re = re.compile(r"\b(?:" + "|".join(FORBIDDEN_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for root in (SDK_PLUGIN_DIR, PUB_EXT_DIR):
            for file in root.rglob("*"):
                if not file.is_file() or file.suffix not in (".mjs", ".js", ".ts", ".json", ".html", ".css", ".md", ".py"):
                    continue
                text = file.read_text(encoding="utf-8")
                self.assertIsNone(
                    brand_re.search(text),
                    f"Brand keyword leaked into {file.relative_to(REPO_ROOT)}",
                )

    def test_node_sdk_unit_and_locked_acceptance_suite(self) -> None:
        node = shutil.which("node")
        self.assertIsNotNone(node, "node executable is required to run plugin SDK acceptance tests")

        # 1. Run existing + new SDK unit tests
        unit_files = sorted(str(p) for p in (SDK_PLUGIN_DIR / "test").glob("*.test.mjs"))
        self.assertTrue(unit_files, "Expected sdk/plugin/test/*.test.mjs tests")
        proc_unit = subprocess.run(
            [node, "--test", *unit_files],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
        )
        if proc_unit.returncode != 0:
            self.fail(f"sdk/plugin unit tests failed:\n{proc_unit.stdout}\n{proc_unit.stderr}")

        # 2. Run locked REQ-20261225-05 behavioral tests directly against sdk/plugin/index.mjs
        temp_test = SDK_PLUGIN_DIR / ".acceptance_req_20261225_05.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_SCRIPT, encoding="utf-8")
        try:
            proc_acc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(SDK_PLUGIN_DIR),
                capture_output=True,
                text=True,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc_acc.returncode != 0:
            self.fail(f"Locked plugin-sdk 0.2.0 acceptance tests failed:\n{proc_acc.stdout}\n{proc_acc.stderr}")

    def test_public_extension_packaging_and_release_checks(self) -> None:
        pack_cmd = [sys.executable, str(PACK_SCRIPT), "--check"]
        release_path = REPO_ROOT / "frontend" / "frontend" / "public" / "review-extension.json"
        ext_root = REPO_ROOT / "frontend" / "extensions"
        manifests = sorted(ext_root.glob("*/assembly.json")) if ext_root.is_dir() else []
        if release_path.is_file() and len(manifests) == 1:
            release_meta = json.loads(release_path.read_text(encoding="utf-8"))
            if release_meta.get("namespaces"):
                pack_cmd = [sys.executable, str(PACK_SCRIPT), "--modules", str(manifests[0]), "--check"]
        for cmd in (
            pack_cmd,
            [sys.executable, str(BEE_ASSETS_SCRIPT), "--source"],
            [sys.executable, "-m", "unittest", "discover", "-s", str(PUB_EXT_DIR / "test"), "-v"],
        ):
            proc = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True, text=True)
            if proc.returncode != 0:
                self.fail(f"Command {cmd} failed:\n{proc.stdout}\n{proc.stderr}")

    def test_assembly_deterministic_merge_and_rejects_forbidden_permissions_and_duplicate_ns(self) -> None:
        pack = runpy.run_path(str(PACK_SCRIPT))
        self.assertIn("package", pack)

        with tempfile.TemporaryDirectory(prefix="req_20261225_05_asm_") as tmp:
            root = Path(tmp).resolve()
            mod_a = root / "mod_a"
            mod_b = root / "mod_b"
            mod_a.mkdir()
            mod_b.mkdir()
            (mod_a / "entry.mjs").write_text(
                "export default { namespace: 'demo_alpha', requiresDeviceBinding: false, async handleMessage() { return { ok: 1 }; } };\n",
                encoding="utf-8",
            )
            (mod_a / "content.js").write_text("console.log('alpha');\n", encoding="utf-8")
            (mod_b / "entry.mjs").write_text(
                "export default { namespace: 'demo_beta', requiresDeviceBinding: false, async handleMessage() { return { ok: 2 }; } };\n",
                encoding="utf-8",
            )

            valid_cfg = root / "assembly.json"
            valid_cfg.write_text(
                json.dumps(
                    {
                        "version": "0.3.1",
                        "modules": [
                            {
                                "namespace": "demo_alpha",
                                "root": str(mod_a),
                                "entry": "entry.mjs",
                                "files": ["entry.mjs", "content.js"],
                                "optional_host_permissions": ["https://shop-a.example.invalid/*"],
                                "content_scripts": [
                                    {"matches": ["https://shop-a.example.invalid/*"], "js": ["content.js"]}
                                ],
                            },
                            {
                                "namespace": "demo_beta",
                                "root": str(mod_b),
                                "entry": "entry.mjs",
                                "files": ["entry.mjs"],
                                "optional_host_permissions": ["https://shop-b.example.invalid/*"],
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )

            data1, build1, meta1 = pack["package"](modules_manifest=valid_cfg)
            data2, build2, meta2 = pack["package"](modules_manifest=valid_cfg)
            self.assertEqual(data1, data2, "Assembled unified extension ZIP must be byte-for-byte deterministic")
            self.assertEqual(build1, build2)
            self.assertEqual(meta1, meta2)
            self.assertEqual(build1["version"], "0.3.1")
            self.assertEqual(meta1["sha256"], hashlib.sha256(data1).hexdigest())

            with zipfile.ZipFile(Path(tmp) / "out.zip", "w") as _:
                pass
            out_zip = Path(tmp) / "out.zip"
            out_zip.write_bytes(data1)
            with zipfile.ZipFile(out_zip) as zf:
                names = set(zf.namelist())
                self.assertIn("modules.mjs", names)
                self.assertIn("modules/demo_alpha/entry.mjs", names)
                self.assertIn("modules/demo_alpha/content.js", names)
                self.assertIn("modules/demo_beta/entry.mjs", names)
                manifest = json.loads(zf.read("manifest.json"))
                self.assertEqual(manifest["version"], "0.3.1")
                self.assertEqual(
                    sorted(manifest.get("optional_host_permissions", [])),
                    ["https://shop-a.example.invalid/*", "https://shop-b.example.invalid/*"],
                )
                self.assertEqual(manifest["permissions"], ["alarms"])

            # Forbidden assemblies must all be rejected
            bad_cases = [
                # Wildcard all URLs
                {
                    "version": "0.3.1",
                    "modules": [
                        {
                            "namespace": "bad_wild",
                            "root": str(mod_b),
                            "entry": "entry.mjs",
                            "files": ["entry.mjs"],
                            "optional_host_permissions": ["<all_urls>"],
                        }
                    ],
                },
                # Extra permissions field attempt
                {
                    "version": "0.3.1",
                    "modules": [
                        {
                            "namespace": "bad_perm",
                            "root": str(mod_b),
                            "entry": "entry.mjs",
                            "files": ["entry.mjs"],
                            "permissions": ["cookies"],
                        }
                    ],
                },
                # Duplicate namespace
                {
                    "version": "0.3.1",
                    "modules": [
                        {"namespace": "dup_ns", "root": str(mod_a), "entry": "entry.mjs", "files": ["entry.mjs"]},
                        {"namespace": "dup_ns", "root": str(mod_b), "entry": "entry.mjs", "files": ["entry.mjs"]},
                    ],
                },
                # Path traversal
                {
                    "version": "0.3.1",
                    "modules": [
                        {"namespace": "bad_path", "root": str(mod_b), "entry": "../mod_a/entry.mjs", "files": ["../mod_a/entry.mjs"]},
                    ],
                },
            ]
            for idx, bad in enumerate(bad_cases):
                bad_cfg = root / f"bad_{idx}.json"
                bad_cfg.write_text(json.dumps(bad), encoding="utf-8")
                with self.subTest(bad_case=idx), self.assertRaises((SystemExit, ValueError)):
                    pack["package"](modules_manifest=bad_cfg)


if __name__ == "__main__":
    unittest.main()
