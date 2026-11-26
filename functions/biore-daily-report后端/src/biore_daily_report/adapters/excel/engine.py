"""与平台无关的表格引擎描述；导入本模块不启动办公软件。"""

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class SpreadsheetEngine:
    kind: str
    version: str
    executable: Path
    cached_formulas: int = 0


class SpreadsheetEngineError(RuntimeError):
    """写入、重算或缓存验证未达到交付要求。"""
