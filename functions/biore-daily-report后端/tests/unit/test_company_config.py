from datetime import date

import pytest

from biore_daily_report.application import pipeline
from biore_daily_report.core.models import RunStatus
from biore_daily_report.web.collection import load_collection_config


def test_core_file_mode_needs_no_plugin_config(monkeypatch, tmp_path):
    monkeypatch.setenv("P1_MODE", "core")
    monkeypatch.setenv("BIORE_COLLECTION_CONFIG", str(tmp_path / "missing.yaml"))
    assert load_collection_config() == {"verified": False, "sources": {}}


@pytest.mark.parametrize("contents", [None, "{}", "approved: false\noverrides: []\nadditions: []"])
def test_missing_or_empty_merchant_config_fails_report(monkeypatch, tmp_path, contents):
    monkeypatch.setenv("P1_MODE", "core")
    monkeypatch.setattr(pipeline, "CONFIG_ROOT", tmp_path)
    if contents is not None:
        (tmp_path / "sku_mapping_adjustments.yaml").write_text(contents, encoding="utf-8")
    result = pipeline.run_pipeline(
        date(2035, 1, 8), tmp_path / "template.xlsx", tmp_path, tmp_path / "output"
    )
    assert result.status == RunStatus.FAILED
    assert result.report_path is None
    assert any("sku_mapping_adjustments.yaml" in issue.message for issue in result.issues)
