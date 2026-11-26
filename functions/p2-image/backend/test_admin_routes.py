from io import BytesIO
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from image_naming_ui.server import Handler


class AdminRouteTests(unittest.TestCase):
    def request(self, path):
        handler = Handler.__new__(Handler)
        handler.server = SimpleNamespace(gateway=None)
        handler.path = path
        handler.wfile = BytesIO()
        handler.send_response = Mock()
        handler.send_header = Mock()
        handler.end_headers = Mock()
        handler.send_error = Mock()
        handler.do_GET()
        return handler

    def test_admin_and_user_serve_working_shell(self):
        for path in ['/', '/admin/', '/admin/?brand=GELUNBIYA']:
            handler = self.request(path)
            handler.send_response.assert_called_once_with(200)
            self.assertIn(b'/admin.js?v=', handler.wfile.getvalue())

    def test_slash_redirect_preserves_brand(self):
        handler = self.request('/admin?brand=GELUNBIYA')
        handler.send_response.assert_called_once_with(307)
        handler.send_header.assert_any_call('Location', '/admin/?brand=GELUNBIYA')

    def test_unknown_admin_subpath_returns_not_found(self):
        self.request('/admin/missing').send_error.assert_called_once_with(404)
