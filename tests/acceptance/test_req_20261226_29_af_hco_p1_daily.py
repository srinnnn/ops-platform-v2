"""Locked acceptance tests for REQ-20261226-29: AF/HCO P1 daily report backend & frontend."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
DAILY_DIR = FUNCTIONS_DIR / "p4" / "af_hco" / "daily"
FRONT_DAILY = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "daily"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "bape", "aape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)


class TestREQ2026122629AfHcoP1Daily(unittest.TestCase):
    def test_files_isolation_l006_and_routing(self) -> None:
        self.assertTrue((DAILY_DIR / "service.py").is_file(), "Missing AF/HCO P1 daily service.py")
        self.assertTrue((DAILY_DIR / "engine.py").is_file(), "Missing AF/HCO P1 daily engine.py")
        self.assertTrue((FRONT_DAILY / "AfHcoDailyLaunchPanel.tsx").is_file())
        self.assertTrue((FRONT_DAILY / "AfHcoDailyTaskDetailPanel.tsx").is_file())

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (DAILY_DIR, FRONT_DAILY):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css"):
                    self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", path.read_text(encoding="utf-8"))

        reg = (REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p1-af-hco-daily", reg)
        self.assertIn("P1_REPORT_WORKSPACE", reg)
        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p1/v1/af-hco/", loc)


if __name__ == "__main__":
    unittest.main()
