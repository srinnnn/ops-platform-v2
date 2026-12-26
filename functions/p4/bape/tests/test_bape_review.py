"""Local BAPE regression tests with only in-memory files and task records."""

from copy import deepcopy
import csv
from hashlib import sha256
from io import BytesIO, StringIO
import json
import tempfile
from unittest.mock import Mock
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from fastapi import HTTPException
from fastapi.testclient import TestClient
import openpyxl
from pydantic import ValidationError
import pytest

from p4.bape.catalog_exports import parse_and_verify_catalog_zip
from p4.bape.domain import (
    APPLICATION_ID, BAPE_BRAND_ID, SCOPE, SHOP_ID, BapeReviewError, CaptureMetadata, ExportStateUpdate,
    PriceMapping, WorkbookTooLarge, validate_result,
)
from p4.bape.engine import run_price_verification
from p4.bape.inventory import compute_inventory_sha256
from p4.bape.service import BapeReviewModule, PREFIX
from p4.bape.sit_runtime import create_sit_app, load_sit_config
from p4.bape.workbooks import inspect_workbook, parse_price_rows
from p4.core_files import FileArchiveError
from p4.runtime_base import ReviewServiceConfig, create_review_service_app
from p4.workspace_store import CoreWorkspaceStore
from platform_task_workspace import WorkspaceError


SCOPE_FIELDS = {"brand_id": BAPE_BRAND_ID, "application_id": APPLICATION_ID, "shop_id": SHOP_ID}
MAPPING = dict(sheet="目标", header_row=1, grain="SKU", code_column=1, price_column=2, product_column=3)
NOW = "2026-12-26T11:00:00+08:00"
ORIGIN = "https://sit.example.test"


def xlsx(sheets):
    book = openpyxl.Workbook()
    book.remove(book.active)
    for title, rows in sheets.items():
        sheet = book.create_sheet(title)
        for row in rows:
            sheet.append(row)
    stream = BytesIO()
    book.save(stream)
    return stream.getvalue()


def target(*rows):
    return xlsx({"目标": [["SKU", "目标价", "商品"], *rows]})


def zipped(*members):
    stream = BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        for name, data in members:
            archive.writestr(name, data)
    return stream.getvalue()


def volume(pid, price):
    return xlsx({
        "SPU信息": [
            ["商品编码", "商品ID", *([None] * 11), "价格类型", *([None] * 9), "状态"],
            ["P" + pid, pid, *([None] * 11), "标准价格", *([None] * 9), "销售中"],
        ],
        "SKU信息": [
            ["商品编码", "SKU编码", "SKU ID", None, "销售价", "吊牌价", "是否禁用"],
            ["P" + pid, "@" + pid, pid, None, price, "6.00", "否"],
        ],
    })


def snapshot():
    ids = ["2", "10"]
    return dict(
        expected_products=2, expected_skus=2, expected_parts=2, selling_count=2, warehouse_count=0,
        selling_ids_sha256="0" * 64, submitted_after=NOW, operator_id="1", baseline_ids=["4"],
        inventory_sha256=compute_inventory_sha256(
            [(i, "P" + i) for i in ids], [(i, "@" + i, "P" + i, 123, True) for i in ids],
        ),
    )


def metadata(data):
    return CaptureMetadata(
        export_task_id="5", operator_id="1", file_name="items.zip", workbook_count=2,
        created_at=NOW, downloaded_at=NOW, sha256=sha256(data).hexdigest(), size=len(data),
    )


@pytest.fixture
def capture():
    return zipped(("one.xlsx", volume("2", 1.23)), ("two.xlsx", volume("10", "1.23")))


def verify(source, capture):
    task = {**SCOPE_FIELDS, "parameters": {"mapping": MAPPING}, "inventory": snapshot(),
            "standard_sha256": sha256(source).hexdigest()}
    return run_price_verification(task=task, standard_bytes=source, capture_bytes=capture, metadata=metadata(capture))


