"""Locked acceptance tests for REQ-20261226-24: Biore frontend workbench, L-001/L-006/L-007 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
BIORE_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "biore"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "columbia", "tory", "burch",
)

REQUIRED_FILES = (
    BIORE_FRONT_DIR / "constants.ts",
    BIORE_FRONT_DIR / "types.ts",
    BIORE_FRONT_DIR / "mapping.ts",
    BIORE_FRONT_DIR / "BioreMappingForm.tsx",
    BIORE_FRONT_DIR / "api.ts",
    BIORE_FRONT_DIR / "collector.ts",
    BIORE_FRONT_DIR / "recovery.ts",
    BIORE_FRONT_DIR / "BioreResultView.tsx",
    BIORE_FRONT_DIR / "BioreLaunchPanel.tsx",
    BIORE_FRONT_DIR / "BioreTaskDetailPanel.tsx",
    BIORE_FRONT_DIR / "registration.ts",
    BIORE_FRONT_DIR / "biore-review.css",
)


class TestREQ2026122624BioreFrontend(unittest.TestCase):
    def test_required_files_isolation_l006_and_sit_routing(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in BIORE_FRONT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".ts", ".tsx", ".css"):
                continue
            self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")

        css = (BIORE_FRONT_DIR / "biore-review.css").read_text(encoding="utf-8")
        self.assertNotIn("prefers-color-scheme: dark", css)

        reg = (BIORE_FRONT_DIR / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("P4_COLLECTOR_REVIEW", reg)
        self.assertIn("PORTABLE_REVIEW", reg)

        api_src = (BIORE_FRONT_DIR / "api.ts").read_text(encoding="utf-8")
        self.assertIn("/access-authorizations", api_src)
        self.assertIn("FILE_RETENTION_EXPIRED", api_src)

        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p4/v1/biore/", loc)
        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("BIORE_SIT_SERVICE", ops_portal)


if __name__ == "__main__":
    unittest.main()
