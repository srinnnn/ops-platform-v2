"""Prepare a task's immutable standard using the employee tool's workbook rules."""

from hashlib import sha256
from io import BytesIO
from zipfile import ZipFile

from pydantic import BaseModel, ConfigDict, Field

from .platform import digest
from .tools.biore.app.backend.biore_review.gift_standards import extract_standards
from .tools.biore.app.backend.biore_review.import_preview import mapping_validation
from .tools.biore.app.backend.biore_review.importer import mapped_entries
from .tools.biore.app.backend.biore_review.models import MappingInput, PlanInput
from .tools.biore.app.backend.biore_review.smart_import import import_options
from .tools.biore.app.backend.biore_review.workbook import preview, read_xlsx


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sheet: str = Field(min_length=1, max_length=64)
    start_row: int = Field(ge=1)
    end_row: int = Field(ge=1)
    columns: dict[str, str]
    block_id: str | None = None
    row_numbers: list[int] | None = None
    absent_fields: list[str] = Field(default_factory=list)
    phase_start: str
    phase_end: str
    shop_id: str = Field(min_length=1, max_length=100)
    phase: str | None = None
    price_tolerance: str = "10"
    stock_remaining: int = Field(default=100, ge=0)
    gift_rule_sources: list[dict] | None = None


def workbook(content):
    with ZipFile(BytesIO(content)) as z:
        if len(z.infolist()) > 2000 or sum(f.file_size for f in z.infolist()) > 64 * 1024**2:
            raise ValueError("工作表解压后超出网页预览限制")
    return read_xlsx(content)


def inspect_input(content, name):
    book = workbook(content)
    info = preview(book)
    choices = import_options(info)
    return {
        "name": name,
        "sha256": sha256(content).hexdigest(),
        "size": len(content),
        "sheets": [s["name"] for s in info["sheets"] if not s["hidden"]],
        "options": choices["options"],
        "recommended_id": choices["recommended_id"],
    }


def freeze_input(content, info, form):
    book = workbook(content)
    artifact = info["sha256"]
    mapping = MappingInput(
        artifact_id=artifact,
        sheet=form.sheet,
        start_row=form.start_row,
        end_row=form.end_row,
        columns=form.columns,
        absent_fields=form.absent_fields,
        block_id=form.block_id,
        row_numbers=form.row_numbers,
        wizard_checked=True,
        blank_discounts_zero=True,
        blank_gifts_none=True,
        calculation_confirmed=True,
        confirmed=True,
    )
    output = mapped_entries(book, mapping)
    check = mapping_validation(output, mapping)
    if check["errors"] or output["excluded"]:
        raise ValueError("；".join(check["errors"]) or "所选范围含无法确认的行，请缩小范围或补齐商品 ID")
    for entry in output["entries"]:
        entry["id"] = digest([artifact, form.sheet, entry["source"]["row"]])[:32]
    phase = form.phase or form.sheet
    rules = extract_standards({artifact: book}, phase, form.phase_start, form.phase_end, form.gift_rule_sources)
    plan = PlanInput(
        title=form.sheet,
        shop_name=form.shop_id,
        phase=phase,
        phase_start=form.phase_start,
        phase_end=form.phase_end,
        modules=["calculation", "coupon", "gift", "price", "stock"],
        entries=output["entries"],
        artifact_ids=[artifact],
        gift_channel_mode="rules_separate_v2",
        gift_rule_standards=rules,
        gift_rule_sources=form.gift_rule_sources,
        price_tolerance=form.price_tolerance,
        stock_remaining=form.stock_remaining,
        price_source="seller_common",
        price_label="当前普惠券后价",
        seller_price_basis_confirmed=True,
        price_phase_confirmed=True,
        buyer_scene="同一个卖家账号；一件该SKU；后台普惠券后价，不代表个人结算价",
        buyer_scene_confirmed=True,
        coupon_basis_confirmed=True,
        confirmed=True,
    ).model_dump()
    sha = digest(plan)
    return (
        plan,
        {"standard_id": artifact, "version": "1", "sha256": sha, "name": form.sheet, "available": True},
        check["warnings"],
    )