def test_precision_duplicates_and_invalid_targets():
    source = target(["001", 1.23, "01"], ["002", "=1", "02"], ["002", "-1", "02"],
                    ["003", "NaN", "03"], ["004", "0.001", "04"], [None, 1, "05"])
    rows = parse_price_rows(source, PriceMapping(**MAPPING))
    assert rows[0].code == "001" and str(rows[0].target_price) == "1.23"
    assert all(r.state == "INVALID" for r in rows[1:])
    assert "PRICE_FORMULA" in rows[1].issues
    assert all("DUPLICATE_CODE" in r.issues for r in rows[1:3])
    with pytest.raises(ValidationError):
        PriceMapping(**{**MAPPING, "product_column": 1})
    with pytest.raises(WorkbookTooLarge):
        inspect_workbook(b"x" * (20 * 1024 ** 2 + 1), "large.xlsx")


def test_sku_product_binding_csv_and_verdict(capture):
    source = target(["@2", "1.24", "P2"], ["@10", "1.23", "P2"], ["+missing", 1, "P3"])
    out = verify(source, capture)
    assert out["result"]["verification_result"] == "INCOMPLETE"
    assert out["result"]["issues"] == 2
    assert out["result"]["different_skus"] == 1
    assert out["exceptions_preview"][0]["reason"] == "PRODUCT_MISMATCH"
    assert verify(source, capture)["package_bytes"] == out["package_bytes"]
    with ZipFile(BytesIO(out["package_bytes"])) as archive:
        diff = list(csv.DictReader(StringIO(archive.read("differences.csv").decode("utf-8-sig"))))
        assert diff[0]["sku_code"] == "'@2"
        assert b"'+missing" in archive.read("exceptions.csv")
        assert archive.read("capture.zip") == capture
    with pytest.raises(BapeReviewError, match="INCONSISTENT_COUNTS"):
        validate_result({"standard_sha256": out["details"]["source_sha256"]}, {**out["details"], "compared_skus": 0})


def test_unselected_sku_drift_blocks_entire_package():
    changed = zipped(("one.xlsx", volume("2", 1.23)), ("two.xlsx", volume("10", "1.24")))
    with pytest.raises(BapeReviewError, match="BAPE_INVENTORY_CHANGED") as error:
        verify(target(["@2", "1.23", "P2"]), changed)
    assert error.value.status_code == 409


@pytest.mark.parametrize("name", ["../part.xlsx", "/part.xlsx", "x\\part.xlsx", "C:part.xlsx", "link.xlsx"])
def test_untrusted_members(name):
    member = ZipInfo(name)
    # Windows normalizes backslashes in the constructor, before the ZIP is written.
    member.filename = name
    if name == "link.xlsx":
        member.external_attr = 0o120777 << 16
    with pytest.raises(BapeReviewError, match="BAPE_CAPTURE_INVALID"):
        parse_and_verify_catalog_zip(
            zipped((member, volume("2", 1.23))), expected_products=1, expected_skus=1, expected_parts=1,
            expected_inventory_sha256=compute_inventory_sha256([("2", "P2")], [("2", "@2", "P2", 123, True)]),
            target_codes=set(), grain="PLU",
        )


@pytest.mark.parametrize("xml", [b"<!DOCTYPE foo>", b"<!ENTITY x '1'>", "<x/>".encode("utf-16")])
def test_xml_rejection_even_outside_selected_sheet(xml):
    stream = BytesIO(target(["@2", 1, "P2"]))
    with ZipFile(stream, "a") as archive:
        archive.writestr("extra.xml", xml)
    with pytest.raises(BapeReviewError):
        inspect_workbook(stream.getvalue(), "book.xlsx")


class Workspace:
    """Keep full documents separate from list projections like Core."""

    def __init__(self):
        self.rows = {}

    def create(self, task_id, employee_id, key, fingerprint, payload, summary):
        for row in self.rows.values():
            if row["idempotency_key"] == key:
                if row["request_sha256"] != fingerprint:
                    raise WorkspaceError(409, "CONFLICT")
                return row
        self.rows[task_id] = dict(task_id=task_id, employee_id=employee_id, idempotency_key=key,
                                  request_sha256=fingerprint, payload=payload, summary=summary, revision=1)
        return self.rows[task_id]

    def get(self, task_id):
        return deepcopy(self.rows[task_id])

    def replace(self, task_id, revision, payload, summary):
        assert revision == self.rows[task_id]["revision"]
        self.rows[task_id].update(payload=payload, summary=summary, revision=revision + 1)
        return self.rows[task_id]

    def list(self, owner, *, cursor, idempotency_key):
        return {"items": [row for row in self.rows.values() if row["employee_id"] == owner
                          and idempotency_key in (None, row["idempotency_key"])]}


