"""Locked acceptance tests for REQ-20261226-21: AAPE frontend workbench, L-001/L-006/L-007 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
AAPE_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "aape"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)

REQUIRED_FILES = (
    AAPE_FRONT_DIR / "constants.ts",
    AAPE_FRONT_DIR / "types.ts",
    AAPE_FRONT_DIR / "mapping.ts",
    AAPE_FRONT_DIR / "AapeMappingForm.tsx",
    AAPE_FRONT_DIR / "api.ts",
    AAPE_FRONT_DIR / "collector.ts",
    AAPE_FRONT_DIR / "recovery.ts",
    AAPE_FRONT_DIR / "AapeResultView.tsx",
    AAPE_FRONT_DIR / "AapeLaunchPanel.tsx",
    AAPE_FRONT_DIR / "AapeTaskDetailPanel.tsx",
    AAPE_FRONT_DIR / "registration.ts",
    AAPE_FRONT_DIR / "aape-review.css",
)


class TestREQ2026122621AapeFrontend(unittest.TestCase):
    def test_required_files_isolation_l006_and_sit_routing(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in AAPE_FRONT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".ts", ".tsx", ".css"):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertEqual(token_re.findall(text), [], f"Cross-brand token in {path}")

        # L-006: must not override --dw-* via prefers-color-scheme: dark
        css = (AAPE_FRONT_DIR / "aape-review.css").read_text(encoding="utf-8")
        self.assertNotIn("prefers-color-scheme: dark", css)

        # Dual entry compatibility: P4_COLLECTOR_REVIEW and PORTABLE_REVIEW
        reg = (AAPE_FRONT_DIR / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("P4_COLLECTOR_REVIEW", reg)
        self.assertIn("PORTABLE_REVIEW", reg)

        # L-007: Core employee file authorization download
        api_src = (AAPE_FRONT_DIR / "api.ts").read_text(encoding="utf-8")
        self.assertIn("/access-authorizations", api_src)
        self.assertIn("FILE_RETENTION_EXPIRED", api_src)

        # SIT nginx routing
        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p4/v1/aape/", loc)
        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("AAPE_SIT_SERVICE", ops_portal)


if __name__ == "__main__":
    unittest.main()
