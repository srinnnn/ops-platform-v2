"""容器内合成部署验收，不登录中台、不采集数据、不冒充真实日报验收。"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from openpyxl import Workbook, load_workbook

from biore_daily_report import __version__
from biore_daily_report.adapters.excel.excel_recalculator import recalculate_workbook


def http_status(path: str, method: str = "GET") -> int:
    """探测容器自身，不发送 Cookie、密钥或实际上传文件。"""
    request = Request("http://127.0.0.1:8000" + path, method=method)
    try:
        with urlopen(request, timeout=10) as response:
            return response.status
    except HTTPError as exc:
        return exc.code


def main() -> None:
    """输出不含密钥的分项结论，基础检查失败时返回非零。"""
    checks: dict[str, bool] = {}
    for path in ("/", "/install.html", "/app.js", "/styles.css", "/api/health",
                 "/api/public-config"):
        checks["http:" + path] = http_status(path) == 200
    for path in ("/docs", "/redoc", "/openapi.json"):
        checks["disabled:" + path] = http_status(path) == 404
    tunnel = os.environ.get("BIORE_AUTH_MODE") == "tunnel"
    checks["explicit_authentication_mode"] = os.environ.get("BIORE_AUTH_MODE") in {
        "portal", "tunnel",
    }
    registered = len(os.environ.get("BIORE_PORTAL_SERVICE_KEY", "")) >= 32
    expected = 401 if tunnel or registered else 503
    for method, path in (("GET", "/api/session"), ("GET", "/api/runs"),
                         ("POST", "/api/runs"), ("POST", "/api/batches"),
                         ("POST", "/api/templates/calendar"),
                         ("GET", "/api/extensions/download"),
                         ("GET", "/api/runs/" + "0" * 32 + "/files/report")):
        checks["auth:" + method + ":" + path] = http_status(path, method) == expected
    checks["collector_denies_missing_token"] = http_status(
        "/api/collector/" + "0" * 32
    ) == 401

    root = Path(os.environ.get("BIORE_DATA_ROOT", "/data")) / "deployment-checks"
    work = root / uuid.uuid4().hex
    work.mkdir(parents=True)
    marker = work / "persistence.txt"
    marker.write_text("biore-daily-report persistence probe\n", encoding="utf-8")
    checks["persistent_directory_writable"] = marker.is_file()
    workbook_path = work / "synthetic.xlsx"
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = "合成输入"
    sheet["A1"], sheet["A2"], sheet["A3"] = 12, 30, "=SUM(A1:A2)"
    result = workbook.create_sheet("合成结果")
    result["A1"] = "='合成输入'!A3*2"
    workbook.save(workbook_path)
    workbook.close()
    engine = recalculate_workbook(workbook_path)
    cached = load_workbook(workbook_path, data_only=True)
    formulas = load_workbook(workbook_path, data_only=False)
    try:
        checks["libreoffice_formula_results"] = (
            cached["合成输入"]["A3"].value == 42
            and cached["合成结果"]["A1"].value == 84
        )
        checks["formula_identity"] = (
            formulas["合成输入"]["A3"].value == "=SUM(A1:A2)"
            and formulas["合成结果"]["A1"].value == "='合成输入'!A3*2"
        )
    finally:
        cached.close()
        formulas.close()
    checks["fresh_formula_caches"] = engine.cached_formulas == 2
    fonts = subprocess.run(
        ["fc-match", ":lang=zh-cn", "--format", "%{family}"],
        capture_output=True, text=True, timeout=10, check=True,
    ).stdout
    checks["chinese_fonts"] = "Noto" in fonts
    payload = {
        "version": __version__, "passed": all(checks.values()), "checks": checks,
        "engine": engine.version, "python": sys.version.split()[0],
        "persistence_marker": str(marker),
        "persistence_sha256": hashlib.sha256(marker.read_bytes()).hexdigest(),
        "authentication_mode": os.environ.get("BIORE_AUTH_MODE"),
        "portal_registration": (
            "not_used" if tunnel else "configured_not_verified" if registered else "pending"
        ),
        "real_report_acceptance": "pending",
    }
    (work / "result.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                     encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    if not payload["passed"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
