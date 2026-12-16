import tempfile
import unittest
import os
import json
import base64
import subprocess
from unittest import mock
from pathlib import Path
from private_data import ensure_private_data_dir, reject_linked_children, _ACL_SCRIPT, _trusted_powershell
from browser_control import BrowserControl


class PrivateDataTests(unittest.TestCase):
    def test_acl_verification_timeout_fails_safely(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            with mock.patch("private_data.subprocess.run", side_effect=subprocess.TimeoutExpired("acl", 60)):
                with self.assertRaisesRegex(RuntimeError, "超时"):
                    ensure_private_data_dir(path)
            self.assertFalse(path.exists())

    def test_verify_only_never_recreates_missing_data(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(path, allow_create=False)
            self.assertFalse(path.exists())
            self.assertFalse(path.parent.exists())

    def test_browser_profile_can_be_verified_after_close(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            ensure_private_data_dir(path)
            browser = BrowserControl(path, headless=True)
            try:
                browser.start().new_page().set_content("<title>synthetic</title>")
            finally:
                browser.close()
            self.assertEqual(ensure_private_data_dir(path), path)
            browser = BrowserControl(path, headless=True)
            try:
                page = browser.start().new_page()
                page.set_content("<title>reopened</title>")
                self.assertEqual(page.title(), "reopened")
            finally:
                browser.close()
            self.assertEqual(ensure_private_data_dir(path), path)

    def test_unknown_and_misplaced_capability_rules_are_rejected(self):
        # Inject synthetic access-rule objects into read-only inspection; never
        # change the ACL of a real directory, even a temporary one.
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            ensure_private_data_dir(path)
            (path / "sample").write_text("synthetic", encoding="utf-8")
            browser = BrowserControl(path, headless=True)
            try:
                browser.start().new_page().set_content("<title>synthetic</title>")
            finally:
                browser.close()
            ensure_private_data_dir(path)
            needle = '$childRules = @($childAcl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))'
            cap = "S-1-15-3-1024-1653277547-598600573-1504598449-2187120098-1115546814-1860042162-2924348907-3700367812"
            cases = [("sample", "S-1-1-0", 1, "$false"), ("sample", cap, 1245631, "$false"),
                     ("sample", "S-1-5-32-545", 1, "$false"), ("Network", cap, 1, "$false"),
                     ("Network", cap, 1245631, "$true")]
            for target, sid, mask, inherited in cases:
                injected = needle + ("\n    if ($entry.EndsWith('" + target + "')) { $childRules += [pscustomobject]@{ "
                    "IdentityReference=[pscustomobject]@{Value='" + sid + "'}; IsInherited=" + inherited + "; "
                    "AccessControlType='Allow'; FileSystemRights=" + str(mask) + "; InheritanceFlags='None'; PropagationFlags='None' } }")
                script = _ACL_SCRIPT.replace(needle, injected)
                self.assertNotEqual(script, _ACL_SCRIPT)
                env = dict(os.environ, OPS_AGENT_PRIVATE_DIR=str(path), OPS_AGENT_ACL_MODE="VERIFY", OPS_AGENT_DATA_MODE="BASE")
                result = subprocess.run([_trusted_powershell(), "-NoProfile", "-NonInteractive", "-EncodedCommand",
                                         base64.b64encode(script.encode("utf-16le")).decode("ascii")],
                                        env=env, capture_output=True, timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
                self.assertNotEqual(result.returncode, 0, (target, sid, mask, inherited))
                self.assertIn(b"UNSAFE_DATA_DIRECTORY", result.stderr)
            self.assertEqual(ensure_private_data_dir(path), path)

    def test_restored_review_cache_and_archived_profile_are_verified(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "p4-review"
            ensure_private_data_dir(root, review_profiles=True)
            brand = root / "ac21743329a6a4f80f7be4438c19c5ef"
            cache = brand / "profile" / "Default" / "Cache"
            cache.mkdir(parents=True)
            (cache / "example").write_bytes(b"synthetic")
            archived = brand / "profile.before-restore-1215-184337"
            browser = BrowserControl(brand, headless=True)
            # Generate real Chrome capability rules only inside an isolated fixture.
            try:
                browser.start().new_page().set_content("<title>synthetic</title>")
            finally:
                browser.close()
            (brand / "browser-profile").rename(archived)
            self.assertEqual(ensure_private_data_dir(root, review_profiles=True), root)
            archived.rename(brand / "profile.before-restore-wrong")
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(root, review_profiles=True)

    def test_new_directory_is_created_and_verified(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            self.assertEqual(ensure_private_data_dir(path), path)
            self.assertEqual(ensure_private_data_dir(path), path)
            (path / "synthetic.txt").write_text("test", encoding="utf-8")
            self.assertEqual(ensure_private_data_dir(path), path)

    def test_existing_unverified_directory_is_preserved_and_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            path.mkdir(parents=True)
            sentinel = path / "existing.txt"
            sentinel.write_text("preserve", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(path)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "preserve")

    def test_nested_hardlink_rejected_without_changing_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            profile = root / "profile"
            profile.mkdir()
            outside = root / "synthetic.txt"
            outside.write_text("preserve", encoding="utf-8")
            linked = profile / "linked.txt"
            os.link(outside, linked)
            with self.assertRaises(RuntimeError):
                reject_linked_children(profile)
            self.assertEqual(outside.read_text(encoding="utf-8"), "preserve")
            self.assertTrue(linked.exists())

    def test_changed_ownership_record_is_rejected_and_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            ensure_private_data_dir(path)
            marker = path / ".ops-agent-created.json"
            record = json.loads(marker.read_text(encoding="utf-8"))
            record["owner_sid"] = "S-1-5-18"
            marker.write_text(json.dumps(record), encoding="utf-8")
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(path)
            self.assertEqual(json.loads(marker.read_text(encoding="utf-8"))["owner_sid"], "S-1-5-18")

    def test_unowned_existing_directory_is_rejected_even_if_acl_is_valid(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Agent" / "data"
            ensure_private_data_dir(path)
            marker = path / ".ops-agent-created.json"
            marker.unlink()
            sentinel = path / "existing.txt"
            sentinel.write_text("preserve", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(path)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "preserve")

    def test_copied_marker_does_not_identify_another_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            first = Path(folder) / "first" / "data"
            second = Path(folder) / "second" / "data"
            ensure_private_data_dir(first)
            ensure_private_data_dir(second)
            (second / ".ops-agent-created.json").write_bytes(
                (first / ".ops-agent-created.json").read_bytes())
            with self.assertRaises(RuntimeError):
                ensure_private_data_dir(second)
