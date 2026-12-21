"""RAPIDO P3 -> Core -> isolated merchant -> P4, with no network transport."""

import json
import os
import subprocess
from copy import deepcopy
from functools import partial
from pathlib import Path

import pytest

from p3.api import create_application
from p3.tests.test_previews import invoke
from p3.tests.test_rapido_preview import APP, BRAND, PATH, digest, promotion
from p3.validation import PreviewError
from rapido_workbench import TestMerchant, core_request, handle
from rapido_workflow import PromotionWorkflow


ACTIVITY = "0123456789abcdef" * 2
PREFLIGHT = ("POST", "/inno/promotion_rule.php?act=validate_goods_id&is_ajax=1")
WRITE = ("POST", "/inno/promotion_rule.php")
READ = ("GET", "/inno/promotion_rule.php?act=edit&rule_id=1")


def preview(version=1, **changes):
    data = promotion(**{"codes": ["A010", "0012"], **changes})
    app = create_application(lambda _, brand, app_id: (brand, app_id) == (BRAND, APP))
    status, result, _ = invoke(app, PATH, data)
    assert status == 200 and result["writes_performed"] == 0
    assert result["standard_sha256"] == digest(result["standard"])
    return {"activity_id": ACTIVITY, "version": version, "standard_sha256": result["standard_sha256"], "input": data}


def reference(request):
    return {key: request[key] for key in ("activity_id", "version", "standard_sha256")}


def send(flow, action, body=None, *, error=None, status=200):
    reply = handle(flow, json.dumps({"action": action, "body": body}))
    assert reply["status"] == status, reply
    result = reply["body"]
    if error:
        assert result["error"]["code"] == error
    else:
        assert result["simulation"] is True
    return result


