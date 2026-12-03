"""Run the packaged Bioré pipeline with fixed synthetic inputs only."""
import base64
import io
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from datetime import date, datetime, timezone
from time import monotonic_ns
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo

DAY = date(2035, 1, 8)
ROWS = {
    "template.xlsx": ["合成验收模板", "业务日"],
    "core.xlsx": ["统计日期", "支付金额"],
    "rank.xlsx": ["商品ID", "销售金额"],
    "orders.xlsx": ["父订单号", "支付金额"],
    "children.xlsx": ["子订单号", "支付金额"],
}


def workbook(headers):
    ns = "http://schemas.openxmlformats.org/"
    def rel(kind, target):
        return f'<Relationships xmlns="{ns}package/2006/relationships"><Relationship Id="rId1" Type="{ns}officeDocument/2006/relationships/{kind}" Target="{target}"/></Relationships>'
    sheet = []
    for n, values in enumerate((headers, ["2035-01-08", "12.34"]), 1):
        cells = "".join(f'<c r="{chr(65+i)}{n}" t="inlineStr"><is><t>{escape(v)}</t></is></c>' for i, v in enumerate(values))
        sheet.append(f'<row r="{n}">{cells}</row>')
    files = {
        "[Content_Types].xml": f'<Types xmlns="{ns}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        "_rels/.rels": rel("officeDocument", "xl/workbook.xml"),
        "xl/workbook.xml": f'<workbook xmlns="{ns}spreadsheetml/2006/main" xmlns:r="{ns}officeDocument/2006/relationships"><sheets><sheet name="合成验收" sheetId="1" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": rel("worksheet", "worksheets/sheet1.xml"),
        "xl/worksheets/sheet1.xml": f'<worksheet xmlns="{ns}spreadsheetml/2006/main"><sheetData>{"".join(sheet)}</sheetData></worksheet>',
    }
    out = io.BytesIO()
    with ZipFile(out, "w") as archive:
        for name, value in files.items():
            archive.writestr(ZipInfo(name), value.encode())
    return out.getvalue()


files = {k: workbook(v) for k, v in ROWS.items()}
files["page.json"] = b'{"report_date":"2035-01-08","sample":true}'
def b64(raw):
    return base64.b64encode(raw).decode("ascii")


if sys.argv[1] == "samples":
    print(json.dumps({name: b64(data) for name, data in files.items()}))
elif sys.argv[1] == "run":
    sys.path.insert(0, sys.argv[2])
    with TemporaryDirectory(prefix="workstation-daily-") as tmp:
        root = Path(tmp)
        # The preview may never pick up company policy files or browser settings.
        os.environ["P1_MODE"] = "core"
        os.environ["BIORE_CONFIG_ROOT"] = str(root / "isolated-config")
        from biore_daily_report.application.pipeline import run_pipeline

        for name, raw in files.items():
            (root / name).write_bytes(raw)
        started = monotonic_ns()
        result = run_pipeline(DAY, root / "template.xlsx", root, root / "output", root / "page.json")
        duration = (monotonic_ns() - started) // 1_000_000
        finished = datetime.now(timezone.utc).isoformat()
        if result.report_path is not None or result.status.value != "failed":
            raise ValueError("Unexpected unapproved report output")
        print(json.dumps({
            "state": "failed", "executionMs": duration, "executionFinishedAt": finished,
            "issues": [{"code": issue.code, "message": issue.message} for issue in result.issues],
            "artifacts": {"exceptions": b64(result.exception_path.read_bytes()), "manifest": b64(result.manifest_path.read_bytes())},
        }))
