"""Locked acceptance tests for REQ-20261226-31: AF/HCO P3 clearance readonly preview & export."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
CLEARANCE_DIR = FUNCTIONS_DIR / "p4" / "af_hco" / "clearance"
FRONT_CLEARANCE = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "clearance"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "bape", "aape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)


class TestREQ2026122631AfHcoP3Clearance(unittest.TestCase):
    def test_files_readonly_guard_isolation_and_routing(self) -> None:
        self.assertTrue((CLEARANCE_DIR / "service.py").is_file())
        self.assertTrue((CLEARANCE_DIR / "engine.py").is_file())
        self.assertTrue((FRONT_CLEARANCE / "AfHcoClearanceLaunchPanel.tsx").is_file())
        self.assertTrue((FRONT_CLEARANCE / "AfHcoClearanceTaskDetailPanel.tsx").is_file())

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (CLEARANCE_DIR, FRONT_CLEARANCE):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css"):
                    text = path.read_text(encoding="utf-8")
                    self.assertEqual(token_re.findall(text), [], f"Cross-brand token in {path}")
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", text)

        service_src = (CLEARANCE_DIR / "service.py").read_text(encoding="utf-8")
        self.assertIn("read_only", service_src)
        self.assertIn('module_id="P3"', service_src)

        reg = (REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p3-af-hco-clearance", reg)
        self.assertIn("P3_CONFIG_WORKSPACE", reg)
        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p3/v1/af-hco/", loc)


if __name__ == "__main__":
    unittest.main()