@pytest.fixture
def workflow():
    executable = os.environ.get("WORKSTATION_RAPIDO_CORE_FIXTURE")
    if not executable:
        # Keep the business tests runnable without the Go toolchain. Only snapshot storage is stubbed.
        rows = {}

        def memory_core(method, path, body=None):
            if method == "GET" and not path:
                return {"items": deepcopy(list(reversed(rows.values()))), "next_cursor": None}
            if method == "PUT":
                _, activity, version = path.split("/")
                rows.setdefault(path, {**deepcopy(body), "activity_id": activity, "version": int(version),
                                       "confirmed_by": "user", "confirmed_at": "2026-12-21T10:30:00Z"})
            if path not in rows:
                raise PreviewError("CORE_REFUSED", status=404)
            return deepcopy(rows[path])

        yield PromotionWorkflow(memory_core, TestMerchant(), "user")
        return

    with subprocess.Popen(
        [executable, "-test.run=^TestRapidoPromotionLocalBridge$", "-test.timeout=60s"],
        cwd=Path(__file__).resolve().parents[2] / "backend/internal/core",
        env={**os.environ, "RAPIDO_BRIDGE_TEST": "1"}, text=True, encoding="utf-8",
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as process:
        try:
            yield PromotionWorkflow(partial(core_request, process), TestMerchant(), "user")
        finally:
            output, _ = process.communicate(timeout=10)
            assert process.returncode == 0, output


def test_confirmation_retry_replacement_and_versioned_history(workflow):
    first = preview()
    ref = reference(first)
    merchant = workflow.merchant
    saved = send(workflow, "confirm", first)
    assert saved["configuration"] == "VERIFIED"
    assert saved["confirmed_by"] == "user" and saved["confirmed_at"]
    assert saved["standard"]["codes"] == ["0012", "A010"]
    assert digest(saved["standard"]) == ref["standard_sha256"]
    assert reference(saved) == ref
    assert send(workflow, "confirm", first) == send(workflow, "detail", ref) == saved
    assert merchant.calls == [PREFLIGHT, WRITE, READ]

    passed = send(workflow, "review", ref)["reviews"][0]
    assert passed["outcome"] == "PASS" and passed["checked_at"]
    assert reference(passed) == ref and not passed["issues"]
    send(workflow, "confirm", preview(2), error="UNCHANGED", status=409)
    second = preview(2, kind="QUANTITY_DISCOUNT", scope="ALL", codes=[],
                     tiers=[{"threshold": "2", "value": "8.5"}])
    edited = send(workflow, "confirm", second)
    assert edited["configuration"] == "VERIFIED"
    assert list(merchant.rows) == ["1"]
    fields = merchant.rows["1"]["fields"]
    assert fields["condition_type"] == "2" and fields["is_all_goods"] == "1" and fields["goods_ids"] == ""
    assert send(workflow, "confirm", second) == edited
    assert send(workflow, "confirm", first) == {**saved, "reviews": [passed]}
    assert merchant.calls == [PREFLIGHT, WRITE, READ, READ, PREFLIGHT, WRITE, READ]

    items = send(workflow, "list")["items"]
    assert [reference(item) for item in items] == [reference(second), ref]
    assert [item["configuration"] for item in items] == ["VERIFIED", "VERIFIED"]
    prior = send(workflow, "review", ref)
    assert prior["standard"] == saved["standard"]
    latest, earlier = prior["reviews"]
    assert earlier == passed and latest["outcome"] == "FAIL"
    assert {"field": "优惠类型", "expected": "满减", "actual": "满件折"} in latest["differences"]
    assert send(workflow, "detail", ref) == prior
    assert send(workflow, "detail", reference(second)) == edited
    assert send(workflow, "review", reference(second))["reviews"][0]["outcome"] == "PASS"


def test_reject_tampering_unconfirmed_versions_and_spoofed_actual(workflow):
    request = preview()
    ref = reference(request)
    changed = preview(name="另一次活动")
    send(workflow, "confirm", {**request, "input": changed["input"]}, status=409, error="PREVIEW_CHANGED")
    send(workflow, "confirm", {**request, "version": True}, status=422, error="INVALID_REFERENCE")
    send(workflow, "review", ref, status=404, error="CORE_REFUSED")
    assert not workflow.merchant.calls and not send(workflow, "list")["items"]

    saved = send(workflow, "confirm", request)
    send(workflow, "confirm", changed, status=409, error="INVALID_VERSION")
    send(workflow, "review", reference(changed), status=409, error="INVALID_VERSION")
    send(workflow, "review", {**ref, "actual": saved["standard"]}, status=422, error="INVALID_FIELDS")
    assert send(workflow, "detail", ref) == saved
    assert workflow.merchant.calls == [PREFLIGHT, WRITE, READ]


@pytest.mark.parametrize("field", ["confirmed_by", "standard", "version"])
def test_invalid_core_readback_stops_before_merchant_write(workflow, field):
    core = workflow.core

    def tampered(method, path, body=None):
        row = core(method, path, body)
        if method == "GET":
            if field == "standard":
                row["standard"]["allow_points"] = True
            else:
                row[field] = "other" if field == "confirmed_by" else 2
        return row

    workflow.core = tampered
    request = preview()
    send(workflow, "confirm", request, status=409, error="INVALID_VERSION")
    send(workflow, "review", reference(request), status=409, error="INVALID_VERSION")
    assert workflow.merchant.calls == [PREFLIGHT] and not workflow.merchant.rows


@pytest.mark.parametrize("response", [{"error": 1}, {"error": False}, None])
def test_preflight_blocks_confirmation_and_write(workflow, monkeypatch, response):
    merchant = workflow.merchant
    post = merchant.post

    def reject(path, data, **kwargs):
        assert ("POST", path) == PREFLIGHT
        post(path, data, **kwargs)
        return response

    monkeypatch.setattr(merchant, "post", reject)
    send(workflow, "confirm", preview(), status=422, error="PREFLIGHT_REJECTED")
    assert not send(workflow, "list")["items"]
    assert merchant.calls == [PREFLIGHT] and not merchant.rows


def test_wrong_catalog_shop_or_ambiguous_code_does_not_reach_preflight(workflow, monkeypatch):
    merchant = workflow.merchant
    request = preview()
    merchant.products["0012"].append("13")
    send(workflow, "confirm", request, status=422, error="INVALID_GOODS_MAPPING")
    merchant.products["0012"].pop()
    catalog = merchant.catalog
    monkeypatch.setattr(merchant, "catalog", lambda codes: {**catalog(codes), "shop": "other"})
    send(workflow, "confirm", request, status=422, error="WRONG_SHOP")
    assert not merchant.calls and not send(workflow, "list")["items"]


@pytest.mark.parametrize("failure", ["timeout", "missing", "wrong_activity"])
def test_lost_or_untrusted_receipt_never_replays_write(workflow, monkeypatch, failure):
    merchant = workflow.merchant
    post = merchant.post

    def uncertain(path, data, **kwargs):
        response = post(path, data, **kwargs)
        if ("POST", path) == PREFLIGHT:
            return response
        if failure == "timeout":
            raise TimeoutError("response lost after merchant accepted update")
        return None if failure == "missing" else {**response, "activity_id": "a" * 32}

    monkeypatch.setattr(merchant, "post", uncertain)
    request = preview()
    saved = send(workflow, "confirm", request)
    assert saved["configuration"] == "UNKNOWN" and list(merchant.rows) == ["1"]
    assert send(workflow, "confirm", request) == saved
    assert send(workflow, "review", reference(request))["reviews"][0]["outcome"] == "UNKNOWN"
    send(workflow, "confirm", preview(2, name="修改"), status=409, error="PREVIOUS_WRITE_UNKNOWN")
    assert len(send(workflow, "list")["items"]) == 1
    assert merchant.calls == [PREFLIGHT, WRITE]


def test_missing_edit_receipt_cannot_use_previous_versions_binding_as_proof(workflow, monkeypatch):
    send(workflow, "confirm", preview())
    update = preview(2, name="改版")
    post = workflow.merchant.post

    def lost_receipt(path, data, **kwargs):
        response = post(path, data, **kwargs)
        return None if ("POST", path) == WRITE else response

    monkeypatch.setattr(workflow.merchant, "post", lost_receipt)
    assert send(workflow, "confirm", update)["configuration"] == "UNKNOWN"
    reviewed = send(workflow, "review", reference(update))
    assert reviewed["reviews"][0]["outcome"] == "PASS"
    assert reviewed["configuration"] == "UNKNOWN"
    assert send(workflow, "confirm", update) == reviewed
    send(workflow, "confirm", preview(3, name="再次改版"), status=409, error="PREVIOUS_WRITE_UNKNOWN")
    assert workflow.merchant.calls == [PREFLIGHT, WRITE, READ, PREFLIGHT, WRITE, READ]


def test_interrupted_core_readback_cannot_overwrite_newer_configuration_on_retry(workflow):
    send(workflow, "confirm", preview())
    interrupted = preview(2, name="第二版")
    newer = preview(3, name="第三版")
    core = workflow.core

    def interrupted_read(method, path, body=None):
        if method == "GET" and path.endswith("/2"):
            raise TimeoutError("Core saved version 2 but readback timed out")
        return core(method, path, body)

    workflow.core = interrupted_read
    send(workflow, "confirm", interrupted, status=503, error="UNAVAILABLE")
    workflow.core = core
    assert send(workflow, "detail", reference(interrupted))["configuration"] == "NOT_SENT"
    assert send(workflow, "confirm", newer)["configuration"] == "VERIFIED"
    before = workflow.merchant.calls.copy()
    send(workflow, "confirm", interrupted, status=409, error="STALE_VERSION")
    assert workflow.merchant.calls == before
    assert workflow.merchant.rows["1"]["fields"]["rule_name"] == "第三版"
    assert send(workflow, "review", reference(newer))["reviews"][0]["outcome"] == "PASS"


def test_lost_core_put_replies_still_block_stale_retry_before_preflight(workflow):
    first = preview()
    assert send(workflow, "confirm", first)["configuration"] == "VERIFIED"
    second, third = preview(2, name="第二版"), preview(3, name="第三版")
    core = workflow.core
    drop_once = {f"/{ACTIVITY}/2", f"/{ACTIVITY}/3"}

    def lose_reply_after_commit(method, path, body=None):
        result = core(method, path, body)
        if method == "PUT" and path in drop_once:
            drop_once.remove(path)
            raise TimeoutError("Core committed the version but the reply was lost")
        return result

    workflow.core = lose_reply_after_commit
    for request in (second, third):
        send(workflow, "confirm", request, status=503, error="UNAVAILABLE")
    assert not drop_once
    workflow.core = core
    for request in (second, third):
        saved = send(workflow, "detail", reference(request))
        assert reference(saved) == reference(request) and saved["configuration"] == "NOT_SENT"
    merchant = workflow.merchant
    before = merchant.calls.copy()
    assert before.count(WRITE) == 1
    send(workflow, "confirm", second, status=409, error="STALE_VERSION")
    assert merchant.calls == before
    assert merchant.rows["1"]["fields"]["rule_name"] == first["input"]["name"]


@pytest.mark.parametrize("fault", ["shop", "brand", "activity_id", "rule_id", "empty", "incomplete"])
def test_unverified_readback_recovers_only_after_a_fresh_read(workflow, monkeypatch, fault):
    merchant = workflow.merchant
    read = merchant.read

    def incomplete(rule):
        row = read(rule)
        if fault == "empty":
            return None
        if fault == "incomplete":
            row["complete"] = False
        elif fault == "rule_id":
            row["fields"]["rule_id"] = "99"
        else:
            row[fault] = "other"
        return row

    request = preview()
    ref = reference(request)
    with monkeypatch.context() as patch:
        patch.setattr(merchant, "read", incomplete)
        assert send(workflow, "confirm", request)["configuration"] == "UNKNOWN"
        unknown = send(workflow, "review", ref)["reviews"][0]
        assert unknown["outcome"] == "UNKNOWN" and unknown["issues"]
    assert send(workflow, "confirm", request)["configuration"] == "UNKNOWN"
    recovered = send(workflow, "review", ref)
    assert recovered["configuration"] == "VERIFIED"
    assert recovered["reviews"][0]["outcome"] == "PASS" and recovered["reviews"][1] == unknown
    assert merchant.calls == [PREFLIGHT, WRITE, READ, READ, READ]


def test_written_values_and_each_review_are_read_independently(workflow, monkeypatch):
    merchant = workflow.merchant
    read = merchant.read

    def changed_readback(rule):
        merchant.rows[rule]["fields"]["start_time"] = "2026-12-31 22:01:31"
        return read(rule)

    request = preview()
    ref = reference(request)
    with monkeypatch.context() as patch:
        patch.setattr(merchant, "read", changed_readback)
        saved = send(workflow, "confirm", request)
    assert saved["configuration"] == "DIFFERENT"
    first = send(workflow, "review", ref)["reviews"][0]
    assert first["outcome"] == "FAIL"
    assert first["differences"] == [{"field": "开始时间", "expected": "2026-12-31 22:01:30+08:00",
                                     "actual": "2026-12-31 22:01:31+08:00"}]

    fields = merchant.rows["1"]["fields"]
    fields["start_time"] = "2026-12-31 22:01:30"
    fields["gift_val[0][2][8][0]"] = "11.00"
    second = send(workflow, "review", ref)["reviews"][0]
    assert second["outcome"] == "FAIL"
    assert second["differences"] == [{"field": "第2档优惠", "expected": "满100.00元减10.00元",
                                      "actual": "满100.00元减11.00元"}]

    fields["gift_val[0][2][8][0]"] = "10.00"
    fields["goods_ids"] = '{"2":"2","3":"3"}'
    third = send(workflow, "review", ref)["reviews"][0]
    assert third["outcome"] == "FAIL" and third["missing_codes"] == ["0012"] and third["extra_codes"] == ["AB123"]
    detail = send(workflow, "detail", ref)
    assert detail["standard"] == saved["standard"] and detail["reviews"] == [third, second, first]
    assert merchant.calls == [PREFLIGHT, WRITE, READ, READ, READ, READ]


def test_incomplete_tier_preserves_confirmed_time_difference(workflow):
    request = preview()
    send(workflow, "confirm", request)
    fields = workflow.merchant.rows["1"]["fields"]
    fields["start_time"] = "2026-12-31 22:01:31"
    del fields["gift_val[0][2][8][0]"]
    result = send(workflow, "review", reference(request))["reviews"][0]
    assert result["outcome"] == "UNKNOWN" and result["issues"]
    assert result["differences"] == [{"field": "开始时间", "expected": "2026-12-31 22:01:30+08:00",
                                      "actual": "2026-12-31 22:01:31+08:00"}]


def test_ambiguous_catalog_after_confirmation_is_unknown_even_if_codes_match(workflow):
    request = preview()
    assert send(workflow, "confirm", request)["configuration"] == "VERIFIED"
    merchant = workflow.merchant
    fields = merchant.rows["1"]["fields"]
    assert json.loads(fields["goods_ids"]) == {"1": "1", "2": "2"}
    del merchant.products["AB123"]
    merchant.codes["3"] = "0012"
    merchant.products["0012"] = ["1", "3"]
    fields["goods_ids"] = '{"3":"3","2":"2"}'
    result = send(workflow, "review", reference(request))["reviews"][0]
    assert result["outcome"] == "UNKNOWN" and result["issues"]
    assert merchant.calls == [PREFLIGHT, WRITE, READ, READ]


def test_swapped_catalog_bindings_cannot_pass_with_same_selected_ids_and_codes(workflow):
    request = preview()
    assert send(workflow, "confirm", request)["configuration"] == "VERIFIED"
    merchant = workflow.merchant
    assert merchant.codes["1"] == "0012" and merchant.codes["2"] == "A010"
    merchant.codes.update({"1": "A010", "2": "0012"})
    merchant.products.update({"0012": ["2"], "A010": ["1"]})
    result = send(workflow, "review", reference(request))["reviews"][0]
    assert result["outcome"] in {"UNKNOWN", "FAIL"}
    assert result["issues"] or result["differences"]
    assert merchant.calls == [PREFLIGHT, WRITE, READ, READ]


def test_12000_codes_missing_middle_page_is_unknown_and_not_a_confirmed_difference(workflow):
    codes = [f"S{i:05}" for i in range(1, 12001)]
    request = preview(codes=codes)
    ref = reference(request)
    saved = send(workflow, "confirm", request)
    assert saved["configuration"] == "VERIFIED" and saved["standard"]["codes"] == codes
    merchant = workflow.merchant
    assert len(json.loads(merchant.rows["1"]["fields"]["goods_ids"])) == len(codes)
    page = {merchant.products[code][0]: code for code in codes[5000:6000]}
    for item in page:
        del merchant.codes[item]
    incomplete = send(workflow, "review", ref)["reviews"][0]
    assert incomplete["outcome"] == "UNKNOWN" and incomplete["issues"]
    assert not incomplete["missing_codes"] and not incomplete["extra_codes"]
    merchant.codes.update(page)
    assert send(workflow, "review", ref)["reviews"][0]["outcome"] == "PASS"
    merchant.codes[merchant.products[codes[-1]][0]] = "B009"
    changed = send(workflow, "review", ref)["reviews"][0]
    assert changed["outcome"] == "FAIL"
    assert changed["missing_codes"] == ["S12000"] and changed["extra_codes"] == ["B009"]


@pytest.mark.skipif(not os.environ.get("WORKSTATION_RAPIDO_CORE_FIXTURE"), reason="requires local Go Core bridge")
def test_all_core_pages_and_oldest_snapshot_are_readable(workflow):
    request = preview()
    refs = []
    for index in range(51):
        current = {**request, "activity_id": f"{index:032x}"}
        send(workflow, "confirm", current)
        refs.append(reference(current))
    assert len(workflow.core("GET", "")["items"]) == 50
    items = send(workflow, "list")["items"]
    assert [reference(item) for item in items] == refs[::-1]
    assert all(item["configuration"] == "VERIFIED" for item in items)
    assert reference(send(workflow, "detail", refs[0])) == refs[0]
    assert send(workflow, "review", refs[0])["reviews"][0]["outcome"] == "PASS"
