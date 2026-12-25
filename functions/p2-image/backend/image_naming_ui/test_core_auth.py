import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from workbench_auth import AccessControl, MEMBER_GETS, MEMBER_POSTS
from core_auth import CoreAccess, SESSION, CSRF


class CoreAccessTests(unittest.TestCase):
    def setUp(self):
        self.core = CoreAccess('http://127.0.0.1:9876', 'https://portal.example',
                               'SAMPLE', 'brand-1', 'dam', 'read', 'workbench.post')
        self.access = Mock(spec=AccessControl)
        self.access.cookies.return_value = {SESSION: 'test-session', CSRF: 'test-csrf'}
        self.handler = SimpleNamespace(command='GET', path='/auth/me', headers={})
        self.grants = {'employee_id': 'employee-1', 'brand_id': 'brand-1', 'permissions': [
            {'module_id': 'P2', 'application_id': 'dam', 'action': 'read'},
        ]}
        self.core.get = Mock(side_effect=[(200, {'employee_id': 'employee-1'}), (200, self.grants)])

    def handle(self, brand='SAMPLE'):
        return self.core.handle(self.access, self.handler, self.handler.path, brand, MEMBER_GETS, MEMBER_POSTS)

    def test_read_uses_exact_core_scope(self):
        self.assertTrue(self.handle())
        self.assertEqual(self.handler.allowed_brands, {'SAMPLE'})
        self.core.get.assert_called_with('/me/permissions?brand_id=brand-1&module_id=P2&application_id=dam',
                                         'test-session')
        self.assertEqual(self.access.json.call_args.args[1], 200)

    def test_mismatched_identity_fails_closed(self):
        self.grants['employee_id'] = 'other'
        self.assertTrue(self.handle())
        self.access.json.assert_called_once_with(self.handler, 503, {'error': 'INVALID_CORE_RESPONSE'})

    def test_missing_action_is_denied(self):
        self.grants['permissions'][0]['module_id'] = 'P1'
        self.assertTrue(self.handle())
        self.access.json.assert_called_once_with(self.handler, 403, {'error': 'PERMISSION_DENIED'})

    def test_another_brand_is_denied_without_core_call(self):
        self.assertTrue(self.handle('OTHER'))
        self.access.json.assert_called_once_with(self.handler, 404, {'error': 'RESOURCE_NOT_FOUND'})
        self.core.get.assert_not_called()

    def test_post_requires_csrf_and_explicit_action(self):
        self.handler.command = 'POST'
        self.handler.path = '/api/vector/search'
        self.handler.headers = {'Origin': 'https://portal.example'}
        self.assertTrue(self.handle())
        self.core.get.assert_not_called()
        self.handler.headers['X-CSRF-Token'] = 'test-csrf'
        self.grants['permissions'][0]['action'] = 'workbench.post'
        self.assertFalse(self.handle())

    def test_dependency_failure_is_not_a_login_failure(self):
        self.core.get.side_effect = [(503, {})]
        self.assertTrue(self.handle())
        self.access.json.assert_called_once_with(self.handler, 503, {'error': 'CORE_UNAVAILABLE'})

    def test_missing_session(self):
        self.access.cookies.return_value = {}
        self.assertTrue(self.handle())
        self.access.json.assert_called_once_with(self.handler, 401, {'error': 'UNAUTHENTICATED'})
        self.core.get.assert_not_called()
