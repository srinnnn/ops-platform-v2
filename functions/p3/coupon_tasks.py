"""Revisioned BAPE promotion tasks. Merchant credentials never enter this service."""

from base64 import b64encode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import os
import re
from uuid import uuid4

import httpx

from platform_task_workspace import TaskWorkspaceClient, WorkspaceError
from .api import BAPE_BRAND
from .merchant_template import MerchantTemplate
from .promotion_execution import advance, command, overview, pending_labels, products
from .promotion_preview import _fingerprint, promotion_preview
from .promotion_workbook import WorkbookError, read_workbook, result_workbook
from .promotion_workspace import KINDS, _file, _validation_message
from .sale_preview import _price
from .validation import PreviewError, fields, text


_APP = "p3-bape-promotion-config"
_SCOPE = {"brand_id": BAPE_BRAND, "application_id": _APP, "writes_performed": 0}
_OPERATIONS = {"prepare": ("request_id", "file_base64"), "task": ("task_id",), "history": (),
               "claim": ("task_id", "revision"), "report": ("task_id", "revision", "ticket", "observation"),
               "confirm": ("task_id", "revision", "preview_sha256"), "task_export": ("task_id", "preview_sha256")}
_BATCH = 10
_MESSAGES = {
    "collect": "正在核对店铺和参活商品。", "blocked": "有待核对项，处理后请重新上传。",
    "preview": "请核对本次变更。", "running": "正在执行已确认的步骤。",
    "uncertain": "结果待确认，请先查询原回执。不会重复提交。",
    "review": "配置已执行，正在独立复查。", "passed": "复查通过，实际读回内容与确认版本一致。",
    "differences": "复查发现差异，请根据明细核对。"
}


def _now():
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _id(value, length):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{%d}" % length, value):
        raise PreviewError("INVALID_TASK_REFERENCE", message="核对记录不完整，请重新选择文件。")
    return value


def _conflict():
    return PreviewError("PROMOTION_TASK_CHANGED", status=409, message="核对记录已变化，请先读取最新进度。")


def _task_id(employee, request_id):
    return _fingerprint([_APP, BAPE_BRAND, employee, request_id])


def _expected(payload):
    offset = len(payload["items"])
    return [p["plu"] for p in products(payload["input"])[offset:offset + _BATCH]]


def _summary(payload):
    data = payload["input"]
    elapsed = (datetime.fromisoformat(payload["updated_at"])
               - datetime.fromisoformat(payload.get("created_at", payload["updated_at"]))).total_seconds()
    return {"name": data["name"], "kind": data["kind"], "status": payload["status"],
            "elapsed_seconds": max(0, int(elapsed)), "last_interruption": payload.get("last_interruption"),
            "checked": len(payload["items"]), "total": len(products(data)), "phase": payload["phase"],
            "environment": payload["environment"], "store_id": payload["store_id"],
            "updated_at": payload["updated_at"]}


def _classify(item):
    if item["sale"] + item["warehouse"] > 1:
        return "PRODUCT_AMBIGUOUS"
    if item["warehouse"]:
        return "PRODUCT_IN_WAREHOUSE"
    if not item["sale"]:
        return "PRODUCT_MISSING"
    return None


def _check_batch(payload, report):
    items, expected = report["items"], _expected(payload)
    if not isinstance(items, list) or not expected or len(items) != len(expected):
        raise _conflict()
    for item, code in zip(items, expected):
        fields(item, "item", ("code", "sale", "warehouse"))
        if item["code"] != code or not all(type(item[k]) is int and 0 <= item[k] <= 10
                                           for k in ("sale", "warehouse")):
            raise _conflict()
    return items


