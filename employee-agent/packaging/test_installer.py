import tempfile
import unittest
import subprocess
from pathlib import Path
from installer import install, uninstall, upgrade, recover_upgrade, register_system_entry, digest, WindowsUninstallRegistry, launch_installed, prepare_installed_collectors
import json
from unittest.mock import patch
import os


class InstallerTests(unittest.TestCase):
    def test_collector_prepare_reuses_verified_client_without_second_product(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source=base/'source.exe';source.write_bytes(b'synthetic-client');root=base/'app';install(source,root)
            with patch('installer.subprocess.run') as run:
                run.return_value.returncode=0
                prepare_installed_collectors(root)
                run.assert_called_once_with([str(root/'agent.exe'),'--p4-prepare'],cwd=str(root),close_fds=True,creationflags=subprocess.CREATE_NO_WINDOW,timeout=10)

    def test_unknown_prepare_does_not_say_configuration_succeeded(self):
        with tempfile.TemporaryDirectory() as temp:
            base=Path(temp);source=base/'source.exe';source.write_bytes(b'synthetic-client');root=base/'app';install(source,root)
            with patch('installer.subprocess.run',side_effect=subprocess.TimeoutExpired('synthetic',10)) as run:
                with self.assertRaisesRegex(RuntimeError,'尚未确认'):
                    prepare_installed_collectors(root)
                self.assertEqual(run.call_count,1)
    def test_launch_only_verified_payload_without_changing_personal_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"synthetic-client"); install(source, root)
            with patch("installer.subprocess.Popen") as start:
                launch_installed(root)
                start.assert_called_once_with([str(root / "agent.exe")], cwd=str(root), close_fds=True)
            (root / "agent.exe").write_bytes(b"changed")
            with patch("installer.subprocess.Popen") as start:
                with self.assertRaises(RuntimeError):
                    launch_installed(root)
                start.assert_not_called()

    def test_launch_rejects_unfinished_upgrade_and_missing_installation(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"synthetic-client"); install(source, root)
            (root / "upgrade-pending.json").write_text("synthetic-pending")
            with patch("installer.subprocess.Popen") as start:
                with self.assertRaises(RuntimeError):
                    launch_installed(root)
                start.assert_not_called()
            (root / "upgrade-pending.json").unlink()
            (root / "installation.json").unlink()
            with self.assertRaises(RuntimeError):
                launch_installed(root)

    def test_backup_publish_failure_preserves_old_and_is_retryable(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root)
            source.write_bytes(b"new")
            with patch("installer.os.rename", side_effect=OSError("synthetic interruption")):
                with self.assertRaises(OSError):
                    upgrade(source, root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")
            self.assertEqual(upgrade(source, root), "升级完成")

    def test_publish_never_replaces_existing_file(self):
        from installer import publish_new
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "existing"
            target.write_bytes(b"keep")
            with self.assertRaises(FileExistsError):
                publish_new(target, b"different")
            self.assertEqual(target.read_bytes(), b"keep")

    def test_recovery_never_overwrites_foreign_marker(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root); old = digest(root / "agent.exe")
            source.write_bytes(b"new"); upgrade(source, root); new = digest(root / "agent.exe")
            journal = root / "upgrade-pending.json"
            journal.write_text(json.dumps({"old": old, "new": new}), encoding="utf-8")
            marker = root / "installation.json"
            marker.write_text("foreign data", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                recover_upgrade(root)
            self.assertEqual(marker.read_text(encoding="utf-8"), "foreign data")
            self.assertEqual((root / "agent.exe").read_bytes(), b"new")

    def test_uninstall_registration_failure_can_be_retried(self):
        class FakeRegistry:
            def __init__(self): self.fail = True
            def assert_owned(self): pass
            def unregister(self):
                if self.fail: raise OSError("synthetic registry error")
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"client"); install(source, root)
            registry = FakeRegistry()
            with self.assertRaises(OSError):
                uninstall(root, registry)
            self.assertTrue((root / "uninstall-pending.json").exists())
            registry.fail = False
            self.assertEqual(uninstall(root, registry), "卸载完成，个人数据已保留")
            self.assertFalse((root / "uninstall-pending.json").exists())

    def test_upgrade_and_recover(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root)
            old_hash = digest(root / "agent.exe")
            source.write_bytes(b"new")
            self.assertEqual(upgrade(source, root), "升级完成")
            self.assertEqual((root / "agent.exe").read_bytes(), b"new")
            backup = root / ("agent.previous." + old_hash + ".exe")
            self.assertEqual(backup.read_bytes(), b"old")
            new_hash = digest(root / "agent.exe")
            (root / "upgrade-pending.json").write_text(json.dumps({"old": old_hash, "new": new_hash}), encoding="utf-8")
            recover_upgrade(root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")
            uninstall(root)
            self.assertEqual(backup.read_bytes(), b"old")

    def test_multiple_upgrades_preserve_prior_versions(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"one"); install(source, root)
            for payload in (b"two", b"three"):
                source.write_bytes(payload)
                self.assertEqual(upgrade(source, root), "升级完成")
            self.assertEqual((root / "agent.exe").read_bytes(), b"three")
            self.assertEqual(len(list(root.glob("agent.previous.*.exe"))), 2)

    def test_interrupted_upgrade_rolls_back(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root); source.write_bytes(b"new")
            replace = os.replace; calls = []
            def failing(a, b):
                calls.append((a, b))
                if len(calls) == 2:
                    raise OSError("synthetic failure")
                return replace(a, b)
            with patch("installer.os.replace", side_effect=failing):
                with self.assertRaises(OSError):
                    upgrade(source, root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")
            self.assertFalse((root / "upgrade-pending.json").exists())
            self.assertEqual(upgrade(source, root), "升级完成")

    def test_invalid_recovery_path_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root)
            (root / "upgrade-pending.json").write_text(json.dumps({"old": "../" * 21 + "x", "new": "a" * 64}), encoding="utf-8")
            with self.assertRaises(RuntimeError):
                recover_upgrade(root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")

    def test_invalid_installed_hash_cannot_construct_backup_path(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root)
            (root / "installation.json").write_text(json.dumps({"name": "agent.exe", "sha256": "../" * 21 + "x"}), encoding="utf-8")
            source.write_bytes(b"new")
            with self.assertRaises(RuntimeError): upgrade(source, root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")

    def test_uninstall_registration_fake(self):
        class Fake:
            def register(self, path): self.path = path
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); root = base / "app"; source = base / "source.exe"
            source.write_bytes(b"client"); install(source, root)
            setup = base / "setup.exe"; setup.write_bytes(b"installer")
            registry = Fake(); register_system_entry(root, setup, registry)
            self.assertEqual(registry.path.read_bytes(), b"installer")

    def test_registry_refuses_unowned_entry(self):
        class Key:
            def __enter__(self): return self
            def __exit__(self, *_): return False
        with patch("installer.winreg.OpenKey", return_value=Key()), \
             patch("installer.winreg.QueryValueEx", return_value=("unrelated", 1)), \
             patch("installer.winreg.CreateKey") as create, \
             patch("installer.winreg.DeleteKey") as delete:
            with self.assertRaises(RuntimeError):
                WindowsUninstallRegistry().register(Path("C:/synthetic.exe"))
            with self.assertRaises(RuntimeError):
                WindowsUninstallRegistry().unregister()
            create.assert_not_called()
            delete.assert_not_called()

    def test_uninstall_conflict_preserves_client(self):
        class Foreign:
            def assert_owned(self): raise RuntimeError("foreign entry")
            def unregister(self): raise AssertionError("must not unregister")
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"original"); install(source, root)
            with self.assertRaises(RuntimeError):
                uninstall(root, Foreign())
            self.assertEqual((root / "agent.exe").read_bytes(), b"original")
            self.assertTrue((root / "installation.json").exists())

    def test_linked_upgrade_record_and_backup_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp); source = base / "source.exe"; root = base / "app"
            source.write_bytes(b"old"); install(source, root)
            old = digest(root / "agent.exe")
            external = base / "external"
            external.write_text(json.dumps({"old": old, "new": "a" * 64}), encoding="utf-8")
            journal = root / "upgrade-pending.json"
            os.link(external, journal)
            with self.assertRaises(RuntimeError): recover_upgrade(root)
            self.assertTrue(external.exists())
            journal.unlink()
            journal.write_text(json.dumps({"old": old, "new": "a" * 64}), encoding="utf-8")
            os.link(root / "agent.exe", root / ("agent.previous." + old + ".exe"))
            with self.assertRaises(RuntimeError): recover_upgrade(root)
            self.assertEqual((root / "agent.exe").read_bytes(), b"old")
    def test_junction_install_root_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            target = base / "target"
            target.mkdir()
            link = base / "link"
            source = base / "source.exe"
            source.write_bytes(b"synthetic")
            result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True)
            self.assertEqual(result.returncode, 0)
            try:
                with self.assertRaises(ValueError):
                    install(source, link / "app")
                self.assertEqual(list(target.iterdir()), [])
            finally:
                link.rmdir()

    def test_install_reinstall_and_uninstall_preserve_data(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "source.exe"
            source.write_bytes(b"synthetic executable")
            root = base / "app"
            self.assertEqual(install(source, root), "安装完成")
            self.assertEqual(install(source, root), "已安装")
            personal = root / "browser-profile" / "synthetic.txt"
            personal.parent.mkdir()
            personal.write_text("personal", encoding="utf-8")
            uninstall(root)
            self.assertTrue(personal.exists())
            self.assertFalse((root / "agent.exe").exists())

    def test_existing_files_and_modified_binary_are_preserved(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "source.exe"
            source.write_bytes(b"one")
            root = base / "app"
            root.mkdir()
            target = root / "agent.exe"
            target.write_bytes(b"other")
            with self.assertRaises(RuntimeError):
                install(source, root)
            self.assertEqual(target.read_bytes(), b"other")
            target.unlink()
            install(source, root)
            target.write_bytes(b"modified")
            with self.assertRaises(RuntimeError):
                uninstall(root)
            self.assertEqual(target.read_bytes(), b"modified")


if __name__ == "__main__":
    unittest.main()