@pytest.fixture
def service():
    core, files, auth = Workspace(), Mock(spec=["upload_archived", "download_original", "recover_receipt"]), Mock()
    auth.authenticate.return_value = "owner"
    config = ReviewServiceConfig(ORIGIN, ORIGIN, frozenset({SCOPE}))
    app = create_review_service_app(config, modules=[BapeReviewModule()], authorizer=auth,
                                    store=CoreWorkspaceStore({SCOPE: core}), files=files)
    with TestClient(app) as client:
        yield client, core, files, auth


def test_large_inspection_stays_in_memory(service, monkeypatch):
    class MemoryOnly(tempfile.SpooledTemporaryFile):
        def rollover(self):
            pytest.fail("inspection spilled to disk")

    monkeypatch.setattr("starlette.formparsers.SpooledTemporaryFile", MemoryOnly)
    stream = BytesIO(target(["@2", 1, "P2"]))
    with ZipFile(stream, "a") as archive:
        archive.writestr("padding.xml", b"<x>" + b" " * (1024 ** 2) + b"</x>")
    client, core, files, _ = service
    result = client.post(PREFIX + "/inspection", data=SCOPE_FIELDS, files={"file": ("a.xlsx", stream.getvalue())})
    assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
    assert not core.rows and not files.mock_calls


def test_recover_without_export_replay_and_retain_summary(service, capture):
    client, core, files, auth = service
    source = target(["@2", "1.23", "P2"])
    files.upload_archived.side_effect = ["original", FileArchiveError("LOST_RECEIPT"), "report"]
    files.download_original.return_value = source

    def prepare(content):
        return client.post(PREFIX + "/preparations", headers={"Idempotency-Key": "one"},
                           files={"file": ("a.xlsx", content)}, data={**SCOPE_FIELDS, "mapping": json.dumps(MAPPING)})

    assert prepare(target(["@2", "=1", "P2"])).status_code == 422
    assert not core.rows
    task = prepare(source).json()
    tid = task["task_id"]
    path = f"{PREFIX}/tasks/{tid}"
    assert prepare(source).json()["task_id"] == tid
    assert prepare(target(["@2", "1.24", "P2"])).status_code == 409
    assert files.upload_archived.call_count == 1
    assert client.get(PREFIX + "/preparations", params={**SCOPE_FIELDS, "idempotency_key": "one"}).json()["task"] == task

    def change(phase, **kwargs):
        return client.post(path + "/export-state", params=SCOPE_FIELDS, json={"phase": phase, **kwargs})

    def upload():
        return client.post(path + "/capture", params=SCOPE_FIELDS, data={"metadata": metadata(capture).model_dump_json()},
                           files={"file": ("items.zip", capture)})

    for _ in range(2):
        assert client.post(path + "/inventory", params=SCOPE_FIELDS, json=snapshot()).status_code == 200
    assert client.post(path + "/inventory", params=SCOPE_FIELDS, json={**snapshot(), "operator_id": "2"}).status_code == 409
    assert change("EXPORT_SUBMITTING").status_code == 200
    assert change("EXPORT_SUBMITTING").status_code == 409
    assert change("EXPORT_FAILED", reason="TIMEOUT").status_code == 422
    assert change("EXPORT_SUBMITTED", export_task_id="5", export_file_name="items.zip", export_created_at=NOW).status_code == 200
    assert change("CANCELLED").status_code == 409
    assert upload().status_code == 503
    assert change("EXPORT_FAILED", reason="MERCHANT_EXPORT_FAILED").status_code == 409
    assert upload().json()["state"] == "COMPLETED"
    assert upload().json()["result_file"]["file_id"] == "report"
    assert files.upload_archived.call_count == 3
    assert files.upload_archived.call_args_list[1].args[1] == files.upload_archived.call_args_list[2].args[1]
    assert core.rows[tid]["payload"]["task"]["retention_lifecycle"] == "TERMINAL"
    core.rows[tid]["payload"] = {"retention_state": "DETAIL_PRUNED"}
    assert client.get(path, params=SCOPE_FIELDS).json()["result"]["verification_result"] == "PASS"
    assert client.get(path + "/report", params=SCOPE_FIELDS).status_code == 410
    auth.authenticate.side_effect = HTTPException(403, "PERMISSION_DENIED")
    denied = client.get(path, params=SCOPE_FIELDS)
    assert denied.status_code == 403 and denied.headers["cache-control"] == "no-store"