def _preview(row):
    p = row["payload"]
    data = p["input"]
    preview = promotion_preview(data, brand="BAPE", shop=BAPE_BRAND)
    if len(p["items"]) != len(preview["rows"]):
        raise _conflict()
    for item, product in zip(p["items"], preview["rows"]):
        if item["code"] != product["plu"]:
            raise _conflict()
        reason = _classify(item)
        if reason and not any(i.get("plu") == product["plu"] and i["reason"] == reason
                              for i in preview["issues"]):
            preview["issues"].append({"reason": reason, "plu": item["code"], "source_row": product["source_row"]})
    if p["environment"] == "isolated" and data["kind"] == "SALE":
        original = {(m["zone"], m["banner"]) for m in data["snapshot"]["data"]["navigation"]}
        planned = {(m["zone"], m["banner"]) for m in preview["navigation"]}
        for zone, banner in sorted(original - planned):
            preview["issues"].append({"zone": zone, "banner": banner, "reason": "UNRELATED_NAVIGATION"})
    if "rules" in preview and "policy" in p:
        preview["rules"]["policy"] = p["policy"]
    preview["summary"]["issues"] = len(preview["issues"])
    preview["status"] = "NEEDS_INPUT" if preview["issues"] else "PREVIEW_READY"
    preview.update(_SCOPE, source="BROWSER_REPORT", environment=p["environment"], file_sha256=row["request_sha256"], checked_at=p["checked_at"])
    if "template_sha256" in p:
        preview["template_sha256"] = p["template_sha256"]
    # The approval is immutable across command revisions and is invalidated by a fresh observation.
    preview["preview_sha256"] = _fingerprint([row["task_id"], p["store_id"], p.get("baseline"), preview])
    return preview


def _compare_sale(supplied, current, navigation_supplied):
    """Explicit old values in an uploaded workbook are preconditions, never overrides."""
    mismatch = PreviewError("BASELINE_CHANGED", message="原售价、标签或导航与商城不一致，请核对后重新上传。")
    if supplied["attribute_id"] and supplied["attribute_id"] != current.get("attribute_id"):
        raise mismatch
    incoming = {p["plu"]: p for p in current["products"]}
    values = {v["name"]: v.get("id") for v in current["values"]}
    for value in supplied["values"]:
        if value.get("id") and value["id"] != values.get(value["name"]):
            raise mismatch
    for old in supplied["products"]:
        item = incoming.get(old["plu"], {})
        if old["current_price"] and (_price(old["current_price"]) is None
                                     or _price(old["current_price"]) != _price(item.get("current_price"))):
            raise mismatch
        if old["status"] and old["status"] != item.get("status"):
            raise mismatch
        if "banners" in old and old["banners"] != item.get("banners"):
            raise mismatch
    if navigation_supplied and sorted(map(_fingerprint, supplied["navigation"])) != sorted(
            map(_fingerprint, current["navigation"])):
        raise mismatch


def _collect(row, report):
    p = row["payload"]
    fields(report, "report", ("state", "store_id", "items"), ("snapshot", "version", "policy"))
    batch = _check_batch(p, report)
    data = p["input"]
    if p["environment"] == "isolated":
        fields(report, "report", ("state", "store_id", "items", "snapshot", "version", "policy"))
        version = text(report["version"], "version", limit=96)
        policy = report["policy"]
        if _fingerprint(policy) != _fingerprint({"audience": "ALL", "stores": "ALL", "payment": "ALL",
                                                 "stacking": False, "cap": None}):
            raise PreviewError("POLICY_UNKNOWN", message="活动人群、门店、支付、叠加或优惠上限未核实。")
        baseline = _fingerprint([version, report["snapshot"], policy])
        if p["items"] and p["baseline"] != baseline:
            raise _conflict()
        if not p["items"]:
            current = report["snapshot"]
            supplied = data["snapshot"]["data"].get("previous")
            if supplied:
                old = current.get("previous") if isinstance(current, dict) else None
                if (not isinstance(old, dict) or old.get("version") != supplied["version"]
                        or not isinstance(old.get("plu_codes"), list)
                        or set(supplied["plu_codes"]) != set(old["plu_codes"])):
                    raise PreviewError("CHANGED_PRODUCTS", message="原商品清单或版本有变化，请重新核对。")
            if data["kind"] == "SALE":
                _compare_sale(data["snapshot"]["data"], current,
                              p["supplied"].get("navigation_supplied") or p.get("refresh"))
            data["snapshot"]["data"] = current
            # Validate the merchant's complete, brand-specific projection before persisting any of it.
            promotion_preview(data, brand="BAPE", shop=BAPE_BRAND)
            p.update(baseline=baseline, version=version, policy=policy)
    else:
        fields(report, "report", ("state", "store_id", "items"))
    p["items"].extend(batch)
    if not _expected(p):
        p["checked_at"] = _now()
        preview = _preview(row)
        pending = pending_labels(preview, data) if data["kind"] == "SALE" and not p.get("refresh") else []
        if p["environment"] != "isolated":
            pending = []
        p.update(status=preview["status"], pending=pending,
                 phase="preview" if not preview["issues"] or pending else "blocked")


