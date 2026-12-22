"""In-memory merchant for isolated integration tests. No network or production routes."""

from base64 import b64decode
from collections import Counter, defaultdict
from copy import deepcopy
from decimal import Decimal
from io import BytesIO
import os
from pathlib import Path
import re
from urllib.parse import parse_qs, quote, urlsplit
from uuid import uuid4
from zipfile import BadZipFile

from openpyxl import load_workbook


_HEADERS = {
    "SALE": ("*商品编码", "销售价", "banner系列(多选)"),
    "COUPON": ("*商品编码\n（请使用文本格式）", "SKU编码"),
}
_MERCHANT_SHEETS = {
    "COUPON": ["导入说明", "商品SKU模板", "Sheet2"],
    "SALE": ["导入模板说明", "SPU批量编辑"],
}
_POLICY = dict(audience="ALL", stores="ALL", payment="ALL", stacking=False, cap=None)


def load_merchant_templates():
    """The optional, local-only acceptance suite never substitutes a generated workbook."""
    directory = os.getenv("BAPE_EMPTY_TEMPLATES")
    if not directory:
        return None
    root = Path(directory)
    return {"COUPON": (root / "promotion-item-import.xlsx").read_bytes(),
            "SALE": (root / "goods_template_edit_spu.xlsx").read_bytes()}


def _import_layout(book, step, templates):
    if step not in ("goods", "prices", "banners"):
        raise ValueError
    kind = "COUPON" if step == "goods" else "SALE"
    titles = _MERCHANT_SHEETS[kind]
    official = templates is not None
    if book.sheetnames != (titles if official else [titles[1]]):
        raise ValueError
    sheet = book[titles[1]]
    sheet.reset_dimensions()  # Check all cells, including new rows beyond a stale template dimension.
    rows = sheet.iter_rows()
    groups = tuple(c.value for c in next(rows)) if official and kind == "SALE" else None
    headers = tuple(c.value for c in next(rows))
    labels = _HEADERS[kind]
    if official:
        original = load_workbook(BytesIO(templates[kind]), read_only=True, keep_links=False)
        try:
            source = original[titles[1]]
            source.reset_dimensions()
            expected = source.iter_rows(values_only=True)
            if groups is not None and (groups != next(expected) or
                                       (groups[0], groups[16], groups[24]) != ("商品信息", "商品属性", "商品详情")):
                raise ValueError
            if original.sheetnames != titles or headers != next(expected):
                raise ValueError
        finally:
            original.close()
    elif headers != labels:
        raise ValueError
    if any(headers.count(label) != 1 for label in labels):
        raise ValueError
    columns = tuple(headers.index(label) + 1 for label in labels)
    if columns != ((1, 8, 22) if official and kind == "SALE" else tuple(range(1, len(labels) + 1))):
        raise ValueError
    if official and kind == "COUPON" and any(v is not None for v in headers[2:]):
        raise ValueError
    return rows, columns


def _import_rows(encoded, step, templates=None):
    book = load_workbook(BytesIO(b64decode(encoded, validate=True)), read_only=True, keep_links=False)
    try:
        rows, columns = _import_layout(book, step, templates)
        required = {1} if step == "goods" else {1, columns[1 if step == "prices" else 2]}
        result = {}
        trailing_blank = False
        for row in rows:
            fields = {n: c for n, c in enumerate(row, 1) if c.value is not None}
            if templates is not None and step == "goods" and result and not fields:
                trailing_blank = True  # The original coupon template has styled empty cells.
                continue
            if trailing_blank or fields.keys() != required:
                raise ValueError
            if any(not c.value or c.data_type != "s" or (templates is not None and c.number_format != "@")
                   for c in fields.values()):
                raise ValueError
            code = fields[1].value
            if code == "{.itemCode}" or code in result or len(result) >= 10_000:
                raise ValueError
            result[code] = [fields[i].value if i in fields else None for i in columns[1:]]
        return result
    finally:
        book.close()


def _original_rules(settings):
    rules = deepcopy({k: v for k, v in settings.items() if k not in ("products", "excluded")})
    for tier in rules["tiers"]:
        tier["value"] = format(Decimal(tier["value"]), ".2f")
        if rules["unit"] == "AMOUNT":
            tier["threshold"] = format(Decimal(tier["threshold"]), ".2f")
    return rules


