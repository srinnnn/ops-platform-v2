"""Functions 独立读取原表和原始导出，复用固定版本原算法。"""
from dataclasses import asdict
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from .bape_pilot import validate_parameters, validate_result
from .file_archive import MAX_FILE_BYTES
from .tools.bape.original.catalog_exports import (
    CatalogExportIntent, CatalogExportFile, expand_catalog_export_archives, parse_catalog_exports,
)
from .tools.bape.original.prices import PriceMapping, parse_price_rows, match_price_targets
from .tools.bape.original.verification_runs import CatalogVerificationRuns


def review_bape(task, standard, capture, metadata):
    """metadata 仅描述采集事实；结论、计数、金额均从原文件重新计算。"""
    return _review_catalog(task, standard, capture, metadata, brand_code="BAPE")


def _review_catalog(task, standard, capture, metadata, *, brand_code):
    """品牌取自各自的服务端入口，禁止根据采集材料选择品牌。"""
    if (brand_code not in ("AAPE", "BAPE") or task.get("tool") != brand_code.lower()
            or task.get("brand", brand_code) != brand_code
            or sha256(standard).hexdigest() != task["standard_sha256"]):
        raise ValueError(f"{brand_code}_INPUT_SCOPE_MISMATCH")
    if not 0 < len(standard) <= MAX_FILE_BYTES or not 0 < len(capture) <= MAX_FILE_BYTES:
        raise ValueError(f"{brand_code}_CAPTURE_FILE_SIZE_LIMIT")
    if not isinstance(metadata, dict) or set(metadata) != {"intent", "file", "collection_complete"}:
        raise ValueError(f"{brand_code}_CAPTURE_METADATA_INVALID")
    if metadata["collection_complete"] is not True:
        raise ValueError(f"{brand_code}_CAPTURE_INCOMPLETE")
    raw_intent = dict(metadata["intent"])
    raw_intent["baseline_ids"] = tuple(raw_intent["baseline_ids"])
    intent = CatalogExportIntent(**raw_intent)
    if (intent.brand_code != brand_code or intent.store_id != task["shop_id"]
            or intent.run_id != task["task_id"] or intent.container_format != "ZIP"
            or intent.exclusive_operator is not True or not intent.operator_id or not intent.contract_version):
        raise ValueError(f"{brand_code}_CAPTURE_SCOPE_MISMATCH")
    file = metadata["file"]
    if not isinstance(file, dict) or set(file) != {"task_id", "file_name", "sha256", "size", "created_at", "downloaded_at", "workbook_count"}:
        raise ValueError(f"{brand_code}_CAPTURE_FILE_INVALID")
    capture_hash = sha256(capture).hexdigest()
    if file["sha256"] != capture_hash or type(file["size"]) is not int or file["size"] != len(capture):
        raise ValueError(f"{brand_code}_CAPTURE_HASH_MISMATCH")
    if type(file["workbook_count"]) is not int or file["workbook_count"] != intent.expected_parts:
        raise ValueError(f"{brand_code}_CAPTURE_PARTS_INCOMPLETE")
    mapping = PriceMapping.model_validate(validate_parameters(task["parameters"])["mapping"])
    with TemporaryDirectory(prefix=f"p4-{brand_code.lower()}-functions-") as temporary:
        root = Path(temporary).resolve()
        source = root / "standard.xlsx"
        source.write_bytes(standard)
        archive = root / "capture.zip"
        archive.write_bytes(capture)
        rows = list(parse_price_rows(source, mapping, {}))
        exports = expand_catalog_export_archives([CatalogExportFile(path=archive, **file)], intent, root / "workbooks")
        snapshot = parse_catalog_exports(exports, intent, {row.code for row in rows if row.state == "VALID"}, mapping.grain)
        targets, issues = match_price_targets(rows, snapshot.prices, "VERIFY")
        # 原版报告器同时计算完整性、商品/SKU计数及差异，避免另写一份业务判定。
        reporter = object.__new__(CatalogVerificationRuns)
        reporter.service = SimpleNamespace(brand_code=brand_code)
        reporter._directory = lambda _: root
        reporter.public = lambda _: {}
        run = {"id": intent.run_id, "files_json": json.dumps([{k: v for k, v in asdict(item).items() if k not in ("path", "archive_path")} for item in exports]), "timings_json": "[]"}
        batch = {"id": task["task_id"], "source_hash": task["standard_sha256"]}
        reporter._reports(run, batch, rows, targets, issues, snapshot)
        reports = root / "reports"
        summary = json.loads((reports / "summary.json").read_text("utf8"))
        details_csv = (reports / "details.csv").read_bytes()
        details = {key: summary[key] for key in ("matched_skus", "different_skus", "compared_skus", "issues", "input_rows")}
        details.update(source_sha256=task["standard_sha256"], output_sha256=sha256(details_csv).hexdigest(), output_size=len(details_csv), verification_result=summary["result"])
        normalized = validate_result(task, details)
        package = BytesIO()
        with ZipFile(package, "w", ZIP_DEFLATED) as output:
            def write(name, data):
                info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                info.compress_type = ZIP_DEFLATED
                output.writestr(info, data)
            write("capture.zip", capture)
            write("capture.json", json.dumps(metadata, ensure_ascii=False, sort_keys=True))
            for path in sorted(reports.iterdir()):
                write(path.name, path.read_bytes())
        content = package.getvalue()
        if len(content) > MAX_FILE_BYTES:
            raise ValueError(f"{brand_code}_RESULT_PACKAGE_SIZE_LIMIT")
        return {"summary": summary, "details": details, "result": {**normalized,
            "output_sha256": sha256(content).hexdigest(), "output_size": len(content)},
            "capture_sha256": capture_hash, "content": content}
