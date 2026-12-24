"""独立重算进程：使用系统 Python/UNO 或已配置的 Windows COM。"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any


def _libreoffice(source: Path, output: Path, profile: Path, executable: str) -> dict[str, str]:
    import uno  # type: ignore[import-not-found]  # 来自系统 python3-uno。

    def prop(name: str, value: Any) -> Any:
        item = uno.createUnoStruct("com.sun.star.beans.PropertyValue")
        item.Name, item.Value = name, value
        return item

    pipe = "p1_recalc_" + uuid.uuid4().hex
    office = subprocess.Popen(
        [executable, f"-env:UserInstallation={profile.as_uri()}", "--headless",
         "--nologo", "--nodefault", "--norestore",
         f"--accept=pipe,name={pipe};urp;StarOffice.ComponentContext"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    desktop = document = None
    try:
        local = uno.getComponentContext()
        resolver = local.ServiceManager.createInstanceWithContext(
            "com.sun.star.bridge.UnoUrlResolver", local,
        )
        deadline = time.monotonic() + 30
        while True:
            if office.poll() is not None:
                raise RuntimeError("LibreOffice 在建立 UNO 连接前退出")
            try:
                context = resolver.resolve(f"uno:pipe,name={pipe};urp;StarOffice.ComponentContext")
                break
            except Exception:
                if time.monotonic() >= deadline:
                    raise TimeoutError("LibreOffice UNO 连接超时") from None
                time.sleep(0.2)
        desktop = context.ServiceManager.createInstanceWithContext(
            "com.sun.star.frame.Desktop", context,
        )
        document = desktop.loadComponentFromURL(
            source.as_uri(), "_blank", 0,
            (prop("Hidden", True), prop("ReadOnly", False), prop("UpdateDocMode", 0),
             prop("MacroExecutionMode", 0)),
        )
        if document is None or not document.supportsService(
            "com.sun.star.sheet.SpreadsheetDocument"
        ):
            raise RuntimeError("LibreOffice 未打开有效表格文档")
        document.enableAutomaticCalculation(True)
        document.calculateAll()
        document.storeToURL(output.as_uri(), (
            prop("FilterName", "Calc MS Excel 2007 XML"), prop("Overwrite", False),
        ))
    finally:
        try:
            if document is not None:
                document.close(True)
        finally:
            try:
                if desktop is not None:
                    desktop.terminate()
            finally:
                if office.poll() is None:
                    office.terminate()
                try:
                    office.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    office.kill()
                    office.wait(timeout=5)
    version = subprocess.run(
        [executable, "--version"], capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=10, check=True,
    ).stdout.strip()
    return {"kind": "libreoffice_calc", "version": version, "executable": executable}


def _windows_com(source: Path, output: Path) -> dict[str, str]:
    # 只在显式选择 Windows 兼容后端时使用项目的既有 COM 清理逻辑。
    if not __package__:
        # 由解释器按文件路径启动时，使用与父进程相同的 P1 包。
        sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    from p1_platform.excel.excel_session import excel_workbook

    with excel_workbook(source) as session:
        assert session.application is not None
        assert session.workbook is not None
        session.application.CalculateFullRebuild()
        session.workbook.SaveAs(str(output), FileFormat=51)
        return {"kind": session.engine.kind, "version": session.engine.version,
                "executable": str(session.engine.executable)}


def main() -> None:
    backend, source, output, profile, executable, result = sys.argv[1:]
    payload = (
        _libreoffice(Path(source), Path(output), Path(profile), executable)
        if backend == "libreoffice" else _windows_com(Path(source), Path(output))
    )
    Path(result).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
