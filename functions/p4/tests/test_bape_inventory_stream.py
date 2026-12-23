"""Check the Chrome inventory pass against the pinned V24 parser on synthetic archives."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from threading import Barrier
from zipfile import ZipFile

from openpyxl import load_workbook
import pytest

from p4 import chrome_bape
from p4.bape_engine import review_bape
from p4.bape_inventory import parse_verified_inventory
from p4.core_files import digest
from p4.tests.test_bape_collector_engine import CODE, book_bytes, fixture
from p4.tools.bape.original import catalog_exports as catalog

OTHER, EMPTY = "BCDEFGHIJKLMN", "CDEFGHIJKLMNO"


@pytest.mark.parametrize("grain", ["SKU", "PLU"])
@pytest.mark.parametrize("sale,cents,outcome", [("12.30", 1230, "PASS"), ("12.31", 1231, "FAIL")])
def test_browser_reports_match_original_byte_for_byte(grain, sale, cents, outcome):
    task, standard, capture, facts = fixture(sale, grain)
    facts["intent"].update(store_name=chrome_bape.STORE, operator_id="123", baseline_ids=[],
                           contract_version=chrome_bape.CONTRACT)
    facts["file"]["task_id"] = "101"
    expected = review_bape(task, standard, capture, facts)
    task.update(dispatch_issued_at=facts["intent"]["submitted_after"], bape_export_started=True)
    task[chrome_bape.BINDING] = {"binding_generation": 1}
    task["bape_intent_sha256"] = chrome_bape.intent_hash(task, facts["intent"])
    task["bape_inventory_sha256"] = digest([[["1", CODE]], [["2", CODE + "01", CODE, cents, True]]])
    actual = review_bape(task, standard, capture, facts)
    assert actual["result"]["outcome"] == outcome
    assert actual["details"] == expected["details"]
    # The browser stores capture.zip without recompressing it. Compare contents.
    with ZipFile(BytesIO(actual["content"])) as browser, ZipFile(BytesIO(expected["content"])) as original:
        assert browser.namelist() == original.namelist()
        for name in original.namelist():
            assert browser.read(name) == original.read(name)


def _order(root, cents=1230, *, damage=None):
    _, _, capture, metadata = fixture(f"{cents // 100}.{cents % 100:02d}")
    with ZipFile(BytesIO(capture)) as archive:
        template = archive.read("catalog.xlsx")
    first, second = (load_workbook(BytesIO(template)) for _ in range(2))
    # The first target SKU belongs to a product in the other workbook.
    first["SPU信息"]["A3"], first["SPU信息"]["B3"] = OTHER, "10"
    first["SPU信息"].append([EMPTY, "3"])
    first["SPU信息"]["X4"] = "销售中"
    # A non-target with an anomalous prefix must retain its V24 diagnostic.
    first["SKU信息"].append([OTHER, CODE + "03", "11", None, "0", "100", "是"])
    second["SKU信息"]["B3"], second["SKU信息"]["C3"] = CODE + "02", "4"
    second["SKU信息"]["E3"] = "12.31"
    if damage:
        damage(second)

    root.mkdir(exist_ok=True)
    path = root / "catalog.zip"
    with ZipFile(path, "w") as archive:
        archive.writestr("first.xlsx", book_bytes(first))
        archive.writestr("second.xlsx", book_bytes(second))
    metadata["intent"].update(expected_products=3, expected_skus=3, expected_parts=2,
                              run_id=sha256(root.name.encode()).hexdigest()[:32])
    metadata["file"].update(size=path.stat().st_size, sha256=sha256(path.read_bytes()).hexdigest(),
                            workbook_count=2, task_id=f"export{cents}")
    intent = catalog.CatalogExportIntent(**metadata["intent"])
    source = catalog.CatalogExportFile(path=path, **metadata["file"])
    exports = catalog.expand_catalog_export_archives([source], intent, root / "parts")
    inventory = [
        [["1", CODE], ["10", OTHER], ["3", EMPTY]],
        [["11", CODE + "03", OTHER, 0, False], ["2", CODE + "01", CODE, cents, True],
         ["4", CODE + "02", CODE, 1231, True]],
    ]
    return exports, intent, inventory


@pytest.mark.parametrize("grain,target,count", [("PLU", CODE, 2), ("SKU", CODE + "01", 1)])
def test_inventory_reads_each_sheet_once_and_preserves_v24_snapshot(tmp_path, monkeypatch, grain, target, count):
    exports, intent, inventory = _order(tmp_path)
    reference = catalog.parse_catalog_exports(exports, intent, {target}, grain)
    calls = Counter()
    rows = catalog._catalog_rows

    def counted(archive, member, shared, headers):
        calls[Path(archive.filename), tuple(headers)] += 1
        yield from rows(archive, member, shared, headers)

    monkeypatch.setattr(catalog, "_catalog_rows", counted)
    actual = parse_verified_inventory(exports, intent, {target}, grain, digest(inventory))
    assert calls == Counter((part.path, tuple(headers)) for part in exports
                            for headers in (catalog._SPU_HEADERS, catalog._SKU_HEADERS))
    assert actual == reference
    assert len(actual.prices) == count and actual.products == actual.skus == 3
    assert actual.diagnostics == [{"kind": "SKU_PRODUCT_IDENTITY_INVALID", "sku_code": CODE + "03", "target": False}]
    lineage = actual.lineage[CODE + "01"]
    assert (lineage.archive_member, lineage.spu_archive_member) == ("first.xlsx", "second.xlsx")


@pytest.mark.parametrize("change", ["empty_product", "outside_target"])
def test_inventory_rejects_unselected_changes(tmp_path, change):
    exports, intent, inventory = _order(tmp_path)
    if change == "empty_product":
        inventory[0][-1][1] = "DIFFERENT"
    else:
        inventory[1][0][3] += 1
    with pytest.raises(ValueError, match="BAPE_INVENTORY_CHANGED"):
        parse_verified_inventory(exports, intent, {CODE + "01"}, "SKU", digest(inventory))


@pytest.mark.parametrize("status", ["仓库中", "", "未知"])
def test_snapshot_checks_status_membership_and_string_order_across_parts(tmp_path, status):
    exports, intent, inventory = _order(tmp_path, damage=lambda book: setattr(book["SPU信息"]["X3"], "value", status))
    observation = chrome_bape.ExportObservation("101", "", "", 2, 1, 3, 3, 0, 2)

    def verify(ids):
        snapshot = digest({"selling": {"count": 2, "ids_sha256": digest(ids)}, "warehouse": {"count": 1},
                           "skus": {"count": 3}, "sha256": digest(inventory)})
        return parse_verified_inventory(exports, intent, {CODE}, "PLU", digest(inventory),
                                        observation=observation, expected_snapshot=snapshot)

    if status != "仓库中":
        with pytest.raises(ValueError, match="BAPE_INVENTORY_STATUS_INVALID"):
            verify(["10", "3"])
        return
    assert verify(["10", "3"]).products == 3
    for wrong in (["3", "10"], ["1", "3"]):
        with pytest.raises(ValueError, match="BAPE_INVENTORY_CHANGED"):
            verify(wrong)


@pytest.mark.parametrize("sheet,cell,value,reason", [
    ("SPU信息", "A3", OTHER, "CATALOG_DUPLICATE_OR_MISSING_PRODUCT"),
    ("SPU信息", "B3", "10", "CATALOG_DUPLICATE_OR_MISSING_PRODUCT"),
    ("SKU信息", "B3", CODE + "01", "CATALOG_DUPLICATE_OR_MISSING_SKU"),
    ("SKU信息", "C3", "2", "CATALOG_DUPLICATE_OR_MISSING_SKU"),
    ("SKU信息", None, None, "CATALOG_GLOBAL_COUNTS_MISMATCH"),
    ("SKU信息", "G3", None, "BAPE_INVENTORY_STATUS_INVALID"),
    ("SKU信息", "G3", "待定", "BAPE_INVENTORY_STATUS_INVALID"),
    ("SKU信息", "E3", "12.311", "BAPE_INVENTORY_PRICE_INVALID"),
])
def test_invalid_non_target_volume_is_rejected_before_digest_comparison(tmp_path, sheet, cell, value, reason):
    def damage(book):
        if cell:
            book[sheet][cell] = value
        else:
            book[sheet].delete_rows(3)

    # Rebuild the archive and its metadata so bad workbook contents, not
    # a stale archive hash, are responsible for the rejection.
    exports, intent, inventory = _order(tmp_path, damage=damage)
    exc = catalog.GenerationError if reason.startswith("CATALOG_") else ValueError
    with pytest.raises(exc, match=reason):
        parse_verified_inventory(exports, intent, {CODE + "01"}, "SKU", digest(inventory))


@pytest.mark.parametrize("indices", [(0,), (0, 0), (1, 0)])
def test_inventory_rejects_missing_duplicate_or_reordered_parts(tmp_path, indices):
    exports, intent, inventory = _order(tmp_path)
    with pytest.raises(catalog.GenerationError, match="CATALOG_(PARTS_INCOMPLETE|ARCHIVE_IDENTITY_INVALID)"):
        parse_verified_inventory([exports[i] for i in indices], intent, {CODE}, "PLU", digest(inventory))


def test_inventory_rechecks_first_volume_after_reading_the_second(tmp_path, monkeypatch):
    exports, intent, inventory = _order(tmp_path)
    rows = catalog._catalog_rows

    def changed(archive, member, shared, headers):
        if Path(archive.filename) == exports[1].path and headers is catalog._SPU_HEADERS:
            exports[0].path.write_bytes(b"changed after V24 checked the first volume")
        yield from rows(archive, member, shared, headers)

    monkeypatch.setattr(catalog, "_catalog_rows", changed)
    with pytest.raises(ValueError, match="BAPE_INVENTORY_FILE_CHANGED"):
        parse_verified_inventory(exports, intent, {CODE}, "PLU", digest(inventory))


def test_two_overlapping_orders_keep_inventory_and_v24_reader_private(tmp_path, monkeypatch):
    orders = [_order(tmp_path / name, price) for name, price in (("one", 1230), ("two", 5678))]
    references = [catalog.parse_catalog_exports(parts, intent, {CODE}, "PLU") for parts, intent, _ in orders]
    rendezvous = Barrier(2, timeout=10)
    rows = catalog._catalog_rows

    def overlap(archive, member, shared, headers):
        if headers is catalog._SPU_HEADERS:
            rendezvous.wait()
            assert catalog._catalog_rows is overlap
        yield from rows(archive, member, shared, headers)

    monkeypatch.setattr(catalog, "_catalog_rows", overlap)
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(parse_verified_inventory, parts, intent, {CODE}, "PLU", digest(inventory))
                for parts, intent, inventory in orders]
        assert [job.result() for job in jobs] == references
    assert catalog._catalog_rows is overlap
