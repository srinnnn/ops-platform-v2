"""Only synthetic identities and newly created private temporary directories."""
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import device_identity as store
from private_data import ensure_private_data_dir


@unittest.skipUnless(os.name == "nt", "真实 DPAPI 往返需要 Windows")
class DeviceIdentityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = ensure_private_data_dir(Path(self.temp.name) / "agent" / "data")
        self.now = datetime(2030, 1, 1, tzinfo=timezone.utc)
        self.identity = store.DeviceIdentity(
            origin=store.SIT_ORIGIN, resource_id="synthetic-device", resource_generation=1,
            employee_id="synthetic-employee", brand_id="synthetic-brand",
            application_id="synthetic-app", task_id="synthetic-task",
            expires_at=self.now + timedelta(hours=1), device_bearer="synthetic-secret-DO-NOT-LOG")
        self.path = self.data / store._FILENAME

    def save(self, identity=None):
        store.save_device_identity(self.data, identity or self.identity, now=self.now)

    def load(self, now=None):
        return store.load_device_identity(self.data, now=now or self.now)

    def test_real_current_user_dpapi_roundtrip_and_ciphertext_only(self):
        self.save()
        self.assertEqual(self.load(), self.identity)
        contents = self.path.read_bytes()
        for value in (self.identity.device_bearer, self.identity.employee_id, store.SIT_ORIGIN):
            self.assertNotIn(value.encode(), contents)
        self.assertEqual(set(p.name for p in self.data.iterdir()),
                         {".ops-agent-created.json", store._FILENAME})

    def test_repr_does_not_expose_bearer(self):
        self.assertNotIn(self.identity.device_bearer, repr(self.identity))

    def test_basic_device_connection_has_no_invented_business_scope(self):
        identity = replace(self.identity, brand_id=None, application_id=None, task_id=None)
        self.save(identity)
        actual = self.load()
        self.assertEqual(actual, identity)
        self.assertIsNone(actual.brand_id)
        self.assertIsNone(actual.application_id)
        self.assertIsNone(actual.task_id)

    def test_partial_scope_is_rejected_on_save_and_load(self):
        for absent in ("brand_id", "application_id", "task_id"):
            identity = replace(self.identity, **{absent: None})
            with self.assertRaises(store.DeviceIdentityError):
                self.save(identity)
            payload = dict(identity.__dict__, expires_at=identity.expires_at.isoformat())
            self._encrypted_payload(json.dumps(payload))
            with self.assertRaises(store.DeviceIdentityError):
                self.load()

    def test_basic_connection_still_requires_employee_resource_and_expiry(self):
        identity = replace(self.identity, brand_id=None, application_id=None, task_id=None)
        for change in ({"employee_id": ""}, {"resource_id": ""}, {"resource_generation": 0},
                       {"expires_at": self.now}, {"device_bearer": ""}):
            with self.assertRaises(store.DeviceIdentityError):
                self.save(replace(identity, **change))

    def test_overwrite_is_atomic_and_failure_preserves_previous_identity(self):
        self.save()
        old = self.path.read_bytes()
        with mock.patch.object(store.os, "replace", side_effect=OSError("synthetic-secret-DO-NOT-LOG")):
            with self.assertRaises(store.DeviceIdentityError) as caught:
                self.save(replace(self.identity, task_id="synthetic-new"))
        self.assertNotIn(self.identity.device_bearer, str(caught.exception))
        self.assertEqual(self.path.read_bytes(), old)
        self.assertEqual(self.load(), self.identity)
        self.assertFalse(list(self.data.glob(".device-identity-*.tmp")))
        self.save(replace(self.identity, task_id="synthetic-new"))
        self.assertEqual(self.load().task_id, "synthetic-new")

    def test_plaintext_never_written_even_before_atomic_replace(self):
        original = store.os.replace
        def inspect(source, target):
            value = Path(source).read_bytes()
            self.assertTrue(value.startswith(store._HEADER))
            self.assertNotIn(self.identity.device_bearer.encode(), value)
            self.assertNotIn(b'"device_bearer"', value)
            original(source, target)
        with mock.patch.object(store.os, "replace", side_effect=inspect):
            self.save()

    def test_invalid_identity_fields_fail_without_exposing_values(self):
        for name, value in (
            ("origin", "https://other.invalid"), ("origin", "http://rscsiyu-sit.baozun.com"),
            ("origin", store.SIT_ORIGIN + "/"), ("resource_generation", True),
            ("resource_generation", 0), ("resource_generation", -1),
            ("resource_id", "../other"), ("employee_id", ""), ("brand_id", "a" * 129),
            ("application_id", None), ("task_id", "bad\nvalue"),
            ("expires_at", self.now), ("expires_at", self.now.replace(tzinfo=None)),
            ("device_bearer", "synthetic-secret-DO-NOT-LOG\n"), ("device_bearer", ""),
        ):
            with self.subTest(field=name, kind=type(value).__name__):
                with self.assertRaises(store.DeviceIdentityError) as caught:
                    self.save(replace(self.identity, **{name: value}))
                self.assertNotIn(self.identity.device_bearer, str(caught.exception))
        self.assertFalse(self.path.exists())

    def test_non_identity_and_naive_clock_are_rejected(self):
        with self.assertRaises(store.DeviceIdentityError):
            store.save_device_identity(self.data, {"device_bearer": self.identity.device_bearer}, now=self.now)
        with self.assertRaises(store.DeviceIdentityError):
            store.save_device_identity(self.data, self.identity, now=self.now.replace(tzinfo=None))

    def test_missing_file_fails_and_remove_is_idempotent(self):
        with self.assertRaises(store.DeviceIdentityError):
            self.load()
        store.remove_device_identity(self.data)
        self.assertTrue(self.data.is_dir())

    def test_expired_identity_is_not_loaded_or_deleted(self):
        self.save()
        with self.assertRaises(store.DeviceIdentityError):
            self.load(now=self.identity.expires_at)
        self.assertTrue(self.path.is_file())

    def test_explicit_non_utc_timezone_roundtrip(self):
        identity = replace(self.identity, expires_at=self.identity.expires_at.astimezone(timezone(timedelta(hours=8))))
        self.save(identity)
        self.assertEqual(self.load(), identity)

    def test_bad_ciphertext_and_oversize_are_rejected(self):
        self.save()
        original = self.path.read_bytes()
        for data in (b"", b"not ciphertext", store._HEADER + b"broken", original[:-5], b"x" * 65537):
            with self.subTest(length=len(data)):
                self.path.write_bytes(data)
                with self.assertRaises(store.DeviceIdentityError) as caught:
                    self.load()
                self.assertNotIn(self.identity.device_bearer, str(caught.exception))

    def _encrypted_payload(self, payload):
        self.path.write_bytes(store._HEADER + store._dpapi(payload.encode()))

    def test_unknown_missing_duplicate_fields_in_protected_payload_are_rejected(self):
        payload = dict(self.identity.__dict__, expires_at=self.identity.expires_at.isoformat())
        variants = [json.dumps(dict(payload, extra="unknown")),
                    json.dumps({k: v for k, v in payload.items() if k != "task_id"}),
                    '{"origin":"wrong",' + json.dumps(payload)[1:]]
        for value in variants:
            self._encrypted_payload(value)
            with self.assertRaises(store.DeviceIdentityError):
                self.load()

    def test_decrypted_field_types_and_origin_are_revalidated(self):
        payload = dict(self.identity.__dict__, expires_at=self.identity.expires_at.isoformat())
        for change in ({"origin": "https://wrong.invalid"}, {"expires_at": "2030-01-01T01:00:00"},
                       {"resource_generation": True}, {"device_bearer": None}):
            self._encrypted_payload(json.dumps(dict(payload, **change)))
            with self.assertRaises(store.DeviceIdentityError):
                self.load()

    def test_dpapi_failure_including_other_user_failure_fails_closed(self):
        self.save()
        old = self.path.read_bytes()
        # Models Windows refusing a blob for a different user; no user is created or impersonated.
        with mock.patch.object(store, "_dpapi", side_effect=OSError(self.identity.device_bearer)):
            for action in (self.load, self.save):
                with self.assertRaises(store.DeviceIdentityError) as caught:
                    action()
                self.assertNotIn(self.identity.device_bearer, str(caught.exception))
        self.assertEqual(self.path.read_bytes(), old)

    def test_unknown_directory_and_changed_owner_marker_are_refused(self):
        unknown = Path(self.temp.name) / "not-owned"
        unknown.mkdir()
        for directory in (unknown, self.data):
            if directory == self.data:
                marker = self.data / ".ops-agent-created.json"
                contents = json.loads(marker.read_text())
                contents["owner_sid"] = "synthetic-not-the-current-owner"
                marker.write_text(json.dumps(contents))
            for action in (lambda: store.save_device_identity(directory, self.identity, now=self.now),
                           lambda: store.load_device_identity(directory, now=self.now),
                           lambda: store.remove_device_identity(directory)):
                with self.assertRaises(store.DeviceIdentityError):
                    action()
        self.assertFalse((unknown / store._FILENAME).exists())

    def test_missing_directory_is_never_created(self):
        missing = Path(self.temp.name) / "missing"
        with self.assertRaises(store.DeviceIdentityError):
            store.save_device_identity(missing, self.identity, now=self.now)
        self.assertFalse(missing.exists())

    def test_hardlinked_ciphertext_is_refused_by_all_operations(self):
        self.save()
        second = Path(self.temp.name) / "other-identity"
        os.link(self.path, second)
        old = second.read_bytes()
        for action in (self.save, self.load, lambda: store.remove_device_identity(self.data)):
            with self.assertRaises(store.DeviceIdentityError):
                action()
        self.assertEqual(second.read_bytes(), old)

    def test_linked_directory_is_refused(self):
        link = Path(self.temp.name) / "linked"
        # A directory junction needs no symlink privilege on Windows.
        import subprocess
        result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(self.data)],
                                capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode, 0)
        try:
            with self.assertRaises(store.DeviceIdentityError):
                store.save_device_identity(link, self.identity, now=self.now)
        finally:
            link.rmdir()

    def test_removal_preserves_all_other_data(self):
        self.save()
        journal = self.data / "network.db"
        journal.write_bytes(b"synthetic-journal")
        store.remove_device_identity(self.data)
        self.assertFalse(self.path.exists())
        self.assertEqual(journal.read_bytes(), b"synthetic-journal")
        self.assertTrue((self.data / ".ops-agent-created.json").exists())
        store.remove_device_identity(self.data)


class UnsupportedPlatformTests(unittest.TestCase):
    def test_no_plaintext_fallback_on_other_platforms(self):
        with mock.patch.object(store.os, "name", "posix"):
            with self.assertRaises(store.DeviceIdentityError):
                store._dpapi(b"synthetic-only")
            with self.assertRaises(store.DeviceIdentityError):
                store.remove_device_identity("unused")


if __name__ == "__main__":
    unittest.main()
