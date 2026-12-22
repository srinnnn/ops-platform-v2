"""Local P3/P4 worker tests using synthetic workbooks and independent read-only responses."""

import base64
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock

import pytest

from p3.rapido_file import StandardFileError
from p3.rapido_versions import Confirmations, InvalidStandard, StandardChanged, digest
from p3.tests.test_rapido_file import packet as spreadsheet
from p4.rapido_brand import brand_counts
from p4.rapido_readonly import CaptureError
from p4.tests.test_rapido_readonly import edit, sample
from p4.tools.rapido.promotion.inspect_promotion import _REGISTER
from rapido_multi_review import MultiReview


def observation(rule_id="57", amount=False):
    scope, packet = sample(amount=amount)
    scope["rule_id"] = rule_id
    edit(packet, "rule_id", value=rule_id)
    a, b = {"id": "19", "code": "0019"}, {"id": "7", "code": "CaseX"}
    evidence = {"filters": ["190", "220", "221"], "stats": [
        {"brand": "0", "count": 2, "sample": [dict(a), dict(b)]},
        {"brand": "190", "count": 1, "sample": [a]},
        {"brand": "220", "count": 1, "sample": [b]},
        {"brand": "221", "count": 0, "sample": []},
    ]}
    return dict(scope=scope, packet=packet, listing={"total": 2, "pages": 1}, evidence=evidence)


def seed():
    return {"mode": "SAMPLE", "activities": [observation()["scope"], observation("58", amount=True)["scope"]]}


def workbook(scope, *, codes=("0019", "CaseX"), **cells):
    values = {"A1": "仅供模拟", "B4": scope["name"], "B5": scope["rule_id"],
              "B8": "2025-12-30 09:00:00", "B9": "2025-12-31 23:59:59",
              "B15": 1, "C15": "8.5", "B16": 3, "C16": "7.9999999999999999999"}
    if scope["kind"] == "AMOUNT_OFF":
        values.update(B7="满减", B14="门槛金额", C14="减免金额", B15="100.01", C15="0.01", B16=200, C16=20)
    goods = {f"B{i}": code for i, code in enumerate(codes, 5)}
    raw = spreadsheet({**values, **cells}, {**goods, "C5": "0007"})
    return base64.b64encode(raw).decode("ascii")


def reference(draft):
    return {key: draft[key] for key in ("version", "standard_sha256")}


def confirm(worker, scope, **cells):
    rule = scope["rule_id"]
    draft = worker.request("preview", workbook(scope, **cells), "editor", rule)["record"]
    assert draft["state"] == "PREVIEW" and not draft["confirmed_at"]
    return worker.request("confirm", reference(draft), "editor", rule)["record"]


def review(worker, response, run):
    rule = response["scope"]["rule_id"]
    worker.request("prepare", {}, "reader", rule, run)
    return worker.request("review", response, "reader", rule, run)


def test_pipe_lists_both_scopes_and_returns_only_facts_without_a_version(tmp_path):
    script = Path(__file__).resolve().parents[1] / "rapido_file_review.py"
    requests = [
        seed(), {"action": "activities"}, {"action": "reviewActivities"},
        {"action": "prepare", "activity": "57", "run": "first"},
        {"action": "review", "activity": "57", "run": "first", "body": observation()},
        {"action": "review", "activity": "57", "run": "first", "body": observation()},
    ]
    payload = [requests[0], *({"body": {}, "session": "viewer", **r} for r in requests[1:])]
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-X", "utf8", str(script), str(tmp_path)],
        input="".join(json.dumps(r) + "\n" for r in payload), encoding="utf-8",
        capture_output=True, cwd=tmp_path, check=True, timeout=30,
    )
    ready, p3, p4, start, report, replay = map(json.loads, result.stdout.splitlines())
    assert ready == start == {"status": 200, "data": {"mode": "SAMPLE"}}
    assert p3 == p4 == {"status": 200, "data": {"mode": "SAMPLE", "activities": [
        dict(scope, coverage="UNCONFIRMED") for scope in seed()["activities"]]}}
    facts = report["data"]
    assert report["status"] == 200 and facts["comparison"] is None and facts["outcome"] == "UNKNOWN"
    assert facts["source"] == "SAMPLE_READ_ONLY" and facts["coverage"] == "UNCONFIRMED"
    assert facts["brand_evidence"]["verified"] and facts["selected_count"] == 2
    assert "0019" not in result.stdout and "CaseX" not in result.stdout and not list(tmp_path.iterdir())
    assert replay["status"] == 409


