"""Exercise the assembled public extension in memory, without a browser profile."""
import hashlib
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile


HERE = Path(__file__).resolve().parent
PACK = runpy.run_path(str(HERE.parents[1] / "tools/package-review-extension.py"))


class PublicExtension(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.data, cls.build, cls.metadata = PACK["package"]()
        with zipfile.ZipFile(io.BytesIO(cls.data)) as archive:
            cls.entries = {file: archive.read(file).decode() for file in archive.namelist()}

    def test_only_host_and_public_sdk_are_shipped(self):
        self.assertEqual(self.data, PACK["package"]()[0])
        self.assertEqual(self.metadata["sha256"], hashlib.sha256(self.data).hexdigest())
        self.assertEqual(json.loads(self.entries["build.json"]), self.build)
        digest = hashlib.sha256()
        for name in sorted(set(self.entries) - {"build.json"}):
            digest.update(name.encode() + b"\0" + self.entries[name].encode() + b"\0")
        self.assertEqual(self.build["source_sha256"], digest.hexdigest())
        self.assertEqual(self.build["version"], "0.3.0")
        self.assertEqual(self.build["namespaces"], [])
        self.assertEqual(self.entries["modules.mjs"].strip(), "export const modules = Object.freeze([]);")
        expected = {"manifest.json", "build.json", "worker.mjs", "modules.mjs",
                    "popup.html", "popup.css", "popup.mjs", "options.html", "options.css", "options.mjs"}
        sdk = PACK["SDK"]
        for name in ("index.mjs", "worker.mjs", "vault.mjs", "connection.mjs", "release.mjs",
                     "portal.js", "bridge.mjs", "site-access.mjs"):
            expected.add("sdk/" + name)
            self.assertEqual(self.entries["sdk/" + name], (sdk / name).read_text(encoding="utf8"))
        self.assertEqual(set(self.entries), expected)
        for stem in ("popup", "options"):
            files = re.findall(r'(?:href|src)="([^"]+)"', self.entries[stem + ".html"])
            self.assertEqual(sorted(files), [stem + ".css", stem + ".mjs"])

    def test_only_one_installable_and_matching_build_can_ship(self):
        verify = runpy.run_path(str(HERE.parents[1] / "tools/bee-build-assets.py"))["verify"]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            metadata = root / "src/downloads/chromeRelease.json"
            metadata.parent.mkdir(parents=True)
            metadata.write_text(json.dumps(self.metadata), encoding="utf8")
            for stage in ("public", "dist"):
                output = root / stage
                package = output / self.metadata["path"][1:]
                package.parent.mkdir(parents=True)
                package.write_bytes(self.data)
                release = output / "review-extension.json"
                release.write_text(json.dumps(self.build), encoding="utf8")
                self.assertEqual(verify(root, output), self.metadata["path"])
                for name in ("setup.exe", "setup.MSI", "backup.zip", "template.xlsx", "other.crx"):
                    extra = output / name
                    extra.write_bytes(b"unexpected")
                    with self.assertRaises(ValueError):
                        verify(root, output)
                    extra.unlink()
                release.write_text(json.dumps(dict(self.build, source_sha256="0"*64)), encoding="utf8")
                with self.assertRaises(ValueError):
                    verify(root, output)
                release.write_text(json.dumps(self.build), encoding="utf8")
                package.write_bytes(self.data + b"changed")
                with self.assertRaises(ValueError):
                    verify(root, output)

    def test_unpacked_sources_cannot_diverge_from_the_download(self):
        checks = runpy.run_path(str(HERE.parents[1] / "tools/bee-build-assets.py"))
        with tempfile.TemporaryDirectory() as temp, zipfile.ZipFile(io.BytesIO(self.data)) as archive:
            host = Path(temp).resolve() / "extension"
            host.mkdir()
            for name in PACK["FILES"]:
                (host / name).write_bytes(archive.read(name))
            with patch.dict(checks["PACK"], SOURCE=host):
                checks["verify_source"](archive)
                (host / "popup.mjs").write_text("// changed", encoding="utf8")
                with self.assertRaisesRegex(ValueError, "popup.mjs"):
                    checks["verify_source"](archive)
            pin = json.loads(checks["SDK_SOURCE"].read_bytes())
            pin["files"]["worker.mjs"] = "0"*64
            changed = host.parent / "changed.json"
            changed.write_text(json.dumps(pin), encoding="utf8")
            with patch.dict(checks["verify_source"].__globals__, SDK_SOURCE=changed):
                with self.assertRaisesRegex(ValueError, "worker.mjs"):
                    checks["verify_source"](archive)

    def test_permission_expansion_and_entry_changes_fail(self):
        manifest = json.loads(self.entries["manifest.json"])
        for change in ({"optional_permissions": ["tabs"]}, {"permissions": ["alarms", "storage"]},
                       {"host_permissions": ["https://example.invalid/*"]}, {"content_scripts": []},
                       {"background": {"service_worker": "other.js"}}, {"version": "1.70000.0"}):
            with self.subTest(change=change), self.assertRaises(SystemExit):
                PACK["check_manifest"]({**manifest, **change})

    def test_installed_pages(self):
        subprocess.run(["node", "--experimental-vm-modules", HERE / "pages.mjs"],
                       input=json.dumps(self.entries).encode(), check=True, timeout=20)


class Assembly(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.root = self.base / "demo"
        self.root.mkdir()
        self.site = "https://shop.example.invalid/*"
        self.module = dict(namespace="demo", root="demo", entry="entry.mjs",
                           files=["entry.mjs", "content.js"], optional_host_permissions=[self.site],
                           content_scripts=[dict(matches=[self.site], js=["content.js"])])
        (self.root / "entry.mjs").write_text(
            "export default {namespace:'demo', async handleMessage(req) {return req.payload;}};",
            encoding="utf8")
        (self.root / "content.js").write_text("// demo", encoding="utf8")

    def pack(self, *modules):
        config = self.base / "assembly.json"
        config.write_text(json.dumps(dict(version="0.3.1", modules=modules)), encoding="utf8")
        return PACK["package"](modules_manifest=config)

    def test_assembled_package_and_portal_bridge(self):
        data, build, meta = self.pack(self.module)
        self.assertEqual((data, build, meta), self.pack(self.module))
        self.assertEqual(build["namespaces"], ["demo"])
        self.assertEqual(hashlib.sha256(data).hexdigest(), meta["sha256"])
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self.assertEqual(json.loads(archive.read("build.json")), build)
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(manifest["version"], "0.3.1")
            self.assertEqual(manifest["permissions"], ["alarms"])
            self.assertEqual(manifest["optional_host_permissions"], [self.site])
            self.assertEqual(manifest["content_scripts"][1],
                             dict(matches=[self.site], js=["modules/demo/content.js"]))
            digest = hashlib.sha256()
            for name in sorted(set(archive.namelist()) - {"build.json"}):
                digest.update(name.encode() + b"\0" + archive.read(name) + b"\0")
            self.assertEqual(build["source_sha256"], digest.hexdigest())
            archive.extractall(self.base / "unpacked")
        subprocess.run(["node", "--input-type=module", "-e", """
            import assert from 'node:assert/strict';
            import {modules} from './modules.mjs';
            const origin = 'https://rscsiyu-sit.baozun.com';
            const events = {}, sent = [], replies = [];
            globalThis.window = {
              addEventListener(name, fn) {events[name] = fn;},
              postMessage(data, target) {replies.push({data, target});}
            };
            window.top = window;
            globalThis.location = {origin};
            globalThis.setInterval = () => 1;
            globalThis.fetch = async () => ({status: 401});
            globalThis.chrome = {runtime: {async sendMessage(message) {
              sent.push(message);
              return {ok: true, data: await modules[0].handleMessage(message)};
            }}};
            await import('./sdk/portal.js');
            const data = {kind: 'OPS_WORKSTATION_RPC_V1', namespace: 'demo', requestId: '1',
                          action: 'run', payload: 12};
            await events.message({source: window, origin, data: {...data, namespace: 'other'}});
            await events.message({source: window, origin, data});
            assert.equal(sent.length, 1);
            assert.equal(sent[0].kind, 'ops-collector-rpc-v1');
            assert.equal(replies[0].target, origin);
            assert.equal(replies[0].data.data, 12);
        """], cwd=self.base / "unpacked", check=True, timeout=20)

    def test_reject_invalid_assembly(self):
        changes = [
            dict(namespace="INVALID"), dict(permissions=["cookies"]), dict(background={}),
            dict(content_security_policy={}), dict(host_permissions=[self.site]),
            dict(entry="missing.mjs"), dict(files=["entry.mjs", "../entry.mjs"]),
            dict(files=["entry.mjs", r"..\entry.mjs"]), dict(files=["entry.mjs", "/content.js"]),
            dict(content_scripts=[dict(matches=[self.site], js=["extra.js"])]),
            dict(content_scripts=[dict(matches=[self.site], js=["content.js"], all_frames=True)]),
        ]
        for pattern in ("<all_urls>", "http://shop.invalid/*", "https://*/*", "*://*/*",
                        "https://*.invalid/*", "https://a.invalid/some/*", "https://user@shop.invalid/*"):
            changes.extend([dict(optional_host_permissions=[pattern]),
                            dict(content_scripts=[dict(matches=[pattern], js=["content.js"])])])
        for change in changes:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.pack({**self.module, **change})
        with self.assertRaises(ValueError):
            self.pack(self.module, self.module)
        (self.root / "content.js").write_bytes(b"x" * (1024**2 + 1))
        with self.assertRaises(ValueError):
            self.pack(self.module)

    def test_reject_symlink(self):
        link = self.root / "linked.js"
        try:
            link.symlink_to(self.root / "content.js")
        except OSError:
            # Windows may require developer mode for real symlinks.
            original = Path.is_symlink
            link.write_bytes(b"")
            with patch.object(Path, "is_symlink", lambda path: path == link or original(path)):
                with self.assertRaisesRegex(ValueError, "links"):
                    self.pack(dict(self.module, files=[*self.module["files"], link.name]))
            return
        with self.assertRaisesRegex(ValueError, "links"):
            self.pack(dict(self.module, files=[*self.module["files"], link.name]))


if __name__ == "__main__":
    unittest.main()
