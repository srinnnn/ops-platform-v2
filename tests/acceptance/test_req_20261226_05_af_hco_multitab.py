"""Locked acceptance tests for REQ-20261226-05: AF/HCO extension multi-tab Pioneer live probe & 0.4.1 bundle."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
EXT_DIR = REPO_ROOT / "frontend" / "extensions" / "af-hco"
PUBLIC_DIR = REPO_ROOT / "frontend" / "frontend" / "public"

NODE_ACCEPTANCE_TEST = r'''import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {connectPioneer, origins, pioneer} from '../pioneer-api.mjs';

const script = readFileSync(new URL('../pioneer-content.js', import.meta.url), 'utf8');
const sender = {id: 'worker'};

function createContentListener(fetchFn, origin = pioneer, top = true) {
  let listener;
  const window = {};
  window.top = top ? window : {};
  const runtime = {id: sender.id, onMessage: {addListener(fn) { listener = fn; }}};
  runInNewContext(script, {window, location: {origin}, chrome: {runtime}, fetch: fetchFn, AbortController});
  return listener;
}

test('REQ-20261226-05 skips stale/discarded Pioneer tabs and binds to the live ready tab', async t => {
  const readyListener = createContentListener(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      success: true,
      data: {
        tenantCode: 'ANF',
        baseInfo: {bizId: 'P34816', storeCode: 'ANF0S01'},
        baseLimit: {limitStoreCode: true, storeCode: 'ANF0S01', stores: [{storeCode: 'ANF0S01'}]},
      },
    }),
  }));

  const sentTabs = [];
  globalThis.chrome = {
    permissions: {async contains(sites) { assert.deepEqual(sites.origins, origins); return true; }},
    tabs: {
      async query({url}) {
        assert.equal(url, pioneer + '/*');
        return [
          {id: 101, active: true, discarded: true, url: pioneer + '/dashboard'},
          {id: 102, active: true, discarded: false, url: pioneer + '/dashboard#old'},
          {id: 103, active: false, discarded: false, url: pioneer + '/dashboard'},
        ];
      },
      async sendMessage(tabId, message, options) {
        assert.deepEqual(options, {frameId: 0});
        sentTabs.push({tabId, ping: !!message.ping});
        if (tabId === 102) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        if (tabId === 103) {
          return new Promise(resolve => {
            if (!readyListener(message, sender, resolve)) resolve(undefined);
          });
        }
        throw new Error('Unexpected tab ' + tabId);
      },
    },
  };
  t.after(() => { delete globalThis.chrome; });

  const api = await connectPioneer('ANF0S01');
  const detail = await api.detail('P34816');
  assert.equal(detail.baseInfo.bizId, 'P34816');
  // Discarded tab 101 must never be messaged; stale tab 102 probed then skipped; live tab 103 bound & queried
  assert.equal(sentTabs.some(x => x.tabId === 101), false);
  assert.deepEqual(sentTabs, [
    {tabId: 102, ping: true},
    {tabId: 103, ping: true},
    {tabId: 103, ping: false},
  ]);
});

test('REQ-20261226-05 reports clear refresh hint when all Pioneer tabs lack content script', async t => {
  globalThis.chrome = {
    permissions: {async contains() { return true; }},
    tabs: {
      async query() { return [{id: 201, active: true, discarded: false, url: pioneer + '/dashboard'}]; },
      async sendMessage() { throw new Error('Could not establish connection. Receiving end does not exist.'); },
    },
  };
  t.after(() => { delete globalThis.chrome; });

  await assert.rejects(connectPioneer('ANF0S01'), /刷新/);
});

test('REQ-20261226-05 rejects untrusted ping senders and never runs fetch on ping', () => {
  const listener = createContentListener(assert.fail);
  assert.equal(listener({kind: 'af-hco-pioneer', id: 'p1', ping: true}, {id: 'other'}, assert.fail), false);
  assert.equal(listener({kind: 'af-hco-pioneer', id: 'p2', ping: true}, {...sender, tab: {id: 1}}, assert.fail), false);
  let replied;
  const handled = listener({kind: 'af-hco-pioneer', id: 'p3', ping: true}, sender, v => { replied = v; });
  assert.equal(handled, true);
  assert.deepEqual(structuredClone(replied), {ok: true});
});
'''


class TestREQ2026122605AfHcoExtensionMultiTab(unittest.TestCase):
    def test_assembly_and_bundled_zip_are_0_4_1_with_verified_sha256(self) -> None:
        assembly = json.loads((EXT_DIR / "assembly.json").read_text(encoding="utf-8"))
        self.assertEqual(assembly.get("version"), "0.4.1")

        meta_path = PUBLIC_DIR / "review-extension.json"
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        self.assertEqual(meta.get("version"), "0.4.1")

        ext_assets_dir = PUBLIC_DIR / "assets" / "review-extension"
        zips = sorted(ext_assets_dir.glob("Review-SIT-*.zip"))
        self.assertEqual(len(zips), 1, f"Expected exactly one bundled extension ZIP, found: {zips}")
        self.assertIn("0.4.1", zips[0].name)

        actual_sha = hashlib.sha256(zips[0].read_bytes()).hexdigest()
        # Check either file_sha256 or filename prefix matches actual digest
        self.assertIn(actual_sha[:12], zips[0].name)
        if "sha256" in meta:
            self.assertEqual(meta["sha256"], actual_sha)

    def test_locked_node_multitab_pioneer_acceptance(self) -> None:
        node = shutil.which("node")
        if not node:
            self.skipTest("node runtime not available")
        temp_test = EXT_DIR / "test" / ".acceptance_req_20261226_05.test.mjs"
        temp_test.write_text(NODE_ACCEPTANCE_TEST, encoding="utf-8")
        try:
            proc = subprocess.run(
                [node, "--test", str(temp_test)],
                cwd=str(EXT_DIR),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
            )
        finally:
            temp_test.unlink(missing_ok=True)
        if proc.returncode != 0:
            self.fail(
                f"Locked REQ-20261226-05 Node acceptance test failed (exit {proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )


if __name__ == "__main__":
    unittest.main()