class CouponTasks:
    def __init__(self, workspace, store_id, *, reviewer=None, isolated=False, merchant_templates=None):
        if not isinstance(store_id, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", store_id):
            raise ValueError("Expected a configured BAPE store")
        if isolated and not callable(reviewer):
            raise ValueError("A separate read-back reviewer is required")
        self.workspace = workspace
        self.store_id = store_id
        self.reviewer = reviewer
        self.environment = "isolated" if isolated else "readonly"
        self._templates = {}
        if merchant_templates is not None:
            if (not isolated or not isinstance(merchant_templates, dict)
                    or set(merchant_templates) != {"COUPON", "SALE"}):
                raise ValueError("Expected the two reviewed BAPE templates for isolated verification")
            self._templates = {kind: MerchantTemplate(kind, raw) for kind, raw in merchant_templates.items()}
            self._templates["LADDER"] = self._templates["COUPON"]

    def handle(self, request, employee):
        operation = request["operation"]
        fields(request, "request", ("kind", "operation", *_OPERATIONS[operation]))
        if not isinstance(request["kind"], str) or request["kind"] not in KINDS:
            raise PreviewError("UNSUPPORTED_PROMOTION")
        try:
            return self._run(request, employee, operation)
        except WorkbookError as error:
            raise PreviewError("INVALID_WORKBOOK", message=str(error)) from None
        except WorkspaceError as error:
            if error.status_code == 409:
                raise _conflict() from None
            if error.status_code in (403, 404):
                raise PreviewError("TASK_NOT_ACCESSIBLE", status=404) from None
            raise PreviewError("WORKSPACE_UNAVAILABLE", status=503,
                               message="暂时无法读取任务进度，请稍后继续核对。") from None

    def _create(self, request, employee):
        key = _id(request["request_id"], 32)
        task_id = _task_id(employee, key)
        raw = _file(request["file_base64"])
        digest = sha256(raw).hexdigest()
        supplied = {} if self.environment == "isolated" else None
        data = read_workbook(raw, "BAPE", BAPE_BRAND, request["kind"], collected_at=_now(), collecting_scope=supplied)
        try:
            result = promotion_preview(data, brand="BAPE", shop=BAPE_BRAND)
        except PreviewError as exc:
            raise PreviewError(exc.code, exc.field, message=_validation_message(exc)) from exc
        if result["issues"] and data["kind"] != "SALE":
            if any(i["reason"] != "PREVIOUS_PRODUCTS_UNKNOWN" for i in result["issues"]):
                raise PreviewError("INCOMPLETE_COUPON", message="领券结束晚于使用截止，请核对两个时段。")
            if self.environment != "isolated":
                raise PreviewError("INCOMPLETE_COUPON", message="替换商品请补全原活动清单、版本和原商品总数。")
        p = {"input": data, "store_id": self.store_id, "items": [], "status": "COLLECTING",
             "phase": "collect", "environment": self.environment, "index": 0, "updated_at": _now(),
             "completed": [], "receipts": [], "supplied": supplied, "checked_at": None, "pending": [], "differences": []}
        if self._templates:
            p["template_sha256"] = self._templates[request["kind"]].digest
        p["created_at"] = p["updated_at"]
        if "replace_activity" in data["settings"]:
            p["activity_id"] = data["settings"]["replace_activity"]
        row = self.workspace.create(task_id, employee, key, digest, p, _summary(p))
        if row["task_id"] != task_id or row["request_sha256"] != digest:
            raise _conflict()
        return row

    def _matches(self, row, employee, kind, scope):
        return (row["employee_id"] == employee and row["task_id"] == _task_id(employee, row["idempotency_key"])
                and scope.get("store_id") == self.store_id and scope.get("kind") == kind
                and scope.get("environment") == self.environment)

    def _save(self, row):
        p = row["payload"]
        p["updated_at"] = _now()
        saved = self.workspace.replace(row["task_id"], row["revision"], p, _summary(p))
        if (saved["employee_id"] != row["employee_id"] or saved["task_id"] != row["task_id"]
                or saved["revision"] != row["revision"] + 1):
            raise _conflict()
        return saved

    def _claim(self, row):
        p = row["payload"]
        phase = p["phase"]
        if phase == "collect":
            order = {"action": "collect", "codes": _expected(p)}
            if p.get("activity_id"):
                order["activity_id"] = p["activity_id"]
        elif phase in ("running", "uncertain", "review") and self.environment == "isolated":
            order = command(row, _preview(row), self._templates.get(p["input"]["kind"]))
        else:
            raise _conflict()
        ticket = uuid4().hex
        p["claim"] = {"ticket": ticket, "action": order["action"], "key": order.get("key")}
        # Persist the original operation identity before the browser can submit anything.
        if order["action"] == "apply":
            p["phase"] = "uncertain"
        saved = self._save(row)
        order.update(kind=p["input"]["kind"], store_id=self.store_id, task_id=row["task_id"],
                     environment=self.environment)
        return {"revision": saved["revision"], "ticket": ticket, "command": order}

    def _report(self, row, request):
        p = row["payload"]
        claim = p.get("claim")
        if not claim or _id(request["ticket"], 32) != claim["ticket"]:
            raise _conflict()
        report = request["observation"]
        if not isinstance(report, dict):
            raise _conflict()
        if report.get("state") == "not_accepted":
            fields(report, "report", ("state", "store_id", "key", "version", "in_flight"))
            if (claim["action"] != "reconcile" or p.get("last_interruption") != "login"
                    or report["key"] != claim["key"] or report["in_flight"] is not False
                    or report["store_id"] != self.store_id or report["version"] != p["version"]):
                raise _conflict()
            p.update(phase="running", last_interruption=None)
        elif report.get("state") in ("failed", "login", "mismatch", "unknown"):
            fields(report, "report", ("state",))
            # A lost write response can only be reconciled, never submitted again.
            p["last_interruption"] = report["state"]
        else:
            if report.get("state") != "ready" or report.get("store_id") != self.store_id:
                raise PreviewError("STORE_MISMATCH", message="当前店铺与任务不一致，请核对 BAPE 登录店铺。")
            try:
                if claim["action"] == "collect":
                    _collect(row, report)
                else:
                    advance(p, _preview(row), report, self.reviewer)
            except PreviewError:
                raise
            except (ValueError, TypeError, AttributeError, KeyError, IndexError, RecursionError):
                raise PreviewError("INCOMPLETE_REPORT", message="回执资料不完整，请核实原任务。") from None
            p.pop("last_interruption", None)
        p.pop("claim")
        return self._save(row)

    def _run(self, request, employee, operation):
        kind = request["kind"]
        envelope = {**_SCOPE, "kind": kind}
        if operation == "history":
            recent = []
            cursor = "0"
            while True:
                page = self.workspace.list(employee, cursor)
                for item in page["items"]:
                    summary = item["summary"]
                    if self._matches(item, employee, kind, summary):
                        recent.append({**summary, "task_id": item["task_id"], "revision": item["revision"]})
                next_cursor = page.get("next_cursor")
                if not next_cursor:
                    break
                if int(next_cursor) <= 0 or (cursor != "0" and int(next_cursor) >= int(cursor)):
                    raise _conflict()
                cursor = next_cursor
            return {**envelope, "items": recent}
        row = (self._create(request, employee) if operation == "prepare"
               else self.workspace.get(_id(request["task_id"], 64)))
        if not self._matches(row, employee, kind, row["summary"]) or (
                row["payload"].get("environment") != self.environment
                or row["payload"].get("store_id") != self.store_id or row["payload"]["input"]["kind"] != kind):
            raise PreviewError("TASK_NOT_ACCESSIBLE", status=404)
        if "revision" in request and (type(request["revision"]) is not int or request["revision"] != row["revision"]):
            raise _conflict()
        if operation == "claim":
            return self._claim(row)
        if operation == "report":
            row = self._report(row, request)
            return {**envelope, "revision": row["revision"]}
        p = row["payload"]
        result = None if p["phase"] == "collect" else _preview(row)
        template = self._templates.get(kind)
        matches_template = p.get("template_sha256") == (template.digest if template else None)
        if operation in ("task_export", "confirm"):
            if not result or (result["issues"] and not (operation == "confirm" and p["pending"])):
                raise PreviewError("PREVIEW_BLOCKED", message="商品尚未全部核对，请先处理待核对项。")
            if request["preview_sha256"] != result["preview_sha256"]:
                raise _conflict()
            if operation == "task_export":
                return {**envelope, "filename": f"BAPE-{KINDS[kind]}-待核对.xlsx",
                        "file_base64": b64encode(result_workbook(result)).decode("ascii")}
            if self.environment != "isolated" or p["phase"] != "preview" or not self.reviewer:
                raise PreviewError("EXECUTION_DISABLED", status=403, message="当前店铺未开放执行。")
            if not matches_template:
                raise _conflict()
            p.update(phase="running", approved=result["preview_sha256"], confirmed_at=_now())
            row = self._save(row)
        message = _MESSAGES[p["phase"]]
        steps = overview(p)
        if not matches_template and p["phase"] in ("preview", "running"):
            message = "商城导入模板与原任务不一致，已暂停。请恢复原模板后重新打开此任务。"
            steps[len(p["completed"])]["status"] = "等待恢复原模板"
        elif p["phase"] == "preview" and self.environment == "readonly":
            message = "已用插件核对商品状态，其他资料来自表格。当前店铺未开放执行。"
        elif p["pending"] and p["phase"] == "preview":
            message = "只创建列出的标签，重新读取编号后需再次确认。"
        return {**envelope, **_summary(p), "task_id": row["task_id"], "revision": row["revision"],
                "codes": _expected(p) if not result else [], "preview": result, "message": message,
                "steps": steps, "pending_attributes": p["pending"], "differences": p["differences"],
                "can_execute": matches_template and p["phase"] == "preview" and self.environment == "isolated"}


def configured_tasks(core, store_id):
    if not core.startswith("https://") or not os.getenv("OPS_P3_BAPE_WORKSPACE_BEARER"):
        raise ValueError("BAPE preparation requires HTTPS Core and a dedicated task workspace")
    http = httpx.Client(base_url=core + "/api/core/v1/", timeout=15, trust_env=False)
    client = TaskWorkspaceClient(http, "P3", _APP, BAPE_BRAND,
                                 lambda: os.getenv("OPS_P3_BAPE_WORKSPACE_BEARER"))
    return CouponTasks(client, store_id)
