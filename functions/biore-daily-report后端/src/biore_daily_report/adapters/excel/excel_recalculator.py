"""隔离进程全量重算、验证新鲜缓存，再回填原工作簿。"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import yaml
from openpyxl import load_workbook
from pydantic import BaseModel, ConfigDict, Field

from .engine import SpreadsheetEngine, SpreadsheetEngineError
from .formula_cache import merge_formula_caches


class _Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    backend: Literal["libreoffice", "windows_com"] = "libreoffice"
    executable: str = "soffice"
    python: str = "/usr/bin/python3"
    timeout_seconds: int = Field(default=240, ge=10, le=1800)


@dataclass(frozen=True)
class EngineConfiguration:
    backend: str
    executable: str
    python: Path
    timeout_seconds: int


def _resolve_program(value: str, base: Path) -> Path:
    located = shutil.which(value)
    candidate = Path(located) if located else Path(value)
    if not candidate.is_absolute():
        candidate = base / candidate
    if not candidate.is_file():
        raise SpreadsheetEngineError(
            f"未找到重算程序 {value}；请安装配置的引擎及 python3-uno，"
            "或通过 BIORE_SPREADSHEET_CONFIG 指定配置文件"
        )
    return candidate.resolve()


def load_engine_configuration(config_path: Path | None = None) -> EngineConfiguration:
    root = Path(os.environ.get(
        "BIORE_CONFIG_ROOT", str(Path(__file__).resolve().parents[4] / "config"),
    ))
    default = root / "spreadsheet_engine.yaml"
    path = config_path or Path(os.environ.get("BIORE_SPREADSHEET_CONFIG", str(default)))
    settings = _Settings.model_validate(yaml.safe_load(path.read_text(encoding="utf-8")))
    if settings.backend == "windows_com" and os.name != "nt":
        raise SpreadsheetEngineError("windows_com 仅支持 Windows，Ubuntu 请使用 libreoffice")
    executable = (
        str(_resolve_program(settings.executable, path.resolve().parent))
        if settings.backend == "libreoffice" else ""
    )
    return EngineConfiguration(
        settings.backend, executable, _resolve_program(settings.python, path.resolve().parent),
        settings.timeout_seconds,
    )


def _stop_process_tree(process: subprocess.Popen[str]) -> None:
    """只清理本次创建的进程组，不按办公软件名称全局结束进程。"""
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            capture_output=True, timeout=10, check=False,
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    process.communicate(timeout=10)


def recalculate_workbook(path: Path, config_path: Path | None = None) -> SpreadsheetEngine:
    """引擎失败、超时、探针不正确或缓存不完整时不替换任务文件。"""
    path = path.resolve(strict=True)
    configuration = load_engine_configuration(config_path)
    with tempfile.TemporaryDirectory(prefix=".recalculate-", dir=path.parent) as directory:
        work = Path(directory)
        source, output, result = work / "input.xlsx", work / "calculated.xlsx", work / "result.json"
        probe = "__recalc_" + uuid.uuid4().hex[:12]
        nonce = secrets.randbelow(2**31)
        workbook = load_workbook(path, data_only=False)
        try:
            sheet = workbook.create_sheet(probe)
            sheet["A1"], sheet["A2"] = nonce, "=A1+1"
            workbook.save(source)
        finally:
            workbook.close()
        command = [
            str(configuration.python), str(Path(__file__).with_name("engine_worker.py")),
            configuration.backend, str(source), str(output), str(work / "profile"),
            configuration.executable, str(result),
        ]
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace",
            start_new_session=os.name != "nt",
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            _, stderr = process.communicate(timeout=configuration.timeout_seconds)
        except subprocess.TimeoutExpired as exc:
            _stop_process_tree(process)
            raise SpreadsheetEngineError("全量重算超时，本次任务未完成") from exc
        except BaseException:
            _stop_process_tree(process)
            raise
        if process.returncode != 0 or not result.is_file() or not output.is_file():
            raise SpreadsheetEngineError(f"重算进程失败：{stderr[-1500:]}")
        calculated = load_workbook(output, data_only=True, read_only=True)
        try:
            if (
                probe not in calculated.sheetnames
                or calculated[probe]["A1"].value != nonce
                or calculated[probe]["A2"].value != nonce + 1
            ):
                raise SpreadsheetEngineError("重算新鲜度探针未通过，拒绝使用旧缓存")
        finally:
            calculated.close()
        cached = merge_formula_caches(path, output)
        metadata = json.loads(result.read_text(encoding="utf-8"))
        return SpreadsheetEngine(
            kind=metadata["kind"], version=metadata["version"],
            executable=Path(metadata["executable"]), cached_formulas=cached,
        )
