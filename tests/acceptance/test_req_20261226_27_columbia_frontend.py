"""Locked acceptance tests for REQ-20261226-27: Columbia frontend workbench, L-001/L-006/L-007 & SIT nginx."""
from __future__ import annotations

from pathlib import Path
import re
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FRONTEND_DIR = REPO_ROOT / "frontend" / "frontend"
COLUMBIA_FRONT_DIR = FRONTEND_DIR / "src" / "brands" / "columbia"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "biore", "tory", "burch",
)

REQUIRED_FILES = (
    COLUMBIA_FRONT_DIR / "constants.ts",
    COLUMBIA_FRONT_DIR / "types.ts",
    COLUMBIA_FRONT_DIR / "api.ts",
    COLUMBIA_FRONT_DIR / "collector.ts",
    COLUMBIA_FRONT_DIR / "recovery.ts",
    COLUMBIA_FRONT_DIR / "ColumbiaResultView.tsx",
    COLUMBIA_FRONT_DIR / "ColumbiaLaunchPanel.tsx",
    COLUMBIA_FRONT_DIR / "ColumbiaTaskDetailPanel.tsx",
    COLUMBIA_FRONT_DIR / "registration.ts",
    COLUMBIA_FRONT_DIR / "columbia-review.css",
)


class TestREQ2026122627ColumbiaFrontend(unittest.TestCase):
    def test_required_files_isolation_l006_and_sit_routing(self) -> None:
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for path in COLUMBIA_FRONT_DIR.rglob("*"):
            if not path.is_file() or path.suffix not in (".ts", ".tsx", ".css"):
                continue
            self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")

        css = (COLUMBIA_FRONT_DIR / "columbia-review.css").read_text(encoding="utf-8")
        self.assertNotIn("prefers-color-scheme: dark", css)

        reg = (COLUMBIA_FRONT_DIR / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("P4_COLLECTOR_REVIEW", reg)
        self.assertIn("PORTABLE_REVIEW", reg)

        api_src = (COLUMBIA_FRONT_DIR / "api.ts").read_text(encoding="utf-8")
        self.assertIn("/access-authorizations", api_src)
        self.assertIn("FILE_RETENTION_EXPIRED", api_src)

        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p4/v1/columbia/", loc)
        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("COLUMBIA_SIT_SERVICE", ops_portal)


if __name__ == "__main__":
    unittest.main()
