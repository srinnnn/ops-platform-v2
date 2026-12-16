"""Synthetic transport plus real current-user Windows DPAPI; no SIT requests."""
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import device_identity as identities
import pending_device_binding as pending_store
from private_data import ensure_private_data_dir
from sit_device_client import DeviceBindingNotReady, DeviceClientError, begin_binding
import sit_connection as model


class SyntheticClient:
    def __init__(self):
        self.identity = identities.DeviceIdentity(identities.SIT_ORIGIN, "synthetic-resource", 1,
            "synthetic-employee", None, None, None, datetime.now(timezone.utc)+timedelta(hours=1),
            "opsd.synthetic-connection-identity")
        self.calls = []
        self.fail_redeem = None
        self.fail_read = None
        self.fail_heartbeat = None
        self.ready = True
        self.runtime_version = model.VERSION
        self.revision = 1
        self.state = "REGISTERED"

    def redeem(self, pending, runtime_version):
        self.calls.append(("redeem", pending, runtime_version))
        if self.fail_redeem:
            raise self.fail_redeem
        return self.identity

    def read_status(self, identity):
        self.calls.append(("read", identity))
        if self.fail_read:
            raise self.fail_read
        return dict(resource_id=identity.resource_id, resource_kind="EMPLOYEE_AGENT", resource_generation=1,
                    runtime_version=self.runtime_version, capabilities=["device.heartbeat","device.status"],
                    state=self.state, revision=self.revision, last_heartbeat_at=None)

    def heartbeat(self, identity, body):
        self.calls.append(("heartbeat", identity, dict(body)))
        if body["expected_revision"] != self.revision:
            raise AssertionError("stale revision sent")
        if self.fail_heartbeat:
            raise self.fail_heartbeat
        self.revision += 1
        self.state = "READY" if self.ready else "OFFLINE"
        return dict(resource_id=identity.resource_id, resource_generation=1, revision=self.revision,
                    state=self.state, received_at=body["observed_at"])