def test_same_name_and_kind_distinct_confirmations_reopen_and_old_version(tmp_path, monkeypatch):
    first, other = observation()["scope"], observation("58")["scope"]
    settings = {"mode": "SAMPLE", "activities": [first, other]}
    monkeypatch.setitem(_REGISTER, digest(first), "RAPIDO_BEANPOLE")
    worker = MultiReview(tmp_path, settings)
    with pytest.raises(StandardFileError):
        worker.request("preview", workbook(other), "editor", "57")
    original = confirm(worker, first)
    assert worker.request("current", {}, "reader", "58")["record"] is None
    second = confirm(worker, other, B6="RAPIDO")
    newer = confirm(worker, first, C15="9")
    assert original["version"] == second["version"] == 1 and newer["version"] == 2
    assert len({r["standard_sha256"] for r in [original, second, newer]}) == 3
    reopened = MultiReview(tmp_path, settings)
    assert reopened.request("current", {}, "reader", "57")["record"] == newer
    assert reopened.request("current", {}, "reader", "58")["record"] == second
    assert [r["coverage"] for r in reopened.request("activities", {}, "reader")["activities"]] == [
        "RAPIDO_BEANPOLE", "RAPIDO"]
    stream = Confirmations(tmp_path, "SAMPLE", first, worker.activities["57"].owner)
    try:
        assert worker.activities["57"].record(stream.read(1)) == original
    finally:
        stream.db.close()
    assert not list(tmp_path.glob("*local*"))


@pytest.mark.parametrize("amount", [False, True])
def test_fresh_capture_reuses_standard_and_detects_new_schedule_tier_and_switch(tmp_path, monkeypatch, amount):
    worker = MultiReview(tmp_path, seed())
    rule = "58" if amount else "57"
    first, changed = observation(rule, amount), observation(rule, amount)
    saved = confirm(worker, first["scope"], B6="RAPIDO")
    clock = Mock()
    times = [datetime(2025, 12, 31, 10, minute, tzinfo=timezone.utc) for minute in (0, 1)]
    clock.now.side_effect = times
    monkeypatch.setattr("rapido_multi_review.datetime", clock)
    start = review(worker, first, "first")
    assert [d["field"] for d in start["comparison"]["differences"]] == ["参加品牌"]
    changed["scope"]["ends_at"] = "2025-12-31 23:59:58"
    edit(changed["packet"], "end_time", value=changed["scope"]["ends_at"])
    edit(changed["packet"], "is_allow_coupon", checked=False)
    edit(changed["packet"], "gift_val[54][11][8]" if amount else "gift_val[54][11][6]",
         value="20.01" if amount else "8")
    result = review(worker, changed, "next")
    assert [datetime.fromisoformat(r["captured_at"]) for r in (start, result)] == times
    assert result["outcome"] == "UNKNOWN" and result["rule_id"] == rule
    comparison = result["comparison"]
    assert comparison["record"] == saved == start["comparison"]["record"]
    assert "未知" in comparison["exclusion_check"] and "超出范围" in comparison["brand_check"]
    fields = {d["field"]: d["actual"] for d in comparison["differences"]}
    assert set(fields) == {"参加品牌", "使用优惠券", "结束时间", "第2档优惠"}
    assert fields["第2档优惠"] == ("满200.00元减20.01元" if amount else "满3件打8折")
    assert "CaseX" in fields["参加品牌"] and "0019" not in json.dumps(result)
    assert json.dumps(result).count("CaseX") == 1
    for action in ("activities", "reviewActivities"):
        listed = {item["rule_id"]: item for item in worker.request(action, {}, "editor")["activities"]}
        assert listed[rule]["ends_at"] == result["ends_at"]
        other = "57" if amount else "58"
        assert listed[other]["ends_at"] == first["scope"]["ends_at"]
    assert worker.activities[rule].scope == first["scope"]
    assert worker.request("current", {}, "editor", rule)["record"] == saved


