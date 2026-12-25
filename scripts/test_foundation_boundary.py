"""Reject accidental expansion of the frozen foundation acceptance scope."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import hashlib
import subprocess

from check_governance import (ARCHIVE_DIGESTS, DEMO, ROOT, SOURCE_HISTORY,
                              archived_reference, check_foundation_baseline, check_sources)


class FoundationBoundaryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "governance").mkdir()
        for name in ("foundation-baseline.json", "foundation-build-provenance.json"):
            (self.root / "governance" / name).write_bytes((ROOT / "governance" / name).read_bytes())
        (self.root / "UI.md").write_bytes((ROOT / "UI.md").read_bytes())
        (self.root / "docs/design").mkdir(parents=True)
        self.data = json.loads((self.root / "governance/foundation-baseline.json").read_text(encoding="utf8"))

    def changed(self, **fields):
        data = copy.deepcopy(self.data)
        data.update(fields)
        (self.root / "governance/foundation-baseline.json").write_text(json.dumps(data), encoding="utf8")

    def test_accepted_baseline(self):
        check_foundation_baseline(self.root)

    def test_originals_are_required_and_not_replaced_by_local_copies(self):
        check_sources()
        for name in (DEMO, SOURCE_HISTORY):
            with self.subTest(name=name):
                original = archived_reference(self.root, name)
                self.assertEqual(hashlib.sha256(original).hexdigest(), ARCHIVE_DIGESTS[name])
                (self.root / name).write_bytes(original)
                with self.assertRaises(ValueError):
                    archived_reference(self.root, name)
                (self.root / name).unlink()
                with patch("check_governance.subprocess.check_output",
                           side_effect=subprocess.CalledProcessError(1, "git")):
                    with self.assertRaises(ValueError):
                        archived_reference(self.root, name)
                with patch.dict(ARCHIVE_DIGESTS, {name: "0" * 64}):
                    with self.assertRaisesRegex(ValueError, "has changed"):
                        archived_reference(self.root, name)

    def test_cannot_implicitly_ship_functions(self):
        self.changed(default_delivery_targets=["frontend", "backend", "functions"])
        with self.assertRaisesRegex(ValueError, "base-only"):
            check_foundation_baseline(self.root)

    def test_cannot_grant_device_business_execution(self):
        self.changed(client_capabilities=["device.status", "device.heartbeat", "task.execute"])
        with self.assertRaisesRegex(ValueError, "device-only"):
            check_foundation_baseline(self.root)

    def test_cannot_call_snapshot_live_status(self):
        self.changed(snapshot_not_live_status=False)
        with self.assertRaisesRegex(ValueError, "boundary"):
            check_foundation_baseline(self.root)

    def test_cannot_rewrite_completed_node_denominator(self):
        self.changed(progress={"verified": 24, "denominator": 25, "percent": 96})
        with self.assertRaisesRegex(ValueError, "denominator"):
            check_foundation_baseline(self.root)

    def test_rejects_unbound_image(self):
        data = copy.deepcopy(self.data["running_at_acceptance"])
        data["core"]["digest"] = "sha256:" + "0" * 64
        self.changed(running_at_acceptance=data)
        with self.assertRaisesRegex(ValueError, "commit/build/digest"):
            check_foundation_baseline(self.root)

    def test_rejects_silent_ui_rule_replacement(self):
        (self.root / "UI.md").write_text("unapproved redesign", encoding="utf8")
        with self.assertRaisesRegex(ValueError, "approved reference"):
            check_foundation_baseline(self.root)

    def test_future_delivery_does_not_rewrite_foundation(self):
        (self.root / "governance/v2-base-delivery.json").write_text('{"future_module":"separate acceptance"}', encoding="utf8")
        check_foundation_baseline(self.root)

    def test_rejects_unapproved_demo_change(self):
        (self.root / "docs/design/approved-workspace-admin.html").write_text("unapproved layout", encoding="utf8")
        with self.assertRaisesRegex(ValueError, "Approved demo differs"):
            check_foundation_baseline(self.root)


if __name__ == "__main__":
    unittest.main()
