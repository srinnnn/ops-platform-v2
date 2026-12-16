import threading
import unittest
from unittest.mock import Mock, patch
import client_update
from sit_window import BackgroundReview


class ResetTests(unittest.TestCase):
    def test_timeout_preserves_identity_and_pauses_pickup_until_ack(self):
        connection = Mock()
        review = BackgroundReview(Mock(current=lambda: None), threading.Event())
        connection.disable_reviews.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            review.reset_binding(connection)
        connection.reset.assert_not_called()
        self.assertIn('未清除', review.update(connection, 'tick'))
        connection.take_review.assert_not_called()
        connection.disable_reviews.side_effect = None
        connection.disable_reviews.return_value = '服务端已确认停收'
        result = review.reset_binding(connection)
        self.assertIn('已确认停收', result)
        self.assertIn('已清除本机身份', result)
        self.assertIn('未撤销服务端登记', result)
        connection.reset.assert_called_once()

    def test_stop_confirmed_local_failure_is_not_success(self):
        connection = Mock()
        review = BackgroundReview(Mock(current=lambda: None), threading.Event())
        connection.disable_reviews.return_value = '服务端已确认停收'
        connection.reset.side_effect = OSError()
        with self.assertRaises(OSError):
            review.reset_binding(connection)
        self.assertIn('已确认停收', review.reset_notice)
        self.assertIn('本机清除未确认', review.reset_notice)


class UpdateTests(unittest.TestCase):
    def manifest(self, version):
        return dict(version=version, platform='windows-x64', mode=client_update.DELIVERY_MODE,
                    installer_sha256='a'*64,
                    installer_path=f'/assets/employee-client/{version}/OpsEmployeeAgentSetup-{version}-aaaaaaaaaaaa.exe')

    def test_semantic_version_and_hash_comparison(self):
        for version, digest, prompt in [('0.3.1','a',False), ('0.3.1','b',True),
                                        ('0.3.0','a',False), ('0.3.10','b',True)]:
            self.assertEqual(client_update.compare(self.manifest(version), digest*64)[1], prompt)
        bad = self.manifest('0.3.10')
        bad['installer_path'] = 'https://example.invalid'
        with self.assertRaises(ValueError):
            client_update.compare(bad, 'b'*64)

    def test_query_uses_public_endpoint_no_authorization(self):
        import json
        opener = Mock()
        response = Mock()
        response.read.return_value = json.dumps(self.manifest('0.3.10')).encode()
        from contextlib import nullcontext
        opener.open.return_value = nullcontext(response)
        with patch('urllib.request.build_opener', return_value=opener), patch('client_update.installed_digest',return_value=None):
            self.assertTrue(client_update.check_release()[1])
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, client_update.SIT_ORIGIN + '/assets/employee-client/current/manifest.json')
        self.assertNotIn('Authorization', request.headers)