def test_same_name_previews_are_independent_even_after_a_bad_file(tmp_path):
    a, b = observation()["scope"], observation("58")["scope"]
    worker = MultiReview(tmp_path, {"mode": "SAMPLE", "activities": [a, b]})
    first = worker.request("preview", workbook(a), "editor", "57")["record"]
    with pytest.raises(StandardFileError):
        worker.request("preview", workbook(a), "editor", "58")
    other = worker.request("preview", workbook(b, C15="9"), "editor", "58")["record"]
    with pytest.raises(InvalidStandard):
        worker.request("confirm", reference(other), "editor", "57")
    for draft in (first, other):
        rule = draft["rule_id"]
        saved = worker.request("confirm", reference(draft), "editor", rule)["record"]
        assert reference(saved) == reference(draft) and saved["rule_id"] == rule
        with pytest.raises(InvalidStandard):
            worker.request("confirm", reference(draft), "editor", rule)
        assert worker.request("current", {}, "editor", rule)["record"] == saved


def test_stale_reference_and_foreign_session_do_not_consume_current_preview(tmp_path):
    worker = MultiReview(tmp_path, seed())
    scope = observation()["scope"]
    prior = confirm(worker, scope)
    old = worker.request("preview", workbook(scope, C15="8.1"), "editor", "57")["record"]
    new = worker.request("preview", workbook(scope, C15="8.3"), "editor", "57")["record"]
    foreign = worker.request("preview", workbook(scope, C15="8.7"), "another", "57")["record"]
    for stale in (prior, old, foreign):
        with pytest.raises(InvalidStandard):
            worker.request("confirm", reference(stale), "editor", "57")
    saved = worker.request("confirm", reference(new), "editor", "57")["record"]
    assert saved["version"] == 2 and reference(saved) == reference(new)
    with pytest.raises(InvalidStandard):
        worker.request("confirm", reference(foreign), "another", "57")
    assert worker.request("current", {}, "editor", "57")["record"] == saved


def test_invalid_file_still_invalidates_same_session_same_activity(tmp_path):
    worker = MultiReview(tmp_path, seed())
    old = worker.request("preview", workbook(observation()["scope"]), "editor", "57")["record"]
    with pytest.raises(StandardFileError):
        worker.request("preview", workbook(observation("58")["scope"]), "editor", "57")
    with pytest.raises(InvalidStandard):
        worker.request("confirm", reference(old), "editor", "57")


@pytest.mark.parametrize("session,rule", [("other", "57"), ("editor", "58")])
def test_another_session_or_activity_cannot_confirm_or_discard_the_preview(tmp_path, session, rule):
    worker = MultiReview(tmp_path, seed())
    draft = worker.request("preview", workbook(observation()["scope"]), "editor", "57")["record"]
    with pytest.raises(InvalidStandard):
        worker.request("confirm", reference(draft), session, rule)
    assert worker.request("current", {}, "editor", "57")["record"] is None
    assert worker.request("confirm", reference(draft), "editor", "57")["record"]["version"] == 1


@pytest.mark.parametrize("session,rule,run", [
    ("other", "57", "new"), ("reader", "58", "new"), ("reader", "57", "old"),
])
def test_late_read_does_not_consume_newer_request(tmp_path, session, rule, run):
    worker = MultiReview(tmp_path, seed())
    worker.request("prepare", {}, "reader", "57", "old")
    worker.request("prepare", {}, "reader", "57", "new")
    with pytest.raises(InvalidStandard):
        worker.request("review", observation(), session, rule, run)
    assert worker.request("review", observation(), "reader", "57", "new")["rule_id"] == "57"


@pytest.mark.parametrize("during_comparison", [False, True])
def test_version_changes_before_or_during_comparison_require_a_new_read(tmp_path, monkeypatch, during_comparison):
    worker, other = MultiReview(tmp_path, seed()), MultiReview(tmp_path, seed())
    scope = observation()["scope"]
    confirm(worker, scope)
    worker.request("prepare", {}, "reader", "57", "first")
    if during_comparison:
        original = worker._review

        def interleaved(*args):
            report = original(*args)
            confirm(other, scope, C15=9)
            return report

        monkeypatch.setattr(worker, "_review", interleaved)
    else:
        confirm(other, scope, C15=9)
    changed = observation()
    changed["scope"]["starts_at"] = "2025-12-30 08:00:00"
    edit(changed["packet"], "start_time", value=changed["scope"]["starts_at"])
    with pytest.raises(StandardChanged):
        worker.request("review", changed, "reader", "57", "first")
    assert worker.request("reviewActivities", {}, "reader")["activities"][0]["starts_at"] == scope["starts_at"]
    assert review(other, observation(), "second")["comparison"]["record"]["version"] == 2


