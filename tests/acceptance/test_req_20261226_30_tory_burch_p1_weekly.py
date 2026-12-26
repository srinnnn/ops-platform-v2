"""Locked acceptance tests for REQ-20261226-30: Tory Burch P1 weekly report backend, extension & frontend."""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
TB_DIR = FUNCTIONS_DIR / "p4" / "tory_burch"
TB_EXT_DIR = REPO_ROOT / "frontend" / "extensions" / "tory-burch"
TB_FRONT_DIR = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "tory-burch"
DEPLOY_DIR = REPO_ROOT / "frontend" / "deploy"
BEE_ASSETS_SCRIPT = REPO_ROOT / "frontend" / "tools" / "bee-build-assets.py"

OTHER_BRAND_TOKENS = (
    "af", "anf", "hco", "abercrombie", "hollister",
    "bape", "aape", "rapido", "rituals", "biore", "columbia",
)


class TestREQ2026122630ToryBurchP1Weekly(unittest.TestCase):
    def test_required_files_isolation_and_routing(self) -> None:
        for path in (
            TB_DIR / "service.py",
            TB_DIR / "engine.py",
            TB_DIR / "sit_runtime.py",
            FUNCTIONS_DIR / "Dockerfile.tory-burch",
            TB_EXT_DIR / "assembly.json",
            TB_EXT_DIR / "collector.mjs",
            TB_FRONT_DIR / "registration.ts",
            TB_FRONT_DIR / "ToryBurchLaunchPanel.tsx",
            TB_FRONT_DIR / "ToryBurchTaskDetailPanel.tsx",
        ):
            self.assertTrue(path.is_file(), f"Missing required file: {path}")

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (TB_DIR, TB_EXT_DIR, TB_FRONT_DIR):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css", ".mjs", ".js", ".json"):
                    self.assertEqual(token_re.findall(path.read_text(encoding="utf-8")), [], f"Cross-brand token in {path}")
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", path.read_text(encoding="utf-8"))

        assembly = json.loads((TB_EXT_DIR / "assembly.json").read_text(encoding="utf-8"))
        self.assertEqual(assembly["version"], "0.4.0")
        self.assertEqual(assembly["modules"][0]["namespace"], "tory-burch-weekly")

        reg = (TB_FRONT_DIR / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p1-tb-channel-weekly", reg)
        self.assertIn("P1_REPORT_WORKSPACE", reg)

        loc = (DEPLOY_DIR / "core-sit.location").read_text(encoding="utf-8")
        self.assertIn("location ^~ /api/p1/v1/tory-burch/", loc)
        ops_portal = (DEPLOY_DIR / "ops-portal").read_text(encoding="utf-8")
        self.assertIn("TORY_BURCH_SIT_SERVICE", ops_portal)

        verify_proc = subprocess.run(
            [sys.executable, str(BEE_ASSETS_SCRIPT), "--source"],
            cwd=REPO_ROOT, capture_output=True, text=True,
        )
        self.assertEqual(verify_proc.returncode, 0, f"bee-build-assets failed:\n{verify_proc.stdout}\n{verify_proc.stderr}")


if __name__ == "__main__":
    unittest.main()
