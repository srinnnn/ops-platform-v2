"""Synthetic openers only: never contact a real host or create a device grant."""
import base64
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import ssl
import traceback
import unittest
from unittest import mock
import urllib.error
import urllib.parse

from device_identity import DeviceIdentity, SIT_ORIGIN
import sit_device_client as client


class Response(io.BytesIO):
    def __init__(self, value, url):
        super().__init__(value if isinstance(value, bytes) else json.dumps(value).encode())
        self.status = 200
        self.url = url

    def geturl(self):
        return self.url


class SITDeviceClientTests(unittest.TestCase):
    def setUp(self):
        self.opener = mock.Mock()
        self.build = mock.patch.object(client.urllib.request, "build_opener", return_value=self.opener).start()
        self.addCleanup(mock.patch.stopall)
        self.readiness = mock.patch("p4_components.bape_pickup_issue", return_value="bape_folder").start()
        self.device = client.SITDeviceClient()
        self.pending = client.begin_binding(runtime_version="1.0.0")
        self.expires = datetime.now(timezone.utc) + timedelta(hours=1)
        self.token = "opsd.synthetic-only-not-a-real-credential"
        self.identity = DeviceIdentity(origin=SIT_ORIGIN, resource_id="synthetic-resource", resource_generation=1,
                                       employee_id="synthetic-employee", brand_id=None, application_id=None,
                                       task_id=None, expires_at=self.expires, device_bearer=self.token)
        self.redeemed = dict(device_bearer=self.token, resource_id=self.identity.resource_id,
                             resource_generation=1, employee_id=self.identity.employee_id,
                             expires_at=self.expires.isoformat(), origin=SIT_ORIGIN)
        self.heart = dict(resource_generation=1, expected_revision=2, event_id="synthetic-event",
                         runtime_version="1.0.0", observed_at=datetime.now(timezone.utc).isoformat())
        self.received = dict(resource_id=self.identity.resource_id, resource_generation=1, revision=3,
                             state="READY", received_at=self.heart["observed_at"])
        self.status = dict(resource_id=self.identity.resource_id, resource_generation=1,
                           resource_kind="EMPLOYEE_AGENT", runtime_version="1.0.0",
                           capabilities=["device.status", "device.heartbeat"], state="REGISTERED",
                           revision=1, last_heartbeat_at=None)

    def reply(self, value):
        self.opener.open.side_effect = lambda request, **kwargs: Response(value, request.full_url)

    def error(self, code, error_code):
        def raised(request, **kwargs):
            raise urllib.error.HTTPError(request.full_url, code, self.token, {},
                                         io.BytesIO(json.dumps({"error": {"code": error_code}}).encode()))
        self.opener.open.side_effect = raised

    def assert_private_error(self, action, expected=client.DeviceClientError):
        with self.assertRaises(expected) as caught:
            action()
        rendered = "".join(traceback.format_exception(caught.exception))
        for secret in (self.token, self.pending.proof):
            self.assertNotIn(secret, str(caught.exception))
            self.assertNotIn(secret, rendered)
        return caught.exception

    def test_review_starts_six_scopes_bind_brand_to_application(self):
        from review_link import BRANDS, COLLECTOR_BRANDS
        scopes = [(brand, 'p4-anf-hco-review') for brand in BRANDS]
        scopes.extend((brand, app) for app, brand in COLLECTOR_BRANDS.items())
        self.assertEqual(len(scopes), 6)
        for brand, app in scopes:
            for candidate in {application for _, application in scopes}:
                result = dict(brand_id=brand, application_id=candidate, task_id='a'*32)
                self.reply(dict(result, available=True, execution_id='execution'))
                if candidate != app:
                    with self.assertRaises((ValueError, client.DeviceClientError)):
                        self.device.take_review(self.identity)
                    continue
                url, proof, execution = self.device.take_review(self.identity)
                self.assertEqual(execution, 'execution')
                self.assertEqual(url, 'ops-p4-review://start?' + urllib.parse.urlencode(result))
                self.assertNotIn(proof, url)
                self.assertEqual(json.loads(self.opener.open.call_args.args[0].data),
                                 {'code_challenge': client._proof_digest(proof), 'pilot_auto': True})

    def test_bape_preflight_omits_unavailable_then_recovers_and_sends_only_readiness(self):
        self.reply({"available": False})
        self.readiness.side_effect = ["bape_prior", "bape_contract", ImportError(self.token), None]
        for issue in ("bape_prior", "bape_contract", "bape_component", None):
            self.assertIsNone(self.device.take_review(self.identity))
            self.assertEqual(self.device.bape_issue, issue)
            body = json.loads(self.opener.open.call_args.args[0].data)
            self.assertEqual(len(body.pop("code_challenge")), 43)
            self.assertEqual(body, {"pilot_auto": True} if issue else {"pilot_auto": True, "bape_ready": True})

    def test_ready_falls_back_one_feature_at_a_time_on_exact_legacy_validation_only(self):
        self.readiness.return_value = None
        for rejects in (0, 1, 2):
            calls = []
            def respond(request, **kwargs):
                calls.append(json.loads(request.data))
                if len(calls) <= rejects:
                    raise urllib.error.HTTPError(request.full_url, 422, 'invalid', {},
                        io.BytesIO(b'{"error":{"code":"VALIDATION_ERROR"}}'))
                return Response({"available":False}, request.full_url)
            self.opener.open.side_effect = respond
            self.assertIsNone(self.device.take_review(self.identity))
            original = {"code_challenge": calls[0]["code_challenge"]}
            self.assertEqual(calls, [dict(original, pilot_auto=True, bape_ready=True),
                                     dict(original, pilot_auto=True), original][:rejects+1])
        for status, code in ((422, 'OTHER'), (403, 'VALIDATION_ERROR'), (503, 'VALIDATION_ERROR')):
            self.opener.open.reset_mock()
            self.error(status, code)
            self.assert_private_error(lambda: self.device.take_review(self.identity))
            self.assertEqual(self.opener.open.call_count, 1)

    def test_only_legacy_validation_reuses_challenge_for_af_hco(self):
        for brand, app in [('e4df136a99874a164cf5910e8f8921c9','p4-anf-hco-review'),
                           ('842552234f8c9496f6c55ba2359ae221','p4-rapido-review')]:
            calls = []
            def respond(request, **kwargs):
                calls.append(json.loads(request.data))
                if len(calls) == 1:
                    raise urllib.error.HTTPError(request.full_url, 422, 'invalid', {},
                        io.BytesIO(b'{"error":{"code":"VALIDATION_ERROR"}}'))
                return Response(dict(available=True,brand_id=brand,application_id=app,task_id='task',
                                     execution_id='execution'),request.full_url)
            self.opener.open.side_effect = respond
            if app == 'p4-anf-hco-review':
                _, proof, _ = self.device.take_review(self.identity)
                self.assertEqual(calls[0]['code_challenge'],client._proof_digest(proof))
            else:
                with self.assertRaises(ValueError):
                    self.device.take_review(self.identity)
            self.assertEqual(calls,[{'code_challenge':calls[0]['code_challenge'],'pilot_auto':True},
                                    {'code_challenge':calls[0]['code_challenge']}])

    def test_review_no_downgrade_on_other_errors_or_disable(self):
        for status,code,count in ((401,'VALIDATION_ERROR',1),(403,'PERMISSION_DENIED',1),
                (422,'OTHER',1),(503,'VALIDATION_ERROR',1),(422,'VALIDATION_ERROR',2)):
            self.opener.open.reset_mock()
            self.error(status,code)
            self.assert_private_error(lambda:self.device.take_review(self.identity))
            self.assertEqual(self.opener.open.call_count,count)
        self.opener.open.reset_mock()
        self.assert_private_error(lambda:self.device.disable_reviews(self.identity))
        self.assertEqual(self.opener.open.call_count,1)
        self.assertEqual(json.loads(self.opener.open.call_args.args[0].data),{'enabled':False})

    def test_review_pickup_exact_route_transient_challenge_and_scope(self):
        self.opener.open.side_effect = TimeoutError()
        self.assert_private_error(lambda: self.device.take_review(self.identity))
        first = self.opener.open.call_args.args[0]
        self.assertEqual(first.full_url, SIT_ORIGIN + "/api/core/v1/automation/resources/synthetic-resource/review-starts")
        self.assertEqual(first.get_header("Authorization"), "Bearer " + self.token)
        scope = dict(brand_id="e4df136a99874a164cf5910e8f8921c9", application_id="p4-anf-hco-review", task_id="synthetic")
        self.reply(dict(scope, available=True, execution_id="exec1"))
        url, proof, execution_id = self.device.take_review(self.identity)
        self.assertEqual(execution_id, "exec1")
        self.assertEqual(url, "ops-p4-review://start?" + urllib.parse.urlencode(scope))
        second = self.opener.open.call_args.args[0]
        self.assertEqual(first.data, second.data)
        self.assertEqual(json.loads(first.data), {"code_challenge": client._proof_digest(proof), "pilot_auto": True})
        self.reply({"available": False})
        self.assertIsNone(self.device.take_review(self.identity))
        self.assertNotEqual(first.data, self.opener.open.call_args.args[0].data)
        self.device.disable_reviews(self.identity)
        self.assertEqual(json.loads(self.opener.open.call_args.args[0].data), {"enabled": False})
        for fields in ({"application_id": "p4-rapido-review"}, {"brand_id": "foreign"},
                       {"task_id": "a&b"}, {"extra": "http://example.invalid"}, {"available": 1}):
            self.reply(dict(scope, available=True, execution_id="exec1") | fields)
            with self.assertRaises((ValueError, client.DeviceClientError)):
                self.device.take_review(self.identity)

    def test_pkce_is_32_random_bytes_and_url_contains_only_public_values(self):
        verifier = base64.urlsafe_b64decode(self.pending.proof + "=")
        self.assertEqual(len(verifier), 32)
        expected = base64.urlsafe_b64encode(hashlib.sha256(self.pending.proof.encode()).digest()).decode().rstrip("=")
        self.assertEqual(expected, self.pending.challenge)
        parts = urllib.parse.urlsplit(self.pending.approval_url)
        self.assertEqual(parts.scheme + "://" + parts.netloc, SIT_ORIGIN)
        self.assertEqual(parts.path, "/downloads")
        self.assertEqual(urllib.parse.parse_qs(parts.query),
                         {"device_challenge": [self.pending.challenge], "device_name": ["Windows员工机"]})
        self.assertNotIn(self.pending.proof, repr(self.pending))
        self.assertNotIn(self.pending.proof, self.pending.approval_url)
        self.assertNotIn(self.token, self.pending.approval_url)
        self.assertNotEqual(client.begin_binding().proof, self.pending.proof)

    def test_device_name_validation_and_escaping(self):
        for value in ("", " a", "a ", "a" * 81, "a\n", "a\u200bb", None):
            self.assert_private_error(lambda: client.begin_binding(value))
        pending = client.begin_binding("电脑 & # 1")
        self.assertEqual(urllib.parse.parse_qs(urllib.parse.urlsplit(pending.approval_url).query)["device_name"], ["电脑 & # 1"])

    def test_redeem_uses_no_bearer_and_returns_basic_identity(self):
        self.reply(self.redeemed)
        actual = self.device.redeem(self.pending, "1.0.0")
        self.assertEqual(actual, self.identity)
        request = self.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, SIT_ORIGIN + "/api/core/v1/device-bindings/redeem")
        self.assertEqual(request.get_method(), "POST")
        self.assertIsNone(request.get_header("Authorization"))
        self.assertEqual(json.loads(request.data), {"code_verifier": self.pending.proof, "runtime_version": "1.0.0"})
        self.assertEqual(self.opener.open.call_args.kwargs, {"timeout": 5})
        self.assertIsNone(actual.brand_id)

    def test_not_approved_is_explicit_and_does_not_retry_or_generate_new_proof(self):
        self.error(404, "DEVICE_BINDING_NOT_READY")
        self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"), client.DeviceBindingNotReady)
        self.assertEqual(self.opener.open.call_count, 1)
        self.reply(self.redeemed)
        self.device.redeem(self.pending, "1.0.0")
        for call in self.opener.open.call_args_list:
            self.assertEqual(json.loads(call.args[0].data)["code_verifier"], self.pending.proof)

    def test_unknown_network_outcome_can_retry_exact_same_pending(self):
        self.opener.open.side_effect = urllib.error.URLError(self.pending.proof + self.token)
        self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))
        first = self.opener.open.call_args.args[0].data
        self.assertEqual(self.opener.open.call_count, 1)
        self.reply(self.redeemed)
        self.assertEqual(self.device.redeem(self.pending, "1.0.0"), self.identity)
        self.assertEqual(self.opener.open.call_args.args[0].data, first)

    def test_invalid_pending_never_sends_network_request(self):
        for pending in (None, replace(self.pending, proof="bad"), replace(self.pending, challenge="x" * 43),
                        replace(self.pending, approval_url="https://wrong.invalid/downloads"),
                        replace(self.pending, approval_url=self.pending.approval_url + "&device_name=duplicate")):
            self.assert_private_error(lambda: self.device.redeem(pending, "1.0.0"))
        self.opener.open.assert_not_called()

    def test_bad_versions_never_send_network_request(self):
        for version in ("", "0.1.0-dev", "1.0", "1.2.-3", "2147483648.0.0", True, "1.0.0\n"):
            self.assert_private_error(lambda: self.device.redeem(self.pending, version))
        self.opener.open.assert_not_called()

    def test_default_version_and_changed_version_retry_are_pinned(self):
        pending = client.begin_binding()
        self.assertEqual(pending.runtime_version, "0.2.0")
        self.assert_private_error(lambda: self.device.redeem(pending, "0.3.0"))
        self.opener.open.assert_not_called()
        self.reply(self.redeemed)
        self.device.redeem(pending)
        self.assertEqual(json.loads(self.opener.open.call_args.args[0].data)["runtime_version"], "0.2.0")

    def test_invalid_pending_version_is_rejected_before_generation_or_request(self):
        with mock.patch.object(client.secrets, "token_bytes") as random:
            self.assert_private_error(lambda: client.begin_binding(runtime_version="0.2.0-dev"))
            random.assert_not_called()
        self.assert_private_error(lambda: self.device.redeem(replace(self.pending, runtime_version="invalid")))
        self.opener.open.assert_not_called()

    def test_redeem_response_schema_origin_identity_and_expiry_are_strict(self):
        for change in ({"origin": SIT_ORIGIN + "/"}, {"origin": "https://wrong.invalid"},
                       {"employee_id": ""}, {"resource_id": "../other"}, {"resource_generation": True},
                       {"device_bearer": "bad\nvalue"}, {"expires_at": "2035-01-01T01:00:00"},
                       {"expires_at": "2000-01-01T00:00:00Z"}, {"expires_at": 123}, {"extra": self.token}):
            self.reply(dict(self.redeemed, **change))
            self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))
        self.reply({k: v for k, v in self.redeemed.items() if k != "employee_id"})
        self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))

    def test_status_and_heartbeat_use_own_bearer_and_fixed_paths(self):
        self.reply(self.status)
        self.assertEqual(self.device.read_status(self.identity), self.status)
        request = self.opener.open.call_args.args[0]
        self.assertEqual(request.full_url, SIT_ORIGIN + "/api/core/v1/automation/resources/synthetic-resource")
        self.assertEqual(request.get_method(), "GET")
        self.assertIsNone(request.data)
        self.assertEqual(request.get_header("Authorization"), "Bearer " + self.token)
        self.reply(self.received)
        self.assertEqual(self.device.heartbeat(self.identity, self.heart), self.received)
        request = self.opener.open.call_args.args[0]
        self.assertTrue(request.full_url.endswith("/synthetic-resource/heartbeats"))
        self.assertEqual(request.get_header("Authorization"), "Bearer " + self.token)
        self.assertEqual(json.loads(request.data), self.heart)

    def test_heartbeat_exact_fields_and_generation_are_checked_before_request(self):
        for change in ({"resource_generation": 2}, {"expected_revision": 0}, {"expected_revision": True},
                       {"event_id": "../bad"}, {"runtime_version": "0.1.0-dev"},
                       {"observed_at": "2035-01-01T01:00:00"}, {"resource_id": "other"}):
            self.assert_private_error(lambda: self.device.heartbeat(self.identity, dict(self.heart, **change)))
        self.assert_private_error(lambda: self.device.heartbeat(self.identity, {}))
        self.opener.open.assert_not_called()

    def test_device_response_cannot_change_resource_generation_or_scope(self):
        for change in ({"resource_id": "other"}, {"resource_generation": 2}, {"revision": True},
                       {"resource_kind": "SERVER_WORKER"}, {"capabilities": ["execute"]},
                       {"last_heartbeat_at": "invalid"}, {"extra": self.token}):
            self.reply(dict(self.status, **change))
            self.assert_private_error(lambda: self.device.read_status(self.identity))
        for change in ({"resource_id": "other"}, {"resource_generation": 2}, {"revision": 999},
                       {"received_at": "invalid"}, {"extra": self.token}):
            self.reply(dict(self.received, **change))
            self.assert_private_error(lambda: self.device.heartbeat(self.identity, self.heart))

    def test_business_operations_or_cross_device_path_are_always_rejected(self):
        root = "/api/core/v1/automation/resources/synthetic-resource"
        for method, path in (("POST", root + "/claims"), ("GET", root + "-other"),
                             ("POST", root + "-other/heartbeats"), ("POST", "/api/core/v1/automation/executions/e/events"),
                             ("POST", "/api/core/v1/automation/executions/e/lease-renewals")):
            self.assert_private_error(lambda: self.device._request(method, path, {}, self.identity))
        for name in ("claim", "report", "renew", "events", "execute"):
            self.assertFalse(hasattr(self.device, name))
        self.opener.open.assert_not_called()

    def test_expired_or_business_scoped_identity_cannot_observe_device(self):
        for identity in (replace(self.identity, expires_at=datetime(2000, 1, 1, tzinfo=timezone.utc)),
                         replace(self.identity, brand_id="b", application_id="a", task_id="t"),
                         replace(self.identity, origin="https://wrong.invalid")):
            self.assert_private_error(lambda: self.device.read_status(identity))
        self.opener.open.assert_not_called()

    def test_tls_uses_system_trust_minimum_tls12_and_no_redirect(self):
        handlers = self.build.call_args.args
        tls = next(h for h in handlers if isinstance(h, client.urllib.request.HTTPSHandler))._context
        self.assertTrue(tls.check_hostname)
        self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
        self.assertEqual(tls.minimum_version, ssl.TLSVersion.TLSv1_2)
        redirect = next(h for h in handlers if isinstance(h, client._NoRedirect))
        self.assert_private_error(lambda: redirect.redirect_request(None, None, 302, self.token, {}, "https://other.invalid"))
        self.assert_private_error(lambda: client.SITDeviceClient(origin="https://other.invalid"), TypeError)

    def test_redirected_response_rejected_without_following(self):
        self.opener.open.return_value = Response(self.redeemed, "https://other.invalid")
        self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))
        self.assertEqual(self.opener.open.call_count, 1)

    def test_body_limits_invalid_json_duplicate_keys_and_errors_are_private(self):
        for response in (b"x" * 65537, b"bad json", b"[]", b'{"x":1,"x":2}'):
            self.reply(response)
            self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))
        for code in (401, 403, 404, 409, 410, 500):
            self.error(code, "SYNTHETIC_OTHER_ERROR")
            error = self.assert_private_error(lambda: self.device.redeem(self.pending, "1.0.0"))
            self.assertNotIsInstance(error, client.DeviceBindingNotReady)
        before = self.opener.open.call_count
        self.assert_private_error(lambda: self.device._request("POST", "/api/core/v1/device-bindings/redeem", {"large": "x" * 65537}))
        self.assertEqual(self.opener.open.call_count, before)

    def test_invalid_timeout_is_rejected(self):
        for timeout in (0, -1, True, float("nan"), float("inf"), "5"):
            self.assert_private_error(lambda: client.SITDeviceClient(timeout))


if __name__ == "__main__":
    unittest.main()