def test_reject_duplicate_unknown_rule_wrong_packet_unstable_capture_and_standard_injection(tmp_path):
    scope = observation()["scope"]
    with pytest.raises(InvalidStandard):
        MultiReview(tmp_path, {"mode": "SAMPLE", "activities": [scope, scope]})
    worker = MultiReview(tmp_path, seed())
    with pytest.raises(InvalidStandard):
        worker.request("prepare", {}, "reader", "99", "one")
    worker.request("prepare", {}, "reader", "57", "two")
    with pytest.raises(InvalidStandard):
        worker.request("review", observation("58", amount=True), "reader", "57", "two")
    changed = observation()
    changed["packet"]["after"]["fields"].pop()
    with pytest.raises(CaptureError):
        review(worker, changed, "three")
    with pytest.raises(InvalidStandard):
        review(worker, dict(observation(), standard=scope), "four")
    assert review(worker, observation(), "five")["comparison"] is None


@pytest.mark.parametrize("key,invalid", [("total", 0), ("pages", False), ("pages", "1")])
def test_invalid_list_summary_cannot_replace_a_fresh_read(tmp_path, key, invalid):
    worker = MultiReview(tmp_path, seed())
    response = observation()
    response["listing"][key] = invalid
    with pytest.raises(InvalidStandard):
        review(worker, response, "bad-list")


def test_brand_sport_is_not_grouped_with_beanpole_by_the_worker(tmp_path):
    worker = MultiReview(tmp_path, seed())
    data = observation()
    confirm(worker, data["scope"])
    stats = data["evidence"]["stats"]
    stats[3].update(count=1, sample=stats[2]["sample"])
    stats[2].update(count=0, sample=[])
    result = review(worker, data, "sport")
    assert result["brand_evidence"] == dict(rapido=1, beanpole=0, sport=1, unknown=0, verified=True)
    difference, = result["comparison"]["differences"]
    assert difference["field"] == "参加品牌" and "SPORT 1" in difference["actual"]


@pytest.mark.parametrize("coverage,brand,violation", [
    ("RAPIDO + BEANPOLE", 3, True), ("RAPIDO + BEANPOLE", 2, False), ("RAPIDO", 2, True),
])
def test_unknown_item_does_not_erase_a_verified_brand_match(tmp_path, coverage, brand, violation):
    worker = MultiReview(tmp_path, seed())
    data = observation()
    confirm(worker, data["scope"], B6=coverage)
    stats = data["evidence"]["stats"]
    for stat in stats[1:]:
        stat.update(count=0, sample=[])
    stats[brand].update(count=1, sample=stats[0]["sample"][:1])
    result = review(worker, data, "one-unknown")
    assert result["outcome"] == "UNKNOWN" and result["brand_evidence"]["unknown"] == 1
    assert not result["brand_evidence"]["verified"] and "CaseX" not in json.dumps(result)
    assert "1 个已选商品的品牌待核实" in "".join(result["comparison"]["issues"])
    if violation:
        difference, = result["comparison"]["differences"]
        assert difference["field"] == "参加品牌" and "0019" in difference["actual"]
    else:
        assert not result["comparison"]["differences"] and "0019" not in json.dumps(result)
    stats[1].update(count=1, sample=stats[brand]["sample"])
    conflict = review(worker, data, "overlap")
    assert conflict["brand_evidence"] is None and not conflict["comparison"]["differences"]