def test_lost_original_receipt_recovers_on_existing_task(service):
    client, core, files, _ = service
    files.upload_archived.side_effect = FileArchiveError("LOST_RECEIPT")
    files.recover_receipt.side_effect = [None, "original"]
    response = client.post(PREFIX + "/preparations", headers={"Idempotency-Key": "one"},
                           files={"file": ("a.xlsx", target(["@2", 1, "P2"]))},
                           data={**SCOPE_FIELDS, "mapping": json.dumps(MAPPING)})
    assert response.status_code == 503
    lookup = client.get(PREFIX + "/preparations", params={**SCOPE_FIELDS, "idempotency_key": "one"})
    tid = lookup.json()["task"]["task_id"]
    path = f"{PREFIX}/tasks/{tid}/inventory"
    assert client.post(path, params=SCOPE_FIELDS, json=snapshot()).status_code == 409
    assert client.post(path, params=SCOPE_FIELDS, json=snapshot()).json()["original_file"]["file_id"] == "original"
    assert list(core.rows) == [tid] and files.upload_archived.call_count == 1


def test_history_and_download_expiry(service):
    client, core, files, _ = service
    item = dict(name="old.zip", operation_id="old", file_id="id", size=4, sha256=sha256(b"data").hexdigest())
    for tid, shop in [("right", SHOP_ID), ("wrong", "23")]:
        task = {**SCOPE_FIELDS, "task_id": tid, "employee_id": "owner", "shop_id": shop, "state": "COMPLETED",
                "file_archive": {"outputs": {"files": [item]}}, "review_result": {"verification_result": "PASS"}}
        core.create(tid, "owner", tid, "hash", {"task": task}, {"task_id": tid})
    history = client.get(PREFIX + "/tasks", params=SCOPE_FIELDS).json()["items"]
    assert [row["task_id"] for row in history] == ["right"]
    assert history[0]["result_file"]["file_id"] == "id"
    assert history[0]["result"]["verification_result"] == "PASS"
    files.download_original.side_effect = [b"data", FileArchiveError("FILE_RETENTION_EXPIRED")]
    path = PREFIX + "/tasks/right/report"
    assert client.get(path, params=SCOPE_FIELDS).content == b"data"
    assert client.get(path, params=SCOPE_FIELDS).status_code == 410


def test_sit_registration_and_failure_policy():
    cfg = {**SCOPE_FIELDS, "workspace_secret_env": "OPS_P4_BAPE_WORKSPACE_SECRET",
           "core_origin": ORIGIN, "public_origin": ORIGIN}
    env = {"ENV_ORIGIN": "sit", "OPS_BAPE_REVIEW_CONFIG_JSON": json.dumps(cfg)}
    with pytest.raises(ValueError):
        create_sit_app(env)
    env[cfg["workspace_secret_env"]] = "A" * 43
    with pytest.raises(ValueError, match="REUSE"):
        create_sit_app({**env, "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "A" * 43})
    with TestClient(create_sit_app({**env, "OPS_BUSINESS_CORE_WORKLOAD_SECRET": "B" * 42 + "A"})) as client:
        assert client.get("/api/health").json()["modules"] == ["bape-price-review"]
    for change in ({"core_origin": "http://example.test"}, {"shop_id": "23"}, {"workspace_secret_env": "OTHER"}):
        with pytest.raises(ValueError):
            load_sit_config({**env, "OPS_BAPE_REVIEW_CONFIG_JSON": json.dumps({**cfg, **change})})
    with pytest.raises(ValidationError):
        ExportStateUpdate(phase="EXPORT_FAILED")
