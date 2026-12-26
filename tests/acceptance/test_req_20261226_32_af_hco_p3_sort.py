"""Locked acceptance tests for REQ-20261226-32: AF/HCO P3 sort preview backend & frontend."""
from __future__ import annotations

from pathlib import Path
import re
import sys
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
SORT_DIR = FUNCTIONS_DIR / "p4" / "af_hco" / "sort_preview"
FRONT_SORT = REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "sort"

OTHER_BRAND_TOKENS = (
    "bape", "aape", "rapido", "rituals", "biore", "columbia", "tory", "burch",
)


class TestREQ2026122632AfHcoP3Sort(unittest.TestCase):
    def test_files_isolation_and_sort_priority_rule(self) -> None:
        self.assertTrue((SORT_DIR / "service.py").is_file())
        self.assertTrue((SORT_DIR / "engine.py").is_file())
        self.assertTrue((FRONT_SORT / "AfHcoSortLaunchPanel.tsx").is_file())
        self.assertTrue((FRONT_SORT / "AfHcoSortTaskDetailPanel.tsx").is_file())

        token_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.I)
        for root in (SORT_DIR, FRONT_SORT):
            for path in root.rglob("*"):
                if path.is_file() and path.suffix in (".py", ".ts", ".tsx", ".css"):
                    text = path.read_text(encoding="utf-8")
                    self.assertEqual(token_re.findall(text), [], f"Cross-brand token in {path}")
                    if path.suffix == ".css":
                        self.assertNotIn("prefers-color-scheme: dark", text)

        reg = (REPO_ROOT / "frontend" / "frontend" / "src" / "brands" / "af-hco" / "registration.ts").read_text(encoding="utf-8")
        self.assertIn("p3-af-hco-sort", reg)
        self.assertIn("P3_CONFIG_WORKSPACE", reg)

        if str(FUNCTIONS_DIR) not in sys.path:
            sys.path.insert(0, str(FUNCTIONS_DIR))
        from p4.af_hco.sort_preview.engine import sort_preview

        result = sort_preview(
            {
                "listing_date": "2026-12-26",
                "groups": [
                    {
                        "category": "男上",
                        "new_products": [
                            {"code": "P-WHITE", "source_row": 2, "grade": "WHITE"},
                            {"code": "P-SCENE", "source_row": 5, "grade": "SCENE_MODEL"},
                            {"code": "P-MODEL", "source_row": 3, "grade": "MODEL"},
                        ],
                        "snapshot": [],
                    }
                ],
            },
            "e4df136a99874a164cf5910e8f8921c9",
        )
        ordered = [item["code"] for item in result["groups"][0]["ordered_new_products"]]
        self.assertEqual(ordered, ["P-SCENE", "P-MODEL", "P-WHITE"])


if __name__ == "__main__":
    unittest.main()
