import unittest

from review_configuration import child_environment


class ChildEnvironmentTests(unittest.TestCase):
    def test_no_device_or_long_lived_review_secrets_are_inherited(self):
        original = dict(LOCALAPPDATA='test', P4_DEVICE_BEARER='device',
                        p4_anf_local_tool_bearer='local', ANF_P4_STOP_SIGNERS_JSON='signers',
                        HTTP_PROXY='proxy', PYTHONPATH='path')
        self.assertEqual(child_environment(original), {'LOCALAPPDATA': 'test', 'PYTHONDONTWRITEBYTECODE': '1'})
        self.assertEqual(child_environment({}), {'PYTHONDONTWRITEBYTECODE': '1'})
