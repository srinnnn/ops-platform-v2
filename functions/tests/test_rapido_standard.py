"""Tests use independent synthetic controls. There is no merchant or network connection."""
import base64
import json
import subprocess
import sys
from copy import deepcopy
from pathlib import Path

import pytest

from p3.api import RAPIDO_BRAND
from p3.rapido_preview import rapido_preview
from p3.rapido_versions import Confirmations, InvalidStandard, digest
from p4.rapido_selection import compare_selection
from p4.tests.test_rapido_readonly import edit, sample
from p4.tools.rapido.promotion.inspect_promotion import _REGISTER, review
from rapido_file_review import Review


def expected(scope, **update):
    body = dict(name=scope["name"], kind=scope["kind"], scope="SELECTED", codes=["0019", "Other"],
                starts_at=scope["starts_at"].replace(" ", "T") + "+08:00",
                ends_at="2025-12-31T23:59:58+08:00", tiers=[{"threshold": "1", "value": "8.5"}])
    standard = rapido_preview({**body, **update}, RAPIDO_BRAND)["standard"]
    return dict(standard=standard, exclusion="LIST", excluded_codes=["CaseX"])


def ref(preview):
    return {name: preview[name] for name in ("version", "standard_sha256")}


def test_isolated_worker_starts_and_rejects_unregistered_activity(tmp_path):
    script = Path(__file__).resolve().parents[1] / "rapido_file_review.py"
    scope, packet = sample()
    seed = {"scope": scope, "packet": packet, "mode": "SAMPLE"}
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-X", "utf8", str(script), str(tmp_path)],
        input=json.dumps(seed) + "\n", capture_output=True, encoding="utf-8", cwd=tmp_path, check=True, timeout=30,
    )
    assert json.loads(result.stdout) == {"status": 503, "data": {"error": {"code": "OBSERVATION_UNAVAILABLE"}}}


def test_preview_confirm_reopen_and_stale_or_duplicate(tmp_path):
    scope, _ = sample()
    def connect():
        return Confirmations(tmp_path, 'LOCAL', scope, 'first')
    a, b = connect(), connect()
    v = a.preview(expected(scope))
    other = b.preview(expected(scope, codes=["Another"]))
    assert a.current() is None and b.current() is None
    for value in (dict(ref(v), version=True), dict(ref(v), standard_sha256="f" * 64), dict(ref(v), approved=True)):
        with pytest.raises(InvalidStandard):
            a.confirm(v, value)
    changed = deepcopy(v)
    changed["content"]["excluded_codes"] = ["New"]
    with pytest.raises(InvalidStandard):
        a.confirm(changed, ref(v))
    saved = a.confirm(v, ref(v))
    assert connect().current() == saved == a.confirm(None, ref(v))
    assert saved["confirmed_at"] and saved["state"] == "CONFIRMED" and saved["version"] == 1
    assert b.preview(expected(scope)) == saved
    with pytest.raises(InvalidStandard):
        b.confirm(other, ref(other))
    next_draft = b.preview(expected(scope, codes=["Another"]))
    assert next_draft["version"] == 2 and connect().current() == saved
    b.confirm(next_draft, ref(next_draft))
    assert connect().current()["version"] == 2
    with pytest.raises(InvalidStandard):
        a.confirm(v, ref(v))
    assert b.db.execute("SELECT count(*) FROM standard_versions").fetchone()[0] == 2
    assert Confirmations(tmp_path, 'LOCAL', scope, 'second').current() is None
    assert Confirmations(tmp_path, 'LOCAL', {**scope, "rule_id": "22"}, 'first').current() is None
    assert Confirmations(tmp_path, 'SAMPLE', scope, 'first').current() is None
    b.db.execute("UPDATE standard_versions SET checksum=? WHERE version=2", ("0" * 64,))
    b.db.commit()
    with pytest.raises(InvalidStandard):
        a.current()


