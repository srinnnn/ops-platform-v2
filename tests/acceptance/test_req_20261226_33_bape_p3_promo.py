"""Locked acceptance tests for REQ-20261226-33: BAPE P3 promo & price preview (readonly template generator)."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
PROMO_DIR = FUNCTIONS_DIR / "p4" / "bape" / "promo"
FRONT_PROMO = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "bape" / "promo"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "aape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)

FORBIDDEN_MERCHANT_WRITE_PATHS = (
    "/api/storeprice/update.json",
    "/api/admin/v1/item/batch/spu/edit",
    "/api/admin/v1/item/batch/sku/edit",
    "/api/admin/v1/item/batch/import",
)


class TestREQ2026122633BapeP3Promo(unittest.TestCase):
    def test_files_readonly_isolation_and_routing(self) -> None:
        self.assertTrue((PROMO_DIR / "service.py").is_file())
        self.assertTrue((PROMO_DIR / "engine.py").is_file())
        self.assertTrue((FRONT_PROMO / "BapePromoLaunchPanel.tsx").is_file())
        self.assertTrue((FRONT_PROMO / "BapePromoTaskDetailPanel.tsx").is_file())

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (PROMO_DIR, FRONT_PROMO):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css"):
                    text = path.read_text(encoding="utf-8")
                    self.assertEqual(token_re.findall(text), [], f"Cross-brand token in {path}")
                    for forbidden in FORBIDDEN_MERCHANT_WRITE_PATHS:
                        self.assertNotIn(forbidden, text)
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", text)

        service_src = (PROMO_DIR / "service.py").read_text(encoding="utf-8")
        self.assertIn("read_only", service_src)
        self.assertIn('module_id="P3"', service_src)

        reg = (REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "bape" / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p3-bape-promo", reg)
        self.assertIn("P3_CONFIG_WORKSPACE", reg)
        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p3/v1/bape/", loc)


if __name__ == "__main__":
    unittest.main()
