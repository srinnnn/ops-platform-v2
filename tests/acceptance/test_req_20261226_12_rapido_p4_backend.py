"""Locked acceptance tests for REQ-20261226-12: RAPIDO 5-in-1 P4 backend module & SIT runtime."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parents[2]
FUNCTIONS_DIR = REPO_ROOT / "functions"
RAPIDO_DIR = FUNCTIONS_DIR / "p4" / "rapido"
REQUIREMENTS_CI = FUNCTIONS_DIR / "requirements-ci.txt"

OTHER_BRAND_TOKENS = (
    "af",
    "anf",
    "hco",
    "abercrombie",
    "hollister",
    "bape",
    "aape",
    "rituals",
    "biore",
)

REQUIRED_FILES = (
    RAPIDO_DIR / "__init__.py",
    RAPIDO_DIR / "domain.py",
    RAPIDO_DIR / "workbooks.py",
    RAPIDO_DIR / "listing_engine.py",
    RAPIDO_DIR / "price_engine.py",
    RAPIDO_DIR / "coupon_engine.py",
    RAPIDO_DIR / "promotion_engine.py",
    RAPIDO_DIR / "service.py",
    RAPIDO_DIR / "sit_runtime.py",
    FUNCTIONS_DIR / "Dockerfile.rapido",
    FUNCTIONS_DIR / "Dockerfile.rapido.dockerignore",
)

PYTEST_ACCEPTANCE_SCRIPT = r'''
from __future__ import annotations

import base64
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
from io import BytesIO
import json
from uuid import uuid4
import zipfile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import openpyxl
import pytest

from p4.core_files import FileArchiveError
from p4.core_service_files import FILE_RETENTION_EXPIRED_CODE
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import RETENTION_STATE_DETAIL_PRUNED

from p4.rapido.domain import (
    APPLICATION_ID,
    EXECUTION_CONTRACT,
    EXPECTED_ORIGIN,
    EXPECTED_SHOP,
    MERCHANT_SUBJECT,
    P3_APPLICATION_ID,
    RAPIDO_BRAND_ID,
    SHOP_ID,
    STORE_NAME,
)
from p4.rapido.workbooks import build_generated_products_xlsx, read_workbook_sheets
from p4.rapido.listing_engine import (
    expected_title,
    generate_products,
    review_listing_after,
    review_listing_before,
    to_rule_records,
    validate_rules,
)
from p4.rapido.price_engine import review_prices, review_times, run_price_review
from p4.rapido.coupon_engine import (
    DEFAULT_COUPON_RULES,
    FIXED_COUPON_RULES,
    analyze_coupon_times,
    evaluate_coupon_capture,
    inspect_coupon_rules,
)
from p4.rapido.promotion_engine import (
    brand_counts,
    compare_promotion_live,
    inspect_promotion_capture,
    preview_manual_standard,
    read_standard_file,
    standard_template,
    valid_registration,
)
from p4.rapido.service import RapidoReviewModule
from p4.rapido.sit_runtime import load_sit_config


def _make_xlsx(sheets: dict[str, list[list[object]]], *, date1904: bool = False) -> bytes:
    wb = openpyxl.Workbook()
    if date1904:
        wb.epoch = openpyxl.utils.datetime.CALENDAR_MAC_1904
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet(title=name)
        first = False
        ws.title = name
        for row in rows:
            ws.append(list(row))
    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _make_rules_xlsx() -> bytes:
    wb = openpyxl.Workbook()
    ws_color = wb.active
    ws_color.title = "颜色编码&规格值"
    ws_color["B3"] = "1"
    ws_color["C3"] = "黑色"
    ws_color["D3"] = "1"
    ws_color["B4"] = "10"
    ws_color["C4"] = "象牙色"
    ws_color["D4"] = "0"

    ws_size = wb.create_sheet("尺码编码&规格值")
    # CN upper -> B, C, D; CN lower -> E, F, G; BF new -> T, U, V; BF old -> Z, AA, AB
    ws_size["T4"], ws_size["U4"], ws_size["V4"] = "160", "160/84A(160)", "160/84A(160)"
    ws_size["T5"], ws_size["U5"], ws_size["V5"] = "165", "165/88A(165)", "165/88A(165)"
    ws_size["T6"], ws_size["U6"], ws_size["V6"] = "170", "170/92A(170)", "170/92A(170)"
    ws_size["Z4"], ws_size["AA4"], ws_size["AB4"] = "160", "160/80A(160)", "160/80A(160)"

    ws_cat = wb.create_sheet("商品所属分类id")
    # BF -> E, F, G
    ws_cat["E3"], ws_cat["F3"], ws_cat["G3"] = "11", "外套", 101

    buf = BytesIO()
    wb.save(buf)
    return buf.getvalue()


class _FakeAuthorizer:
    def __init__(self) -> None:
        self.current_employee = "emp-rapido-1"
        self.allowed_actions: set[str] = {"view", "execute", "file.upload"}

    def authenticate(self, request, *, brand_id: str, application_id: str, actions):
        actor = request.headers.get("X-Test-Employee", self.current_employee)
        if not set(actions) <= self.allowed_actions:
            raise HTTPException(403, "PERMISSION_DENIED")
        return actor


class _FakeTaskStore:
    def __init__(self) -> None:
        self.tasks: dict[str, dict] = {}
        self.idempotency: dict[tuple[tuple[str, str], str, str], tuple[str, str]] = {}

    def create(self, *, scope, owner: str, idempotency_key: str, fields: dict, projector=None) -> dict:
        fp = hashlib.sha256(json.dumps(fields, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
        key = (scope, owner, idempotency_key)
        if key in self.idempotency:
            tid, old_fp = self.idempotency[key]
            if old_fp != fp:
                raise HTTPException(409, "IDEMPOTENCY_CONFLICT")
            return deepcopy(self.tasks[tid])
        tid = uuid4().hex
        now = datetime.now(timezone.utc).isoformat()
        task = {
            "task_id": tid,
            "employee_id": owner,
            "brand_id": scope[0],
            "application_id": scope[1],
            "created_at": now,
            "updated_at": now,
            **deepcopy(fields),
            "revision": 1,
            "_pilot_archive": {},
        }
        self.tasks[tid] = task
        self.idempotency[key] = (tid, fp)
        return deepcopy(task)

    def get(self, task_id: str, *, scope) -> dict:
        task = self.tasks.get(task_id)
        if not task or (task["brand_id"], task["application_id"]) != scope:
            raise HTTPException(404, "TASK_NOT_FOUND")
        return deepcopy(task)

    def list(self, *, scope, owner: str, cursor: str = "0", idempotency_key: str | None = None) -> dict:
        if idempotency_key:
            hit = self.idempotency.get((scope, owner, idempotency_key))
            items = [deepcopy(self.tasks[hit[0]])] if hit else []
            return {"items": items, "next_cursor": ""}
        items = [
            deepcopy(t)
            for t in self.tasks.values()
            if (t["brand_id"], t["application_id"]) == scope and t["employee_id"] == owner
        ]
        return {"items": items, "next_cursor": ""}

    def mutate(self, task_id: str, *, scope, transition, projector=None) -> dict:
        task = self.get(task_id, scope=scope)
        if task.get("retention_state") == RETENTION_STATE_DETAIL_PRUNED:
            raise HTTPException(409, "TASK_WORKSPACE_RETENTION_PRUNED")
        transition(task)
        task["revision"] = int(task.get("revision", 1)) + 1
        task["updated_at"] = datetime.now(timezone.utc).isoformat()
        self.tasks[task_id] = deepcopy(task)
        return deepcopy(task)


class _FakeFiles:
    def __init__(self) -> None:
        self.uploads: list[dict] = []
        self.blobs: dict[str, bytes] = {}
        self.pruned_ids: set[str] = set()

    def archive_bytes(self, task: dict, *, role: str, filename: str, content: bytes, content_type: str, operation_id: str | None = None) -> dict:
        fid = uuid4().hex
        op = operation_id or uuid4().hex
        sha = hashlib.sha256(content).hexdigest()
        meta = {
            "file_id": fid,
            "operation_id": op,
            "role": role,
            "filename": filename,
            "size": len(content),
            "sha256": sha,
            "content_type": content_type,
        }
        self.uploads.append(meta)
        self.blobs[fid] = content
        return meta

    def download_archived(self, request, task: dict, item: dict, *, original: bool) -> bytes:
        fid = item["file_id"]
        if fid in self.pruned_ids:
            raise FileArchiveError(FILE_RETENTION_EXPIRED_CODE)
        return self.blobs[fid]


def _make_app():
    auth = _FakeAuthorizer()
    store = _FakeTaskStore()
    files = _FakeFiles()
    cfg = ReviewServiceConfig(
        public_origin="https://rscsiyu-sit.baozun.com",
        core_origin="https://rscsiyu-sit.baozun.com",
        allowed_scopes=frozenset({(RAPIDO_BRAND_ID, APPLICATION_ID)}),
    )
    app = create_review_service_app(
        cfg,
        modules=[RapidoReviewModule()],
        authorizer=auth,
        store=store,
        files=files,
    )
    return TestClient(app), auth, store, files


def _sample_coupon_packet(task_id: str, standard_sha: str, coupon_ids: list[str], *, subject: str = MERCHANT_SUBJECT):
    records = []
    for cid in coupon_ids:
        records.append({
            "url": f"{EXPECTED_ORIGIN}/inno/bonus.php?act=edit&type_id={cid}",
            "number": f"20261226{cid}-YHQ",
            "publicationStatus": "已发布",
            "fields": {
                "优惠券名称": f"测试满减券{cid}",
                "优惠券类型": "满减券",
                "订单满金额（元）": "200",
                "抵扣金额（元）": "30",
                "有效期类型": "规定时间",
                "有效期—开始时间": "2026-12-26 00:00",
                "有效期—结束时间": "2026-12-31 23:59",
                "是否开启自叠加": "否",
                "是否与其它券叠加": "否",
                "是否参加常规促销": "是",
                "是否还原商品原价": "否",
            },
            "warnings": [],
            "pageSchema": [
                {"label": "优惠券名称"},
                {"label": "优惠券类型"},
                {"label": "订单满"},
                {"label": "有效期类型"},
                {"label": "有效期"},
                {"label": "是否开启自叠加"},
                {"label": "是否与其它券叠加"},
                {"label": "是否参加常规促销"},
                {"label": "是否还原商品原价"},
            ],
        })
    return {
        "task_id": task_id,
        "standard_sha256": standard_sha,
        "operation": "coupon",
        "collection_complete": True,
        "records": records,
        "platform_identity": {
            "version": 1,
            "context_kind": "MERCHANT_GLOBAL",
            "source_url": records[-1]["url"],
            "subject_selector": ".login_brand",
            "subject_count": 1,
            "subject": subject,
            "coupon_ids": list(coupon_ids),
            "expected_shop": dict(EXPECTED_SHOP),
            "coupon_shop_scope": "UNKNOWN",
            "coupon_brand_scope": "UNKNOWN",
        },
    }


def _sample_promotion_scope(rule_id: str = "8801", kind: str = "AMOUNT_OFF") -> dict:
    return {
        "rule_id": rule_id,
        "name": "冬季满减测试活动",
        "kind": kind,
        "starts_at": "2026-12-26 00:00:00",
        "ends_at": "2026-12-31 23:59:59",
    }


def _sample_promotion_packet(scope: dict, *, enabled: bool = True, selected_codes: list[str] | None = None):
    is_amount = scope["kind"] == "AMOUNT_OFF"
    is_all = selected_codes is None
    goods_map = {str(100 + i): str(100 + i) for i in range(len(selected_codes or []))}
    fields = [
        {"name": "act", "value": "update", "checked": None},
        {"name": "rule_type", "value": "0", "checked": None},
        {"name": "condition_type", "value": "1" if is_amount else "2", "checked": None},
        {"name": "rule_id", "value": scope["rule_id"], "checked": None},
        {"name": "rule_name", "value": scope["name"], "checked": None},
        {"name": "start_time", "value": scope["starts_at"], "checked": None},
        {"name": "end_time", "value": scope["ends_at"], "checked": None},
        {"name": "time_type", "value": "0", "checked": None},
        {"name": "limit_weekdays", "value": "[]", "checked": None},
        {"name": "limit_days", "value": "[]", "checked": None},
        {"name": "valid_start_time", "value": "00:00:00", "checked": None},
        {"name": "valid_end_time", "value": "23:59:59", "checked": None},
        {"name": "goods_ids", "value": "" if is_all else json.dumps(goods_map, separators=(",", ":")), "checked": None},
        {"name": "is_all_goods", "value": "1", "checked": is_all},
        {"name": "is_all_goods", "value": "0", "checked": not is_all},
        {"name": "user_rank[]", "value": "1", "checked": True},
        {"name": "user_rank[]", "value": "2", "checked": True},
        {"name": "is_enable", "value": "on", "checked": enabled},
        {"name": "is_limit", "value": "1", "checked": False},
        {"name": "is_allow_coupon", "value": "1", "checked": True},
        {"name": " is_allow_point", "value": "1", "checked": False},
        {"name": "is_allow_cashcoupon", "value": "1", "checked": False},
        {"name": "restore_market_price", "value": "1", "checked": False},
        {"name": "is_allow_redpack", "value": "1", "checked": False},
        {"name": "is_allow_balance", "value": "1", "checked": False},
        {"name": "condition_number[1]", "value": "300" if is_amount else "2", "checked": None},
        {"name": f"gift_type[9][1][{'8' if is_amount else '6'}]", "value": "8" if is_amount else "6", "checked": True},
        {"name": f"gift_val[9][1][{'8' if is_amount else '6'}]", "value": "50" if is_amount else "8.5", "checked": None},
    ]
    form = {"subject": MERCHANT_SUBJECT, "fields": fields}
    selection = None
    if not is_all:
        selection = {
            "error": 0,
            "count": len(selected_codes),
            "goods_obj": json.dumps(goods_map, separators=(",", ":")),
            "rows": [
                {"id": str(100 + i), "code": code, "checked": True}
                for i, code in enumerate(selected_codes)
            ],
            "rapido_titles": len(selected_codes),
            "beanpole_titles": 0,
        }
    return {"before": form, "after": deepcopy(form), "selection": selection}


def test_domain_constants():
    assert RAPIDO_BRAND_ID == "842552234f8c9496f6c55ba2359ae221"
    assert APPLICATION_ID == "p4-rapido-review"
    assert P3_APPLICATION_ID == "p3-rapido-promotion"
    assert SHOP_ID == "sit-rapido-review"
    assert STORE_NAME == "微信小程序RD BP"
    assert MERCHANT_SUBJECT == "三星法绅"
    assert EXECUTION_CONTRACT == "rapido-review-v2"


def test_pure_memory_preview_and_generate_never_writes_nas():
    client, _auth, _store, files = _make_app()
    rules_bytes = _make_rules_xlsx()
    orig_bytes = _make_xlsx({
        "商品": [
            ["商品编码", "标题", "吊牌价"],
            ["BF26110010175", "【新品】防风 RAPIDO黑色2026冬季外套", 1290],
        ]
    })
    resp = client.post(
        "/api/p4/v1/rapido/listing-before/generate-products",
        files={
            "original": ("orig.xlsx", orig_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "rules": ("rules.xlsx", rules_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        },
        data={"size_mode": "new"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["count"] == 1
    assert body["size_mode"] == "new"
    out_bytes = base64.b64decode(body["content_base64"])
    assert hashlib.sha256(out_bytes).hexdigest() == body["sha256"]
    sheets = read_workbook_sheets(out_bytes)
    assert sheets[0]["name"] == "生成商品信息"
    # Row 2: extended size 175 inferred from 160/165/170 -> 175/96A(175), color 0->10 象牙色, title normalized
    row = sheets[0]["rows"][1]
    assert row[0] == "BF26110010175"
    assert row[1] == "BF2611001"
    assert row[2] == "10"
    assert row[3] == "象牙色"
    assert row[5] == "175/96A(175)"
    assert row[8] == "【防风】 RAPIDO 2026秋冬新款外套"
    assert str(row[10]) == "101"
    # Zero NAS writes on pure-memory generation
    assert files.uploads == []

    # Pure-memory promotion template + preview-file + preview-manual must also write zero NAS files
    scope = _sample_promotion_scope()
    tpl = client.post("/api/p4/v1/rapido/promotions/templates", json={"scope": scope, "coverage": "RAPIDO"})
    assert tpl.status_code == 200
    assert tpl.content[:2] == b"PK"

    prev_manual = client.post(
        "/api/p4/v1/rapido/promotions/standards/preview-manual",
        json={
            "scope": scope,
            "coverage": "RAPIDO",
            "exclusion": "NONE",
            "excluded_codes": [],
            "starts_at": "2026-12-26T00:00:00+08:00",
            "ends_at": "2026-12-31T23:59:59+08:00",
            "tiers": [{"threshold": "300", "value": "50"}],
            "product_scope": "ALL",
            "codes": [],
        },
    )
    assert prev_manual.status_code == 200, prev_manual.text
    assert len(prev_manual.json()["standard_sha256"]) == 64
    assert files.uploads == []


def test_listing_before_after_price_and_issue_handling():
    client, _auth, _store, files = _make_app()
    rules_bytes = _make_rules_xlsx()
    processed_bytes = _make_xlsx({
        "加工表": [
            ["商家编码", "货号", "年度", "颜色", "颜色2", "尺寸", "尺寸2", "尺寸2", "吊牌价", "标题", "所属分类", "所属分类2", "性别"],
            ["BF26110010160", "BF2611001", "2026", "0", "象牙色", "160", "160/84A(160)", "160/84A(160)", 999, "【防风】 RAPIDO 2026秋冬新款外套", "11", 101, "BF"],
        ]
    })
    resp = client.post(
        "/api/p4/v1/rapido/listing-before/reviews",
        headers={"Idempotency-Key": "lb-key-1"},
        files={
            "processed": ("processed.xlsx", processed_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "rules": ("rules.xlsx", rules_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        },
        data={"size_mode": "new"},
    )
    assert resp.status_code == 201, resp.text
    task = resp.json()
    assert task["execution_contract"] == EXECUTION_CONTRACT
    assert task["operation"] == "listing_before"
    assert task["result"]["counts"]["不一致"] == 0
    assert task["result"]["counts"]["待确认"] == 0
    assert len(files.uploads) >= 2

    # Issue handling appends without mutating original results
    handle_resp = client.post(
        f"/api/p4/v1/rapido/tasks/{task['task_id']}/issue-handling",
        json={"item_key": "BF26110010160|标题", "handled": True, "note": "人工复核确认"},
    )
    assert handle_resp.status_code == 200
    assert handle_resp.json()["issue_handling"]["BF26110010160|标题"]["handled"] is True

    # Listing after: RAPIDO GOLF title tolerance + default tag-price fallback for unadjusted promo price
    backend_bytes = _make_xlsx({
        "后台导出": [
            ["款号", "SKU", "商品名称", "吊牌价", "促销价", "一次提成比例"],
            ["BF2611001", "BF26110010160", "冬季 RAPIDO GOLF防风夹克", 999, 999, 0.05],
        ]
    })
    listing_bytes = _make_xlsx({
        "上架清单": [
            ["商品货号", "SKU", "商品名称", "吊牌价"],
            ["BF2611001", "BF26110010160", "冬季 RAPIDO防风 GOLF夹克", 999],
        ]
    })
    commission_bytes = _make_xlsx({
        "分销": [
            ["商品货号", "一次分成比例"],
            ["BF2611001", ""],
        ]
    })
    resp_after = client.post(
        "/api/p4/v1/rapido/listing-after/reviews",
        headers={"Idempotency-Key": "la-key-1"},
        files={
            "backend": ("backend.xlsx", backend_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "listing": ("listing.xlsx", listing_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "commission": ("commission.xlsx", commission_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        },
    )
    assert resp_after.status_code == 201, resp_after.text
    after_rows = resp_after.json()["result"]["results"]
    title_row = next(r for r in after_rows if r["field"] == "商品名称")
    assert title_row["status"] == "一致"
    comm_row = next(r for r in after_rows if r["field"] == "一次提成比例")
    assert comm_row["status"] == "一致"

    # Price + Time review (incl. reversed time guard & price mismatch)
    price_backend = _make_xlsx({
        "后台": [
            ["款号", "SKU", "吊牌价", "售价", "促销开始时间", "促销结束时间"],
            ["SPU01", "SKU01", 500, 399, "2026-12-26 10:00", "2026-12-28 23:59"],
        ]
    })
    price_ref = _make_xlsx({
        "价格": [
            ["SPU", "吊牌价", "页面价"],
            ["SPU01", 500, 350],
        ]
    })
    time_ref = _make_xlsx({
        "时间": [
            ["商品货号", "开始时间", "结束时间"],
            ["SPU01", "2026-12-28 23:59", "2026-12-26 10:00"],
        ]
    })
    resp_price = client.post(
        "/api/p4/v1/rapido/price/reviews",
        headers={"Idempotency-Key": "pr-key-1"},
        files={
            "backend": ("b.xlsx", price_backend, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "price": ("p.xlsx", price_ref, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "time": ("t.xlsx", time_ref, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        },
    )
    assert resp_price.status_code == 201, resp_price.text
    price_rows = resp_price.json()["result"]["results"]
    assert any(r["field"] == "售价 ← 页面价" and r["status"] == "不一致" for r in price_rows)
    assert any(r["field"] == "促销开始时间" and r["status"] == "待确认" for r in price_rows)


def test_coupon_lifecycle_and_guards():
    client, _auth, _store, _files = _make_app()
    # 1. Prepare coupon task
    prep = client.post(
        "/api/p4/v1/rapido/coupons/tasks",
        headers={"Idempotency-Key": "cp-key-1"},
        json={"coupon_ids": ["101", "102"]},
    )
    assert prep.status_code == 201, prep.text
    task = prep.json()
    tid = task["task_id"]
    std_sha = task["standard_sha256"]
    assert task["state"] == "PREPARED"

    # Reject wrong merchant subject
    bad_packet = _sample_coupon_packet(tid, std_sha, ["101", "102"], subject="其他主体")
    bad_cap = client.post(f"/api/p4/v1/rapido/coupons/tasks/{tid}/capture", json={"packet": bad_packet})
    assert bad_cap.status_code == 422

    # Reject missing coupon ID
    partial_packet = _sample_coupon_packet(tid, std_sha, ["101"])
    part_cap = client.post(f"/api/p4/v1/rapido/coupons/tasks/{tid}/capture", json={"packet": partial_packet})
    assert part_cap.status_code == 422

    # Submit valid capture -> REVIEWING
    good_packet = _sample_coupon_packet(tid, std_sha, ["101", "102"])
    cap = client.post(f"/api/p4/v1/rapido/coupons/tasks/{tid}/capture", json={"packet": good_packet})
    assert cap.status_code == 200, cap.text
    reviewing = cap.json()
    assert reviewing["state"] == "REVIEWING"
    assert reviewing["result"]["timeReview"]["overlapCount"] == 1
    rev = reviewing["revision"]

    # Cancel forbidden once captured
    cancel_after = client.post(f"/api/p4/v1/rapido/coupons/tasks/{tid}/cancel")
    assert cancel_after.status_code == 409

    # Finalize forbidden when only 1 of 2 reviewed
    incomplete_fin = client.post(
        f"/api/p4/v1/rapido/coupons/tasks/{tid}/reviews",
        json={"expected_revision": rev, "reviews": [{"coupon_id": "101", "status": "passed", "note": "ok"}], "finalize": True},
    )
    assert incomplete_fin.status_code == 422

    # Save partial review
    part_save = client.post(
        f"/api/p4/v1/rapido/coupons/tasks/{tid}/reviews",
        json={"expected_revision": rev, "reviews": [{"coupon_id": "101", "status": "passed", "note": "核对无误"}], "finalize": False},
    )
    assert part_save.status_code == 200
    rev2 = part_save.json()["revision"]

    # Stale revision rejected
    stale = client.post(
        f"/api/p4/v1/rapido/coupons/tasks/{tid}/reviews",
        json={"expected_revision": rev, "reviews": [{"coupon_id": "102", "status": "problem", "note": "图片不对"}], "finalize": True},
    )
    assert stale.status_code == 409

    # Complete all reviews and finalize -> COMPLETED with outcome FAIL
    final_resp = client.post(
        f"/api/p4/v1/rapido/coupons/tasks/{tid}/reviews",
        json={"expected_revision": rev2, "reviews": [{"coupon_id": "102", "status": "problem", "note": "时间不对"}], "finalize": True},
    )
    assert final_resp.status_code == 200, final_resp.text
    done = final_resp.json()
    assert done["state"] == "COMPLETED"
    assert done["summary"]["outcome"] == "FAIL"

    # Further edits after finalization rejected
    again = client.post(
        f"/api/p4/v1/rapido/coupons/tasks/{tid}/reviews",
        json={"expected_revision": done["revision"], "reviews": [{"coupon_id": "102", "status": "passed"}], "finalize": False},
    )
    assert again.status_code == 409


def test_promotion_standard_and_version_fence():
    client, _auth, _store, _files = _make_app()
    scope = _sample_promotion_scope(rule_id="9001", kind="AMOUNT_OFF")

    # Preview manual standard v1
    prev1 = client.post(
        "/api/p4/v1/rapido/promotions/standards/preview-manual",
        json={
            "scope": scope,
            "coverage": "RAPIDO",
            "exclusion": "NONE",
            "excluded_codes": [],
            "starts_at": "2026-12-26T00:00:00+08:00",
            "ends_at": "2026-12-31T23:59:59+08:00",
            "tiers": [{"threshold": "300", "value": "50"}],
            "product_scope": "SELECTED",
            "codes": ["RD001", "RD002"],
        },
    )
    assert prev1.status_code == 200, prev1.text
    p1 = prev1.json()
    assert p1["next_version"] == 1

    # Confirm v1
    c1 = client.post(
        "/api/p4/v1/rapido/promotions/standards/confirm",
        headers={"Idempotency-Key": "std-9001-v1"},
        json={
            "scope": scope,
            "coverage": "RAPIDO",
            "content": p1["content"],
            "standard_sha256": p1["standard_sha256"],
            "expected_version": 1,
        },
    )
    assert c1.status_code == 201, c1.text
    assert c1.json()["version"] == 1

    # Prepare promotion review bound to v1
    prep = client.post(
        "/api/p4/v1/rapido/promotions/reviews/prepare",
        headers={"Idempotency-Key": "pr-rev-1"},
        json={"scope": scope},
    )
    assert prep.status_code == 201, prep.text
    review_task = prep.json()
    assert review_task["expected_standard_version"] == 1

    # Confirm v2 while review_task is in flight -> triggers version fence!
    prev2 = client.post(
        "/api/p4/v1/rapido/promotions/standards/preview-manual",
        json={
            "scope": scope,
            "coverage": "RAPIDO",
            "exclusion": "NONE",
            "excluded_codes": [],
            "starts_at": "2026-12-26T00:00:00+08:00",
            "ends_at": "2026-12-31T23:59:59+08:00",
            "tiers": [{"threshold": "300", "value": "60"}],
            "product_scope": "SELECTED",
            "codes": ["RD001", "RD002"],
        },
    ).json()
    c2 = client.post(
        "/api/p4/v1/rapido/promotions/standards/confirm",
        headers={"Idempotency-Key": "std-9001-v2"},
        json={
            "scope": scope,
            "coverage": "RAPIDO",
            "content": prev2["content"],
            "standard_sha256": prev2["standard_sha256"],
            "expected_version": 2,
        },
    )
    assert c2.status_code == 201
    assert c2.json()["version"] == 2

    # Submitting capture for v1 task must be rejected with 409 STANDARD_VERSION_CHANGED
    packet = _sample_promotion_packet(scope, enabled=True, selected_codes=["RD001", "RD002"])
    stale_cap = client.post(
        f"/api/p4/v1/rapido/promotions/reviews/{review_task['task_id']}/capture",
        json={"scope": scope, "packet": packet, "listing": {"total": 1, "pages": 1}, "evidence": None},
    )
    assert stale_cap.status_code == 409
    assert "STANDARD_VERSION_CHANGED" in stale_cap.text

    # Prepare fresh review bound to v2 and submit capture with BEANPOLE outlier (coverage is RAPIDO only)
    prep2 = client.post(
        "/api/p4/v1/rapido/promotions/reviews/prepare",
        headers={"Idempotency-Key": "pr-rev-2"},
        json={"scope": scope},
    ).json()
    assert prep2["expected_standard_version"] == 2
    evidence = {
        "filters": ["190", "191", "192"],
        "stats": [
            {"brand": "0", "count": 2, "sample": [{"id": "100", "code": "RD001"}, {"id": "101", "code": "RD002"}]},
            {"brand": "190", "count": 1, "sample": [{"id": "100", "code": "RD001"}]},
            {"brand": "191", "count": 1, "sample": [{"id": "101", "code": "RD002"}]},
            {"brand": "192", "count": 0, "sample": []},
        ],
    }
    cap2 = client.post(
        f"/api/p4/v1/rapido/promotions/reviews/{prep2['task_id']}/capture",
        json={"scope": scope, "packet": packet, "listing": {"total": 1, "pages": 1}, "evidence": evidence},
    )
    assert cap2.status_code == 200, cap2.text
    comp = cap2.json()["result"]["comparison"]
    assert any(d["field"] == "参加品牌" for d in comp["differences"])
    assert any(d["field"] == "第1档优惠" for d in comp["differences"])

    # Before/after mismatch rejected with 422
    bad_packet = _sample_promotion_packet(scope, enabled=True, selected_codes=["RD001", "RD002"])
    bad_packet["after"]["fields"][0]["value"] = "tampered"
    prep3 = client.post(
        "/api/p4/v1/rapido/promotions/reviews/prepare",
        headers={"Idempotency-Key": "pr-rev-3"},
        json={"scope": scope},
    ).json()
    bad_resp = client.post(
        f"/api/p4/v1/rapido/promotions/reviews/{prep3['task_id']}/capture",
        json={"scope": scope, "packet": bad_packet, "listing": {"total": 1, "pages": 1}, "evidence": None},
    )
    assert bad_resp.status_code == 422


def test_retention_pruned_and_employee_isolation():
    client, _auth, store, files = _make_app()
    price_backend = _make_xlsx({"后台": [["款号", "SKU", "吊牌价", "售价"], ["S1", "K1", 100, 80]]})
    price_ref = _make_xlsx({"价格": [["SPU", "吊牌价", "页面价"], ["S1", 100, 80]]})
    created = client.post(
        "/api/p4/v1/rapido/price/reviews",
        headers={"Idempotency-Key": "ret-key-1"},
        files={
            "backend": ("b.xlsx", price_backend, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
            "price": ("p.xlsx", price_ref, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        },
    ).json()
    tid = created["task_id"]

    # Another employee cannot read task
    other = client.get(f"/api/p4/v1/rapido/tasks/{tid}", headers={"X-Test-Employee": "emp-other"})
    assert other.status_code in (403, 404)

    # Simulate 180-day detail pruning & file expiration
    for item in files.uploads:
        files.pruned_ids.add(item["file_id"])
    dl = client.get(f"/api/p4/v1/rapido/tasks/{tid}/files/backend")
    assert dl.status_code == 410
    assert FILE_RETENTION_EXPIRED_CODE in dl.text

    store.tasks[tid]["retention_state"] = RETENTION_STATE_DETAIL_PRUNED
    store.tasks[tid].pop("result", None)
    pruned_view = client.get(f"/api/p4/v1/rapido/tasks/{tid}")
    assert pruned_view.status_code == 200
    assert pruned_view.json()["retention_state"] == RETENTION_STATE_DETAIL_PRUNED


def test_sit_config_validation():
    cfg = load_sit_config({
        "ENV_ORIGIN": "sit",
        "OPS_RAPIDO_REVIEW_CONFIG_JSON": json.dumps({
            "public_origin": "https://rscsiyu-sit.baozun.com",
            "core_origin": "https://rscsiyu-sit.baozun.com",
            "brand_id": RAPIDO_BRAND_ID,
            "application_id": APPLICATION_ID,
            "shop_id": SHOP_ID,
            "workspace_secret_env": "OPS_P4_RAPIDO_WORKSPACE_SECRET",
        }),
    })
    assert cfg["brand_id"] == RAPIDO_BRAND_ID
    assert cfg["shop_id"] == SHOP_ID
    with pytest.raises(ValueError):
        load_sit_config({"ENV_ORIGIN": "prod", "OPS_RAPIDO_REVIEW_CONFIG_JSON": "{}"})
'''


def _has_p4_runtime_deps(python_exe: str) -> bool:
    probe = subprocess.run(
        [python_exe, "-c", "import fastapi, httpx, pydantic, openpyxl, pytest"],
        capture_output=True,
        text=True,
    )
    return probe.returncode == 0


def _ensure_acceptance_python() -> str:
    override = os.environ.get("P4_ACCEPTANCE_PYTHON")
    if override and Path(override).is_file() and _has_p4_runtime_deps(override):
        return override
    if _has_p4_runtime_deps(sys.executable):
        return sys.executable
    req_hash = hashlib.sha256(REQUIREMENTS_CI.read_bytes()).hexdigest()[:12]
    venv_dir = Path(tempfile.gettempdir()) / f"ops-p4-acceptance-venv-{req_hash}"
    venv_python = venv_dir / ("Scripts" if os.name == "nt" else "bin") / ("python.exe" if os.name == "nt" else "python")
    if not (venv_python.is_file() and _has_p4_runtime_deps(str(venv_python))):
        subprocess.run([sys.executable, "-m", "venv", str(venv_dir)], check=True)
        subprocess.run(
            [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "-r", str(REQUIREMENTS_CI)],
            check=True,
        )
    return str(venv_python)


class TestREQ2026122612RapidoP4Backend(unittest.TestCase):
    def test_required_files_isolation_and_docker_wiring(self) -> None:
        other_re = re.compile(r"\b(" + "|".join(OTHER_BRAND_TOKENS) + r")\b", re.IGNORECASE)
        for path in REQUIRED_FILES:
            self.assertTrue(path.is_file(), f"Missing required RAPIDO backend file: {path.relative_to(REPO_ROOT).as_posix()}")
            text = path.read_text(encoding="utf-8")
            match = other_re.search(text)
            self.assertIsNone(
                match,
                f"Cross-brand token {match.group(0) if match else ''} leaked into {path.relative_to(REPO_ROOT).as_posix()}",
            )

        dockerfile = (FUNCTIONS_DIR / "Dockerfile.rapido").read_text(encoding="utf-8")
        self.assertIn("p4.rapido.sit_runtime", dockerfile)
        self.assertIn("sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73", dockerfile)

        entrypoint = (FUNCTIONS_DIR / "delivery" / "p4" / "container-entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn("rapido-review-shanghai-sit", entrypoint)
        self.assertIn("p4.rapido.sit_runtime", entrypoint)

    def test_locked_pytest_acceptance_suite(self) -> None:
        py = _ensure_acceptance_python()
        with tempfile.TemporaryDirectory(prefix="req_20261226_12_") as tmp:
            test_file = Path(tmp) / "test_rapido_acceptance.py"
            test_file.write_text(PYTEST_ACCEPTANCE_SCRIPT, encoding="utf-8")
            env = {**os.environ, "PYTHONPATH": str(FUNCTIONS_DIR)}
            proc = subprocess.run(
                [py, "-m", "pytest", "-v", str(test_file)],
                cwd=str(FUNCTIONS_DIR),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=180,
            )
            if proc.returncode != 0:
                self.fail(
                    f"Locked REQ-20261226-12 pytest acceptance failed (exit {proc.returncode}):\n"
                    f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
                )


if __name__ == "__main__":
    unittest.main()
