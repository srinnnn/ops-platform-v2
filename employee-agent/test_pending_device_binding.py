"""Current-user DPAPI with synthetic approval proofs and private temporary data."""
from dataclasses import replace
import io
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import traceback
import unittest
from unittest import mock

import pending_device_binding as store
from private_data import ensure_private_data_dir
from sit_device_client import begin_binding, SITDeviceClient, DeviceClientError
from device_identity import SIT_ORIGIN
import urllib.error


@unittest.skipUnless(os.name == "nt", "真实 DPAPI 需要 Windows")
class PendingBindingStorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = ensure_private_data_dir(Path(self.temp.name) / "agent" / "data")
        self.pending = begin_binding("合成设备")
        self.path = self.data / store._FILENAME

    def save(self):
        store.save_pending_binding(self.data, self.pending)

    def load(self):
        return store.load_pending_binding(self.data)

    def assert_private_failure(self, action):
        with self.assertRaises(store.PendingBindingStorageError) as caught:
            action()
        self.assertNotIn(self.pending.proof, "".join(traceback.format_exception(caught.exception)))
        return caught.exception

    def encrypt_payload(self, value):
        self.path.write_bytes(store._HEADER + store._dpapi(value.encode()))

    def test_real_dpapi_roundtrip_recovers_identical_proof_and_url_after_restart(self):
        self.save()
        self.assertEqual(self.load(), self.pending)
        self.assertEqual(self.load().proof, self.pending.proof)
        self.assertEqual(self.load().runtime_version, "0.2.0")
        self.assertNotIn(self.pending.proof, repr(self.load()))
        # Only ciphertext persists, never a cached plaintext proof or JSON.
        disk = self.path.read_bytes()
        for value in (self.pending.proof, self.pending.approval_url, self.pending.challenge):
            self.assertNotIn(value.encode(), disk)
        self.assertEqual({item.name for item in self.data.iterdir()},
                         {".ops-agent-created.json", store._FILENAME})

    def test_temporary_file_also_contains_only_ciphertext(self):
        original = store.os.replace
        def inspect(source, destination):
            data = Path(source).read_bytes()
            self.assertTrue(data.startswith(store._HEADER))
            self.assertNotIn(self.pending.proof.encode(), data)
            self.assertNotIn(b'"proof"', data)
            original(source, destination)
        with mock.patch.object(store.os, "replace", side_effect=inspect):
            self.save()

    def test_replace_failure_preserves_original_and_cleans_own_ciphertext_temp(self):
        self.save()
        old = self.path.read_bytes()
        another = begin_binding("另一合成设备")
        with mock.patch.object(store.os, "replace", side_effect=OSError(self.pending.proof)):
            self.assert_private_failure(lambda: store.save_pending_binding(self.data, another))
        self.assertEqual(self.path.read_bytes(), old)
        self.assertEqual(self.load(), self.pending)
        self.assertFalse(list(self.data.glob(".pending-device-binding-*.tmp")))

    def test_invalid_pending_never_overwrites_previous(self):
        self.save()
        original = self.path.read_bytes()
        for value in (None, {"proof": self.pending.proof}, replace(self.pending, proof="bad"),
                      replace(self.pending, challenge="x" * 43),
                      replace(self.pending, approval_url="https://wrong.invalid/downloads")):
            self.assert_private_failure(lambda: store.save_pending_binding(self.data, value))
            self.assertEqual(self.path.read_bytes(), original)

    def test_unknown_missing_duplicate_or_invalid_decrypted_fields_are_rejected(self):
        payload = self.pending.__dict__
        values = [json.dumps(dict(payload, unknown=True)), json.dumps({"proof": self.pending.proof}),
                  '{"proof":"bad",' + json.dumps(payload)[1:],
                  json.dumps(dict(payload, approval_url="https://wrong.invalid/downloads")),
                  json.dumps(dict(payload, proof=123)), json.dumps(dict(payload, runtime_version="invalid")),
                  json.dumps({key: value for key, value in payload.items() if key != "runtime_version"})]
        for value in values:
            self.encrypt_payload(value)
            self.assert_private_failure(self.load)

    def test_corrupt_oversize_and_decryption_failure_fail_without_leaking_proof(self):
        for ciphertext in (b"", b"broken", store._HEADER + b"bad", b"x" * 65537):
            self.path.write_bytes(ciphertext)
            self.assert_private_failure(self.load)
        self.save()
        with mock.patch.object(store, "_dpapi", side_effect=OSError(self.pending.proof)):
            self.assert_private_failure(self.load)
            self.assert_private_failure(self.save)

    def test_missing_record_fails_without_creating_replacement_proof(self):
        with mock.patch("sit_device_client.secrets.token_bytes", side_effect=AssertionError("must not regenerate")):
            self.assert_private_failure(self.load)
        self.assertFalse(self.path.exists())

    def test_network_unknown_then_restart_does_not_change_proof_or_runtime(self):
        class Response(io.BytesIO):
            status = 200
            def geturl(self):
                return SIT_ORIGIN + "/api/core/v1/device-bindings/redeem"
        opener = mock.Mock()
        with mock.patch("sit_device_client.urllib.request.build_opener", return_value=opener):
            device = SITDeviceClient()
            self.save()
            opener.open.side_effect = urllib.error.URLError("synthetic-lost-response")
            with self.assertRaises(DeviceClientError):
                device.redeem(self.pending)
            original_request = opener.open.call_args.args[0].data
            restored = self.load()
            before = opener.open.call_count
            with self.assertRaises(DeviceClientError):
                device.redeem(restored, "0.3.0")
            self.assertEqual(opener.open.call_count, before)
            result = {"origin": SIT_ORIGIN, "device_bearer": "synthetic-not-real", "resource_id": "synthetic-r",
                      "resource_generation": 1, "employee_id": "synthetic-e",
                      "expires_at": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()}
            opener.open.side_effect = lambda *args, **kwargs: Response(json.dumps(result).encode())
            device.redeem(restored)
            self.assertEqual(opener.open.call_args.args[0].data, original_request)
            self.assertEqual(json.loads(original_request)["runtime_version"], "0.2.0")

    def test_unknown_missing_and_changed_owner_directories_are_refused(self):
        unknown = Path(self.temp.name) / "unknown"
        unknown.mkdir()
        missing = Path(self.temp.name) / "missing"
        marker = self.data / ".ops-agent-created.json"
        record = json.loads(marker.read_text())
        record["owner_sid"] = "synthetic-other-owner"
        marker.write_text(json.dumps(record))
        for directory in (unknown, missing, self.data):
            for action in (lambda: store.save_pending_binding(directory, self.pending),
                           lambda: store.load_pending_binding(directory),
                           lambda: store.remove_pending_binding(directory)):
                self.assert_private_failure(action)
        self.assertFalse(missing.exists())

    def test_hardlinked_file_is_refused_and_other_link_unmodified(self):
        self.save()
        other = Path(self.temp.name) / "other"
        os.link(self.path, other)
        original = other.read_bytes()
        for action in (self.save, self.load, lambda: store.remove_pending_binding(self.data)):
            self.assert_private_failure(action)
        self.assertEqual(other.read_bytes(), original)

    def test_linked_directory_is_refused(self):
        import subprocess
        link = Path(self.temp.name) / "linked"
        result = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(self.data)],
                                capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode, 0)
        try:
            for action in (lambda: store.save_pending_binding(link, self.pending),
                           lambda: store.load_pending_binding(link),
                           lambda: store.remove_pending_binding(link)):
                self.assert_private_failure(action)
        finally:
            link.rmdir()

    def test_only_pending_file_is_removed(self):
        self.save()
        for name in ("device-identity.dpapi", "network.db", "journal.db"):
            (self.data / name).write_bytes(b"synthetic-preserved")
        store.remove_pending_binding(self.data)
        self.assertFalse(self.path.exists())
        for name in ("device-identity.dpapi", "network.db", "journal.db"):
            self.assertEqual((self.data / name).read_bytes(), b"synthetic-preserved")
        self.assertTrue((self.data / ".ops-agent-created.json").is_file())
        store.remove_pending_binding(self.data)


if __name__ == "__main__":
    unittest.main()