@unittest.skipUnless(os.name == "nt", "真实 DPAPI 和文件锁需要 Windows")
class ConnectionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name)/"agent"/"data"
        self.client = SyntheticClient()
        self.connections = []
        self.addCleanup(self.close_connections)

    def close_connections(self):
        for connection in self.connections:
            connection.close()

    def connection(self):
        result = model.Connection(self.data,self.client)
        self.connections.append(result)
        return result

    @mock.patch.dict(os.environ, {"OPS_P4_NESPRESSO_BRAND_ID":"dddddddddddddddddddddddddddddddd","OPS_P4_NESPRESSO_SHOP_ID":"9891"})
    def test_nespresso_restart_resumes_only_original_bound_report_without_polling(self):
        import json
        from hashlib import sha256
        from urllib.parse import urlencode
        from review_startup import binding_id
        with mock.patch.dict(sys.modules, {}):
            sys.modules.pop("review_link", None)
            scope = dict(brand_id='dddddddddddddddddddddddddddddddd', application_id='p4-nespresso-price-review', task_id='a'*32)
            url = 'ops-p4-review://start?' + urlencode(scope)
            proof = 'A'*43
            binding = binding_id(self.client.identity)
            self.client.take_review = mock.Mock(return_value=(url,proof,'original'))
            def online():
                connection = self.connection()
                connection._identity = self.client.identity
                connection._online = True
                return connection
            first = online()
            self.assertEqual(first.take_review(binding), (url,proof))
            grant = dict(scope, resource_id='resource',resource_generation=1,
                         expires_at=(datetime.now(timezone.utc)+timedelta(minutes=15)).isoformat(),
                         device_bearer='synthetic-bearer' * 3)
            with mock.patch.object(model.os, "fsync", side_effect=OSError("interrupted")), self.assertRaises(OSError):
                first.review_grant.save(scope,grant)
            self.assertFalse(first.review_grant.path.exists())
            first.review_grant.save(scope,grant)
            protected = first.review_grant.path.read_bytes()
            self.assertNotIn(b'synthetic-bearer', protected)
            self.assertNotIn(proof.encode(), protected)
            first.close()
            session = sha256(json.dumps([scope['brand_id'],scope['application_id'],'resource',1],separators=(',',':')).encode()).hexdigest()
            journal = self.data / 'p4-sessions' / session / 'assignment.json'
            journal.parent.mkdir(parents=True)
            assignment = dict(scope, execution_id='different')
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','rituals_closed':{'snapshot':{'encrypted':'synthetic'}}})))
            second = online()
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            assignment['execution_id']='original'
            journal.write_text(json.dumps(dict(assignment=assignment)))
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','rituals_closed':{'snapshot':{'encrypted':'synthetic'}}})))
            self.assertEqual(second.take_review(binding), (url,proof))
            self.assertEqual(second.review_grant.payload,grant)
            self.client.take_review.assert_called_once()
            second.review_grant.complete()
            grant['expires_at']='2020-01-01T00:00:00Z'
            second.review_grant.save(scope,grant)
            with mock.patch("review_link.validate_dispatch_link",side_effect=AssertionError("expired record")):
                self.assertIsNone(second.review_grant.restore())
            self.assertFalse(second.review_grant.path.exists())

    @mock.patch.dict(os.environ, {"OPS_P4_AAPE_BRAND_ID":"dddddddddddddddddddddddddddddddd","OPS_P4_AAPE_SHOP_ID":"9891"})
    def test_aape_restart_resumes_only_original_bound_report_without_polling(self):
        import json
        from hashlib import sha256
        from urllib.parse import urlencode
        from review_startup import binding_id
        with mock.patch.dict(sys.modules, {}):
            sys.modules.pop("review_link", None)
            scope = dict(brand_id='dddddddddddddddddddddddddddddddd', application_id='p4-aape-price-verification', task_id='a'*32)
            url = 'ops-p4-review://start?' + urlencode(scope)
            proof = 'A'*43
            binding = binding_id(self.client.identity)
            self.client.take_review = mock.Mock(return_value=(url,proof,'original'))
            def online():
                connection = self.connection()
                connection._identity = self.client.identity
                connection._online = True
                return connection
            first = online()
            self.assertEqual(first.take_review(binding), (url,proof))
            grant = dict(scope, resource_id='resource',resource_generation=1,
                         expires_at=(datetime.now(timezone.utc)+timedelta(minutes=15)).isoformat(),
                         device_bearer='synthetic-bearer' * 3)
            with mock.patch.object(model.os, "fsync", side_effect=OSError("interrupted")), self.assertRaises(OSError):
                first.review_grant.save(scope,grant)
            self.assertFalse(first.review_grant.path.exists())
            first.review_grant.save(scope,grant)
            protected = first.review_grant.path.read_bytes()
            self.assertNotIn(b'synthetic-bearer', protected)
            self.assertNotIn(proof.encode(), protected)
            first.close()
            session = sha256(json.dumps([scope['brand_id'],scope['application_id'],'resource',1],separators=(',',':')).encode()).hexdigest()
            journal = self.data / 'p4-sessions' / session / 'assignment.json'
            journal.parent.mkdir(parents=True)
            assignment = dict(scope, execution_id='different')
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','result_sha256':'d'*64})))
            second = online()
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            assignment['execution_id']='original'
            journal.write_text(json.dumps(dict(assignment=assignment,rituals_closed={'snapshot':True})))
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            journal.write_text(json.dumps(dict(assignment=assignment)))
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','result_sha256':'d'*64})))
            self.assertEqual(second.take_review(binding), (url,proof))
            self.assertEqual(second.review_grant.payload,grant)
            self.client.take_review.assert_called_once()
            second.review_grant.complete()
            grant['expires_at']='2020-01-01T00:00:00Z'
            second.review_grant.save(scope,grant)
            with mock.patch("review_link.validate_dispatch_link",side_effect=AssertionError("expired record")):
                self.assertIsNone(second.review_grant.restore())
            self.assertFalse(second.review_grant.path.exists())

    @mock.patch.dict(os.environ, {})
    def test_biore_restart_resumes_only_original_bound_report_without_polling(self):
        import json
        from hashlib import sha256
        from urllib.parse import urlencode
        from review_startup import binding_id
        with mock.patch.dict(sys.modules, {}):
            sys.modules.pop("review_link", None)
            scope = dict(brand_id='f394db42f21dc0b14546113c6bad3224', application_id='p4-biore-review', task_id='a'*32)
            url = 'ops-p4-review://start?' + urlencode(scope)
            proof = 'A'*43
            binding = binding_id(self.client.identity)
            self.client.take_review = mock.Mock(return_value=(url,proof,'original'))
            def online():
                connection = self.connection()
                connection._identity = self.client.identity
                connection._online = True
                return connection
            first = online()
            self.assertEqual(first.take_review(binding), (url,proof))
            grant = dict(scope, resource_id='resource',resource_generation=1,
                         expires_at=(datetime.now(timezone.utc)+timedelta(minutes=15)).isoformat(),
                         device_bearer='synthetic-bearer' * 3)
            with mock.patch.object(model.os, "fsync", side_effect=OSError("interrupted")), self.assertRaises(OSError):
                first.review_grant.save(scope,grant)
            self.assertFalse(first.review_grant.path.exists())
            first.review_grant.save(scope,grant)
            protected = first.review_grant.path.read_bytes()
            self.assertNotIn(b'synthetic-bearer', protected)
            self.assertNotIn(proof.encode(), protected)
            first.close()
            session = sha256(json.dumps([scope['brand_id'],scope['application_id'],'resource',1],separators=(',',':')).encode()).hexdigest()
            journal = self.data / 'p4-sessions' / session / 'assignment.json'
            journal.parent.mkdir(parents=True)
            assignment = dict(scope, execution_id='different')
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','rituals_closed':{'snapshot':{'encrypted':'synthetic'}}})))
            second = online()
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            assignment['execution_id']='original'
            journal.write_text(json.dumps(dict(assignment=assignment)))
            with self.assertRaises(model.ConnectionError):
                second.take_review(binding)
            journal.write_text(json.dumps(dict(assignment=assignment,report={'result_id':'result','rituals_closed':{'snapshot':{'encrypted':'synthetic'}}})))
            self.assertEqual(second.take_review(binding), (url,proof))
            self.assertEqual(second.review_grant.payload,grant)
            self.client.take_review.assert_called_once()
            second.review_grant.complete()
            grant['expires_at']='2020-01-01T00:00:00Z'
            second.review_grant.save(scope,grant)
            with mock.patch("review_link.validate_dispatch_link",side_effect=AssertionError("expired record")):
                self.assertIsNone(second.review_grant.restore())
            self.assertFalse(second.review_grant.path.exists())

    def counts(self, kind):
        return sum(call[0] == kind for call in self.client.calls)

    def test_first_connect_persists_proof_before_url_and_only_heartbeat_connects(self):
        connection = self.connection()
        self.assertNotIn("已连接",connection.tick())
        url = connection.connect()
        pending = pending_store.load_pending_binding(self.data)
        self.assertEqual(url,pending.approval_url)
        self.assertNotIn(pending.proof,url)
        self.assertEqual(connection.connect(),url)
        self.assertEqual(connection.tick(),"已连接上海 SIT")
        self.assertEqual(identities.load_device_identity(self.data),self.client.identity)
        self.assertFalse((self.data/pending_store._FILENAME).exists())
        self.assertIsNone(connection.connect())
        self.assertEqual([call[0] for call in self.client.calls],["redeem","read","heartbeat"])
        self.assertTrue(all(value is None for value in (self.client.identity.brand_id,self.client.identity.application_id,self.client.identity.task_id)))

    def test_pending_survives_restart_and_lost_redeem_response_unchanged(self):
        first = self.connection()
        url = first.connect()
        pending = pending_store.load_pending_binding(self.data)
        self.client.fail_redeem = DeviceClientError(pending.proof)
        self.assertNotIn("已连接",first.tick())
        first.close()
        second = self.connection()
        self.assertEqual(second.connect(),url)
        self.client.fail_redeem = None
        self.assertEqual(second.tick(),"已连接上海 SIT")
        redeemed = [call for call in self.client.calls if call[0] == "redeem"]
        self.assertEqual(len(redeemed),2)
        self.assertTrue(all(call[1] == pending and call[2] == pending.runtime_version for call in redeemed))

    def test_not_ready_never_regenerates_proof(self):
        connection = self.connection()
        url = connection.connect()
        pending = pending_store.load_pending_binding(self.data)
        self.client.fail_redeem = DeviceBindingNotReady("synthetic")
        for _ in range(2):
            self.assertIn("等待本人",connection.tick())
            self.assertEqual(connection.connect(),url)
        self.assertEqual(pending_store.load_pending_binding(self.data),pending)
        self.assertFalse((self.data/identities._FILENAME).exists())

    def test_save_failure_retains_same_proof_and_does_not_report_connected(self):
        connection = self.connection()
        connection.connect()
        pending = pending_store.load_pending_binding(self.data)
        with mock.patch.object(model.identities,"save_device_identity",side_effect=OSError(pending.proof)):
            status = connection.tick()
        self.assertNotIn("已连接",status)
        self.assertNotIn(pending.proof,status)
        self.assertEqual(self.counts("heartbeat"),0)
        self.assertEqual(pending_store.load_pending_binding(self.data),pending)
        self.assertEqual(connection.tick(),"已连接上海 SIT")
        self.assertTrue(all(call[1] == pending for call in self.client.calls if call[0] == "redeem"))

    def test_pending_save_failure_keeps_one_proof_and_never_returns_unpersisted_url(self):
        connection = self.connection()
        original = model.begin_binding
        with mock.patch.object(model,"begin_binding",wraps=original) as begin:
            with mock.patch.object(model.pending_store,"save_pending_binding",side_effect=OSError("synthetic")):
                self.assertIsNone(connection.connect())
                proof = connection._pending
                self.assertNotIn("已连接",connection.tick())
                self.assertIsNone(connection.connect())
            self.assertEqual(self.client.calls,[])
            self.assertEqual(connection.connect(),proof.approval_url)
            self.assertEqual(begin.call_count,1)
            self.assertEqual(pending_store.load_pending_binding(self.data),proof)

    def test_pending_remove_failure_restart_recovers_saved_identity_without_replacement(self):
        connection = self.connection()
        connection.connect()
        pending = pending_store.load_pending_binding(self.data)
        with mock.patch.object(model.pending_store,"remove_pending_binding",side_effect=OSError("synthetic")):
            self.assertNotIn("已连接",connection.tick())
        self.assertEqual(identities.load_device_identity(self.data),self.client.identity)
        self.assertEqual(pending_store.load_pending_binding(self.data),pending)
        connection.close()
        restarted = self.connection()
        self.assertEqual(restarted.tick(),"已连接上海 SIT")
        self.assertFalse((self.data/pending_store._FILENAME).exists())

    def test_online_is_throttled_and_network_recovery_reads_fresh_revision(self):
        connection = self.connection()
        connection.connect()
        with mock.patch.object(model.time,"monotonic",return_value=100):
            self.assertEqual(connection.tick(),"已连接上海 SIT")
        with mock.patch.object(model.time,"monotonic",return_value=105):
            self.assertEqual(connection.tick(),"已连接上海 SIT")
        self.assertEqual(self.counts("heartbeat"),1)
        self.assertEqual(self.counts("read"),2)
        self.client.fail_read = DeviceClientError(self.client.identity.device_bearer)
        with mock.patch.object(model.time,"monotonic",return_value=110):
            failed = connection.tick()
        self.assertIn("登录授权",failed)
        self.assertNotIn(self.client.identity.device_bearer,failed)
        self.client.fail_read = None
        self.client.revision = 9
        with mock.patch.object(model.time,"monotonic",return_value=111):
            self.assertEqual(connection.tick(),"已连接上海 SIT")
        self.assertEqual(self.client.calls[-1][2]["expected_revision"],9)
        self.assertEqual(self.counts("heartbeat"),2)

    def test_unknown_heartbeat_reads_status_before_next_write(self):
        connection = self.connection()
        connection.connect()
        self.client.fail_heartbeat = DeviceClientError("synthetic-unknown")
        self.assertNotIn("已连接",connection.tick())
        self.client.revision = 10
        self.client.fail_heartbeat = None
        self.assertEqual(connection.tick(),"已连接上海 SIT")
        self.assertEqual(self.client.calls[-2][0],"read")
        self.assertEqual(self.client.calls[-1][2]["expected_revision"],10)

    def test_upgrade_recovers_pending_with_original_version_but_never_heartbeats_as_old_version(self):
        connection = self.connection()
        pending = begin_binding("合成旧版设备",runtime_version="0.1.0")
        pending_store.save_pending_binding(self.data,pending)
        connection.close()
        self.client.runtime_version = "0.1.0"
        restarted = self.connection()
        self.assertIn("版本已变化",restarted.tick())
        self.assertEqual(self.client.calls[0][2],"0.1.0")
        self.assertEqual(self.counts("heartbeat"),0)
        self.assertEqual(identities.load_device_identity(self.data),self.client.identity)

    def test_existing_identity_is_not_rebound_after_permission_failure_or_version_change(self):
        connection = self.connection()
        identities.save_device_identity(self.data,self.client.identity)
        connection.close()
        restarted = self.connection()
        self.assertIsNone(restarted.connect())
        before = (self.data/identities._FILENAME).read_bytes()
        self.client.fail_read = DeviceClientError("synthetic-permission")
        self.assertNotIn("已连接",restarted.tick())
        self.assertEqual((self.data/identities._FILENAME).read_bytes(),before)
        self.assertEqual(self.counts("redeem"),0)
        self.client.fail_read = None
        self.client.runtime_version = "9.9.9"
        self.assertIn("版本已变化",restarted.tick())
        self.assertEqual(self.counts("heartbeat"),0)

    def test_no_ready_heartbeat_means_not_connected(self):
        connection = self.connection()
        connection.connect()
        self.client.ready = False
        self.assertNotIn("已连接",connection.tick())
        self.assertEqual(self.counts("heartbeat"),1)

    def test_expiry_preserves_identity_and_never_automatically_rebinds(self):
        connection = self.connection()
        connection.connect()
        connection.tick()
        original = (self.data/identities._FILENAME).read_bytes()
        calls = len(self.client.calls)
        with mock.patch.object(model,"datetime") as clock:
            clock.now.return_value = self.client.identity.expires_at + timedelta(seconds=1)
            self.assertIn("登录已到期",connection.tick())
        self.assertEqual(len(self.client.calls),calls)
        self.assertEqual((self.data/identities._FILENAME).read_bytes(),original)
        self.assertIsNone(connection.connect())

    def test_conflicting_saved_identity_and_redeem_result_never_overwrites(self):
        connection = self.connection()
        pending = begin_binding("合成设备")
        pending_store.save_pending_binding(self.data,pending)
        existing = replace(self.client.identity,resource_id="synthetic-other-resource")
        identities.save_device_identity(self.data,existing)
        before = (self.data/identities._FILENAME).read_bytes()
        connection.close()
        restarted = self.connection()
        self.assertIn("不一致",restarted.tick())
        self.assertEqual((self.data/identities._FILENAME).read_bytes(),before)
        self.assertEqual(pending_store.load_pending_binding(self.data),pending)

    def test_invalid_existing_record_and_business_scope_are_not_overwritten(self):
        connection = self.connection()
        path = self.data/identities._FILENAME
        path.write_bytes(b"synthetic-invalid-preserved")
        connection.close()
        restarted = self.connection()
        self.assertIsNone(restarted.connect())
        self.assertIn("原记录已保留",restarted.tick())
        self.assertEqual(path.read_bytes(),b"synthetic-invalid-preserved")
        restarted.close()
        identities.save_device_identity(self.data,replace(self.client.identity,brand_id="synthetic-brand",application_id="synthetic-app",task_id="synthetic-task"))
        scoped = self.connection()
        self.assertIsNone(scoped.connect())
        self.assertNotIn("已连接",scoped.tick())
        self.assertEqual(self.client.calls,[])

    def test_reset_only_explicitly_removes_two_owned_records_preserves_legacy_journals(self):
        connection = self.connection()
        legacy = {"journal.db":b"synthetic-old-journal", "journal.db.lock":b"legacy-lock", "network.db":b"synthetic-old-network"}
        for name,value in legacy.items():
            (self.data/name).write_bytes(value)
        connection.connect()
        connection.tick()
        connection.reset()
        self.assertFalse((self.data/identities._FILENAME).exists())
        self.assertFalse((self.data/pending_store._FILENAME).exists())
        for name,value in legacy.items():
            self.assertEqual((self.data/name).read_bytes(),value)
        self.assertIsNotNone(connection.connect())

    def test_private_directory_and_hardlinks_are_rejected_without_mutation(self):
        unsafe = Path(self.temp.name)/"unsafe"
        unsafe.mkdir()
        (unsafe/"old").write_bytes(b"old-preserved")
        with self.assertRaises(model.ConnectionError):
            model.Connection(unsafe,self.client)
        self.assertEqual((unsafe/"old").read_bytes(),b"old-preserved")
        self.assertFalse((unsafe/model._LOCK).exists())
        data = ensure_private_data_dir(self.data)
        target = Path(self.temp.name)/"synthetic-hardlink-target"
        target.write_bytes(b"original")
        os.link(target,data/model._LOCK)
        with self.assertRaises(model.ConnectionError):
            self.connection()
        self.assertEqual(target.read_bytes(),b"original")

    def test_single_instance_across_processes_and_close_releases_only_own_lock(self):
        connection = self.connection()
        self.assertTrue((self.data/model._LOCK).is_file())
        with self.assertRaises(model.ConnectionError):
            self.connection()
        code = "from sit_connection import Connection,ConnectionError\nimport sys\ntry:\n c=Connection(sys.argv[1]);c.close();print('UNLOCKED')\nexcept ConnectionError:\n print('LOCKED')\n"
        child = subprocess.run([sys.executable,"-c",code,str(self.data)],capture_output=True,text=True,
                               cwd=Path(model.__file__).parent,timeout=30,creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(child.returncode,0)
        self.assertEqual(child.stdout.strip(),"LOCKED")
        connection.close()
        again = self.connection()
        self.assertNotIn("已连接",again.tick())
        again.close()
        self.assertTrue((self.data/model._LOCK).is_file())


if __name__ == "__main__":
    unittest.main()
