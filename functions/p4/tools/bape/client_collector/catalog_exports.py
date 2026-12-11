from dataclasses import dataclass
from pathlib import Path
from typing import Literal
import re
from .domain import GenerationError

@dataclass(frozen=True)
class CatalogExportIntent:
    run_id: str
    brand_code: str
    store_name: str
    store_id: str
    operator_id: str
    submitted_after: str
    expected_products: int
    expected_skus: int
    expected_parts: int
    baseline_ids: tuple[str, ...]
    contract_version: str
    container_format: Literal['XLSX','ZIP'] = 'XLSX'
    exclusive_operator: bool = False

@dataclass(frozen=True)
class CatalogExportSubmission:
    acknowledged: bool
    platform_ids: tuple[str, ...] = ()
    business_code: str | None = None
    request_id: str | None = None

    def __post_init__(self):
        # Platform rid is a support trace, never an export task or group ID.
        if self.request_id is not None and (not isinstance(self.request_id,str)
                or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,200}',self.request_id)):
            raise GenerationError('CATALOG_EXPORT_RECEIPT_INVALID')

@dataclass(frozen=True)
class CatalogExportPart:
    task_id: str
    file_name: str
    created_at: str
    status: Literal['PENDING','COMPLETE','FAILED']

@dataclass(frozen=True)
class CatalogExportPoll:
    state: Literal['PENDING','COMPLETE','FAILED','AMBIGUOUS','WAITING_FOR_OPERATOR']
    parts: tuple[CatalogExportPart, ...] = ()
    reason: str | None = None

@dataclass(frozen=True)
class CatalogExportFile:
    task_id: str
    file_name: str
    path: Path
    sha256: str
    size: int
    created_at: str
    downloaded_at: str
    workbook_count: int = 1
    archive_file_name: str | None = None
    archive_member: str | None = None
    archive_sha256: str | None = None
    archive_path: Path | None = None

def catalog_export_task_count(intent: CatalogExportIntent) -> int:
    """A ZIP task contains expected_parts workbooks; legacy XLSX has one per task."""
    if intent.container_format not in ('XLSX','ZIP'):
        raise GenerationError('CATALOG_CONTAINER_FORMAT_INVALID')
    return 1 if intent.container_format=='ZIP' else intent.expected_parts