@pytest.mark.parametrize("allowed,sport", [(15, 1), (16, 1), (1, 16)])
def test_only_matched_outside_codes_are_reported_across_filter_page_boundary(tmp_path, allowed, sport):
    worker = MultiReview(tmp_path, seed())
    data = observation()
    rows = [dict(id=str(n), code=f"Code{n:03}") for n in range(1, allowed + sport + 1)]
    packet = data["packet"]
    ids = json.dumps({r["id"]: r["id"] for r in rows})
    edit(packet, "goods_ids", value=ids)
    packet["selection"].update(count=len(rows), goods_obj=ids, rows=[dict(r, checked=True) for r in rows])
    for stat, group in zip(data["evidence"]["stats"], [rows, rows[:allowed], [], rows[allowed:]]):
        stat.update(count=len(group), sample=group[:15])
    confirm(worker, data["scope"], codes=[r["code"] for r in rows])
    result = review(worker, data, "first-page")
    assert result["outcome"] == "UNKNOWN"
    assert result["brand_evidence"]["verified"] == (max(allowed, sport) <= 15)
    comparison = result["comparison"]
    difference, = comparison["differences"]
    assert difference["field"] == "参加品牌"
    assert all(r["code"] in difference["actual"] for r in rows[allowed:allowed + 15])
    assert not any(r["code"] in json.dumps(result) for r in rows[:allowed] + rows[allowed + 15:])
    if max(allowed, sport) > 15:
        assert "1 个已选商品的品牌待核实" in "".join(comparison["issues"])


def test_unknown_brand_and_title_only_or_incomplete_selection_are_not_verified(tmp_path):
    worker = MultiReview(tmp_path, seed())
    confirm(worker, observation()["scope"])
    data = observation()
    data["evidence"]["stats"][2].update(count=0, sample=[])
    result = review(worker, data, "unknown")
    assert result["brand_evidence"] == dict(rapido=1, beanpole=0, sport=0, unknown=1, verified=False)
    assert "待核实" in result["comparison"]["brand_check"] and result["outcome"] == "UNKNOWN"
    data["evidence"] = None
    title_only = review(worker, data, "titles")
    assert title_only["beanpole_titles"] == 1 and title_only["brand_evidence"] is None
    assert not title_only["comparison"]["differences"] and "待核实" in title_only["comparison"]["brand_check"]
    data = observation()
    data["packet"]["selection"]["rows"].pop()
    partial = review(worker, data, "partial")
    assert partial["selection_issue"] and partial["brand_evidence"] is None and partial["selected_count"] is None
    assert not partial["comparison"]["missing_codes"] and not partial["comparison"]["excluded_selected"]


@pytest.mark.parametrize("mutate", [
    lambda e: e.update(filters=["191", "220", "221"]),
    lambda e: e.update(filters=["190", "220", "220"]),
    lambda e: e["stats"][0].update(count=1),
    lambda e: e["stats"][1].update(count=True),
    lambda e: e["stats"][2].update(brand="221"),
    lambda e: e["stats"][1]["sample"][0].update(code="19"),
    lambda e: e["stats"][2]["sample"][0].update(id="123"),
    lambda e: e["stats"][2].update(sample=e["stats"][1]["sample"]),
    lambda e: e["stats"][0]["sample"].pop(),
])
def test_invalid_brand_filter_or_sample_does_not_assign_brands(mutate):
    data = observation()
    mutate(data["evidence"])
    assert brand_counts(data["packet"]["selection"], data["evidence"]) is None


def test_first_filter_page_cannot_prove_the_entire_assignment():
    rows = [{"id": str(n), "code": f"{n:04}"} for n in range(1, 17)]
    evidence = observation()["evidence"]
    for stat in evidence["stats"][:2]:
        stat.update(count=16, sample=rows[:15])
    evidence["stats"][2].update(count=0, sample=[])
    result = brand_counts({"rows": rows, "count": 16}, evidence)
    assert result["rapido"] == 16 and not result["verified"]


def test_shared_identity_ignores_schedule_drift_before_first_confirmation(tmp_path, monkeypatch):
    first = observation()["scope"]
    identity = digest({k: first[k] for k in ("rule_id", "name", "kind")})
    monkeypatch.setitem(_REGISTER, "identity:" + identity, "RAPIDO_BEANPOLE")
    changed = dict(first, ends_at="2026-01-01 00:00:00")
    worker = MultiReview(tmp_path, {"mode": "SAMPLE", "activities": [changed, observation("58")["scope"]]})
    listing = worker.request("activities", {}, "reader")["activities"]
    assert [row["coverage"] for row in listing] == ["RAPIDO_BEANPOLE", "UNCONFIRMED"]
    with pytest.raises(StandardFileError):
        confirm(worker, first, B6="RAPIDO")
    approved = confirm(worker, first)
    original = MultiReview(tmp_path, seed())
    assert original.request("current", {}, "reader", "57")["record"] == approved
