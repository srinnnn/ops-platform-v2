from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .engine import SpreadsheetEngine


class ExcelEngineError(RuntimeError):
    """The registered COM provider cannot meet the workbook contract."""


@dataclass
class SpreadsheetSession:
    engine: SpreadsheetEngine
    application: Any | None
    workbook: Any | None = None

    def __getattr__(self, name: str) -> Any:
        if self.workbook is None:
            raise RuntimeError("工作簿会话已经关闭")
        return getattr(self.workbook, name)


def identify_spreadsheet_engine(application: Any) -> SpreadsheetEngine:
    engine_directory = Path(str(application.Path))
    candidates = (
        ("microsoft_excel", engine_directory / "EXCEL.EXE"),
        ("wps_spreadsheets", engine_directory / "et.exe"),
    )
    for kind, executable in candidates:
        if executable.is_file():
            return SpreadsheetEngine(
                kind=kind,
                version=str(application.Version),
                executable=executable.resolve(),
            )
    raise ExcelEngineError(
        "当前 Excel.Application 不是受支持的 Microsoft Excel 或 WPS 表格引擎；"
        f"程序目录：{engine_directory}。未打开或修改工作簿。"
    )


@contextmanager
def excel_workbook(path: Path) -> Iterator[SpreadsheetSession]:
    """One STA thread and workbook; supports detected Excel or WPS engines."""
    # 仅显式选择 Windows 兼容后端时才导入 COM，Linux 可正常导入业务入口。
    import pythoncom
    import win32com.client

    pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
    application = None
    session: SpreadsheetSession | None = None
    operation_error: BaseException | None = None
    try:
        application = win32com.client.DispatchEx("Excel.Application")  # type: ignore[no-untyped-call]
        session = SpreadsheetSession(
            engine=identify_spreadsheet_engine(application), application=application,
        )
        application.Visible = False
        application.DisplayAlerts = False
        application.AutomationSecurity = 3  # Never run workbook macros.
        session.workbook = application.Workbooks.Open(
            str(path.resolve()), UpdateLinks=0, ReadOnly=False,
        )
        if session.workbook.ReadOnly:
            raise PermissionError("输出工作簿以只读方式打开，不能保存日报")
        yield session
    except BaseException as exc:
        operation_error = exc
        raise
    finally:
        cleanup_errors: list[Exception] = []
        try:
            if session is not None and session.workbook is not None:
                session.workbook.Close(SaveChanges=False)
        except Exception as exc:
            cleanup_errors.append(exc)
        finally:
            if session is not None:
                session.workbook = None
        try:
            active_application = session.application if session is not None else application
            if active_application is not None:
                active_application.Quit()
        except Exception as exc:
            cleanup_errors.append(exc)
        finally:
            if session is not None:
                session.application = None
            application = None
            pythoncom.CoUninitialize()
        if cleanup_errors:
            if operation_error is not None:
                operation_error.add_note("Excel 清理也失败，请检查独立 Excel 进程和文件占用")
            else:
                raise RuntimeError("Excel 清理失败，本次运行不能标记成功") from cleanup_errors[0]