def test_same_activity_independent_inputs_and_no_false_historical_verdict(tmp_path, monkeypatch):
    scope, packet = sample()
    edit(packet, "is_enable", checked=False)
    seed = {"scope": scope, "packet": packet, "mode": "SAMPLE"}
    with pytest.raises(InvalidStandard):
        Review(tmp_path, seed)
    monkeypatch.setitem(_REGISTER, digest(scope), "RAPIDO_BEANPOLE")
    service = Review(tmp_path, seed)
    assert service.request("review", {}, "first")["comparison"] is None
    monkeypatch.setattr("rapido_file_review.read_standard_file", lambda *args, **kwargs: expected(scope))
    draft = service.request("preview", base64.b64encode(b"file").decode(), "first")["record"]
    assert service.request("current", {}, "first")["record"] is None
    with pytest.raises(InvalidStandard):
        service.request("confirm", ref(draft), "changed-session")
    with pytest.raises(InvalidStandard):
        service.request("review", {"standard": expected(scope)}, "first")
    confirmed = service.request("confirm", ref(draft), "first")
    restarted = Review(tmp_path, seed)
    assert restarted.request("current", {}, "first") == confirmed
    report = restarted.request("review", {}, "first")
    comparison = report["comparison"]
    assert report["source"] == "SAMPLE_READ_ONLY" and report["outcome"] == "UNKNOWN"
    assert comparison["record"] == confirmed["record"]
    assert comparison["missing_codes"] == ["Other"] and comparison["extra_codes"] == ["CaseX"]
    assert comparison["excluded_selected"] == ["CaseX"]
    assert {r["field"] for r in comparison["differences"]} == {"结束时间", "多出的优惠档位"}
    assert any("档期内" in issue for issue in comparison["issues"])
    assert "codes" not in comparison["record"] and "standard" not in comparison["record"]


def test_incomplete_selection_mismatch_and_merchant_evidence(tmp_path, monkeypatch):
    scope, packet = sample()
    monkeypatch.setitem(_REGISTER, digest(scope), "RAPIDO_BEANPOLE")
    observation = review(dict(scope=scope, packet=packet))
    observation["requests"] = [dict(method=m, action=a, status=200) for m, a in
                               [("GET", "edit"), ("POST", "goods_query"), ("GET", "edit")]]
    seed = dict(scope=scope, packet=packet, mode="LOCAL", observation=observation)
    assert Review(tmp_path, seed).request("review", {}, "x")["comparison"] is None
    for sub, key, value in [("digests", "after", "x"), ("report", "selected_count", 0),
                            ("report", "coverage", "OTHER"), ("report", "captured_at", "2020-01-01T00:00:00Z")]:
        altered = deepcopy(seed)
        altered["observation"][sub][key] = value
        with pytest.raises(InvalidStandard):
            Review(tmp_path, altered)
    with pytest.raises(InvalidStandard):
        Review(tmp_path, {**seed, "mode": "SAMPLE"})
    observation["requests"].pop()
    with pytest.raises(InvalidStandard):
        Review(tmp_path, seed)


def test_when_all_known_fields_match_exclusions_and_scope_still_matter():
    scope, _ = sample()
    data = expected(scope)
    actual = {k: v for k, v in data["standard"].items() if k not in ("schema", "state", "brand_id", "shop_id")}
    result = compare_selection(data, actual, "2026-01-01T00:00:00Z")
    assert result["differences"] == [] and result["issues"] and "outcome" not in result
    changed = compare_selection(data, {**actual, "scope": "ALL", "codes": []}, "2026-01-01T00:00:00Z")
    assert changed["differences"][0]["field"] == "商品范围" and changed["missing_codes"] == []


@pytest.mark.parametrize("change", ["missing", "duplicate", "unchecked", "ambiguous"])
def test_unreliable_item_list_retains_only_header_differences(tmp_path, monkeypatch, change):
    scope, packet = sample()
    monkeypatch.setitem(_REGISTER, digest(scope), "RAPIDO_BEANPOLE")
    rows = packet["selection"]["rows"]
    if change == "missing":
        rows.pop()
    elif change == "duplicate":
        rows[-1]["code"] = rows[0]["code"]
    elif change == "unchecked":
        rows[0]["checked"] = False
    else:
        rows[0]["code"] = None
    with pytest.raises(ValueError):
        review({"scope": scope, "packet": packet})
    service = Review(tmp_path, {"scope": scope, "packet": packet, "mode": "SAMPLE"})
    draft = service.versions.preview(expected(scope))
    service.versions.confirm(draft, ref(draft))
    report = service.request("review", {}, "viewer")
    assert report["selection_issue"] and report["outcome"] == "UNKNOWN"
    assert all(report[k] is None for k in ("selected_count", "unique_codes", "rapido_titles", "beanpole_titles"))
    c = report["comparison"]
    assert {d["field"] for d in c["differences"]} == {"结束时间", "多出的优惠档位"}
    assert c["issues"] and not c["missing_codes"] and not c["extra_codes"] and not c["excluded_selected"]
    packet["after"]["subject"] = "其他主体"
    with pytest.raises(ValueError):
        Review(tmp_path, {"scope": scope, "packet": packet, "mode": "SAMPLE"})