class Merchant:
    """One synthetic shop. State changes only through acknowledged, versioned commands."""

    def __init__(self, seed: dict, store_id="123", *, merchant_templates=None):
        if seed["brand"] != "BAPE" or seed["kind"] not in ("COUPON", "LADDER", "SALE"):
            raise ValueError
        self.store_id = store_id
        self.templates = merchant_templates
        self.kind = seed["kind"]
        self.snapshot = deepcopy(seed["snapshot"]["data"])
        previous = self.snapshot.get("previous", {})
        self.name = seed["name"] if previous else ""
        self.version = previous.get("version", "V1")
        self._revision = int(self.version[1:]) if re.fullmatch("V[0-9]+", self.version) else 1
        self.rules = _original_rules(seed["settings"]) if previous else {}
        self.activity_id = previous.get("activity")
        self.batch_id = self.task_id = None
        self.receipts = {}
        self.reject_login_once = False
        self._refused = {}
        self.completed = []
        self.qr = None
        self.imports = {}

    def _collect(self, codes):
        counts = defaultdict(Counter)
        for p in self.snapshot.get("products", []):
            counts[p["plu"]][p["status"]] += 1
        items = [dict(code=code, sale=counts[code]["销售中"] if self.kind == "SALE" else 1,
                      warehouse=counts[code]["仓库中"]) for code in codes]
        return dict(state="ready", store_id=self.store_id, items=items, version=self.version,
                    snapshot=deepcopy(self.snapshot), policy=_POLICY.copy())

    def _import(self, step, data):
        rows = _import_rows(data["file_base64"], step, self.templates)
        codes = data["codes"]
        if (type(codes) is not list or len(set(codes)) != len(codes)
                or not rows.keys() <= set(codes) or not data["name"]):
            raise ValueError
        if step == "goods":
            if not rows or set(rows) != set(codes) or data["name"] != self.name:
                raise ValueError
            self.snapshot["previous"] = dict(activity=self.activity_id, version=self.version,
                                             plu_codes=list(rows), scope="ALL_SKUS")
        else:
            products = {p["plu"]: p for p in self.snapshot["products"]}
            if not set(codes) <= products.keys() or (self.name and data["name"] != self.name):
                raise ValueError
            for code, (price, tags) in rows.items():
                if tags is not None:
                    products[code]["banners"] = tags.split(",")
                if price is not None:
                    products[code]["current_price"] = price
            self.name = data["name"]
        return list(rows)

    def _apply(self, step, data):
        imported = None
        if step == "attributes":
            existing = self.snapshot["values"]
            names = data["names"]
            if not names or len(set(names)) != len(names) or set(names) & {v["name"] for v in existing}:
                raise ValueError
            start = max((int(v["id"]) for v in existing), default=0) + 1
            existing.extend(dict(name=n, id=str(i)) for i, n in enumerate(names, start))
        elif step == "coupon":
            rules = data["rules"]
            if rules["policy"] != _POLICY or rules["policy"]["stacking"] is not False:
                raise ValueError
            previous = self.snapshot.get("previous")
            if previous:
                if (rules.get("replace_activity") != previous["activity"] or self.name != data["name"]
                        or any(rules.get(k) != v for k, v in self.rules.items())):
                    raise ValueError
            elif "replace_activity" in rules:
                raise ValueError
            self.name, self.rules = data["name"], deepcopy(rules)
        elif step in ("goods", "banners", "prices"):
            imported = self._import(step, data)
        elif step == "qr":
            if self.rules["distribution"] != "PRIVATE_QR" or not self.snapshot["previous"]["plu_codes"]:
                raise ValueError
            self.qr = dict(id="qr-" + uuid4().hex, activity_id=self.activity_id, store_id=self.store_id,
                           distribution="PRIVATE_QR", target="/pages/coupon/claim?id=" + quote(self.activity_id, safe=""))
        elif step == "navigation":
            if any(menu["visible"] is not False for menu in data["menus"]):
                raise ValueError
            self.snapshot["navigation"] = deepcopy(data["menus"])
        elif step == "display":
            menus = data["menus"]
            if [{**menu, "visible": False} for menu in menus] != self.snapshot["navigation"]:
                raise ValueError
            self.snapshot["navigation"] = deepcopy(menus)
        else:
            raise ValueError
        self.completed.append(step)
        return imported

    def _verify(self):
        actual = dict(store_id=self.store_id, activity_id=self.activity_id, batch_id=self.batch_id,
                      name=self.name, kind=self.kind, version=self.version, imports=self.imports)
        if self.kind != "SALE":
            actual.update(rules=self.rules, qr=self.qr, codes=list(self.snapshot["previous"]["plu_codes"]))
        else:
            actual.update(deepcopy(self.snapshot))
            labels = {f'{actual["attribute_id"]}-{v["id"]}': v["name"] for v in actual["values"]}
            for menu in actual["navigation"]:
                props = parse_qs(urlsplit(menu["link"]).query).get("propIds", [])
                label = labels.get(props[0]) if len(props) == 1 else None
                menu["landing_codes"] = [p["plu"] for p in actual["products"] if label in p["banners"]]
            # Read the actual configured membership, including unchanged products and stray tags.
            tags = {menu["banner"] for menu in actual["navigation"]}
            actual["products"] = [p for p in actual["products"] if tags.intersection(p["banners"])]
            actual["codes"] = [p["plu"] for p in actual["products"]]
        steps = ("banners", "prices") if self.kind == "SALE" else ("goods",)
        complete = all(self.imports.get(s, {}).get("status") == "success" for s in steps)
        actual["import_result"] = dict(store_id=self.store_id, activity_id=self.activity_id,
                                       batch_id=self.batch_id, status="success" if complete else "unknown",
                                       codes=list(actual["codes"]))
        return dict(state="ready", store_id=self.store_id, actual=deepcopy(actual))

    def handle(self, command):
        try:
            task, action = command["task_id"], command["action"]
            if command["store_id"] != self.store_id:
                return {"state": "mismatch"}
            if (command["environment"] != "isolated" or command["kind"] != self.kind
                    or not re.fullmatch("[a-f0-9]{64}", task)):
                raise ValueError
            if action == "collect":
                if (type(command["codes"]) is not list
                        or command.get("activity_id", self.activity_id) != self.activity_id):
                    raise ValueError
                return self._collect(command["codes"])
            if action == "verify":
                if (task != self.task_id or command["batch_id"] != self.batch_id
                        or command["activity_id"] != self.activity_id):
                    raise ValueError
                return self._verify()
            key = command["key"]
            if not re.fullmatch("[a-f0-9]{64}", key):
                raise ValueError
            if action == "reconcile":
                if (task, key) in self.receipts:
                    return deepcopy(self.receipts[task, key])
                if self._refused.get((task, key)) == self.version and self.task_id in (None, task):
                    return dict(state="not_accepted", store_id=self.store_id, key=key,
                                version=self.version, in_flight=False)
                return {"state": "unknown"}
            if action != "apply" or self.task_id not in (None, task):
                raise ValueError
            if (task, key) in self.receipts:
                return deepcopy(self.receipts[task, key])
            if command["if_version"] != self.version:
                return {"state": "mismatch"}
            expected = (["banners", "prices", "navigation", "display"]
                        if self.kind == "SALE" else ["coupon", "goods", "qr"])
            if self.kind == "SALE" and (command["step"] == "attributes" or "attributes" in self.completed):
                expected.insert(0, "attributes")
            if len(self.completed) >= len(expected) or command["step"] != expected[len(self.completed)]:
                raise ValueError
            if self.reject_login_once:
                self.reject_login_once = False
                self._refused[task, key] = self.version
                return {"state": "login"}
            step = command["step"]
            imported = self._apply(step, command["data"])
            self.task_id, self.batch_id = task, "batch-" + task[:16]
            self.activity_id = self.activity_id or "activity-" + task[:16]
            self._revision += 1
            self.version = "V" + str(self._revision)
            if "previous" in self.snapshot:
                self.snapshot["previous"]["version"] = self.version
            receipt = dict(state="ready", store_id=self.store_id, version=self.version, key=key,
                           activity_id=self.activity_id, batch_id=self.batch_id)
            if imported is not None:
                receipt["import_id"] = "import-" + uuid4().hex
                self.imports[step] = dict(batch_id=receipt["import_id"], activity_id=self.activity_id,
                                          store_id=self.store_id, status="success", codes=imported)
            if step == "qr":
                receipt["qr_id"] = self.qr["id"]
            self._refused.pop((task, key), None)
            self.receipts[task, key] = receipt
            return receipt.copy()
        except (KeyError, TypeError, ValueError, IndexError, StopIteration, BadZipFile):
            return {"state": "failed"}
