import json
from pathlib import Path
import tempfile
import unittest
from test_installer_layout import bundle
import client_layout as layout


class ReleaseOrderTests(unittest.TestCase):
    def test_same_version_order_and_legacy_rejection_before_swap(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            root = base / 'app'
            packages = []
            for name, order in [('legacy', None), ('old', 1), ('new', 2), ('collision', 2)]:
                source, record = bundle(base, name)
                if order:
                    record['release'] = dict(version='0.3.1', built_ns=order)
                    (source / layout.PAYLOAD).write_text(json.dumps(record))
                packages.append((source, record))
            for source, record in packages[:3]:
                layout.apply_layout(source, root, upgrade_existing=True)
                layout.verify_layout(root, record)
            layout.apply_layout(packages[2][0], root, upgrade_existing=True)
            for idx in (0, 1, 3):
                with self.assertRaisesRegex(RuntimeError, '禁止覆盖'):
                    layout.apply_layout(packages[idx][0], root, upgrade_existing=True)
                layout.verify_layout(root, packages[2][1])
                self.assertFalse((root / layout.UPGRADE).exists())

    def test_malformed_release_never_treated_as_legacy(self):
        for invalid in (None, {}, dict(version='0.3.1', built_ns=True), dict(version='x', built_ns=1)):
            with self.assertRaises(RuntimeError):
                layout.release_order({'release': invalid})
