"""Employee-owned brand review facades; business calculations stay in the original engines."""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from time import perf_counter
from datetime import datetime, timezone
from urllib.parse import urlsplit, parse_qs
from uuid import uuid4

from fastapi import Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .file_archive import ArchiveFile, MAX_FILE_BYTES, archive_metadata
from .core_files import ServiceFileArchive
from . import chrome_coupon
from .pilot_state import transfer_coupon_review
from .platform import canonical, digest

PREFIX = "/api/p4/v1"
APPS = {"rapido": "p4-rapido-review", "columbia": "p4-columbia-review"}
RAPIDO = {"price": set(), "listing_before": {"rules"},
          "listing_after": set(), "coupon": set()}
COLUMBIA = {"fixed-price": {"brand", "platform"}, "legacy": {"brand", "platform"},
            "fixed-price-custom": {"brand", "platform"}, "membership": {"brand", "platform", "master"},
            "direct": {"brand", "second", "platform", "master"}, "web": {"brand"}, "coupon": {"brand"}}


def reject(code, status=422):
    raise HTTPException(status, code)


def stamp():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def collector_identity_facts(task, capture):
    """Merchant-global coupon observations never certify a current shop or brand."""
    if task['tool'] != 'rapido' or task['operation'] != 'coupon' or capture is None:
        return {}
    unknown = {'identity_source': 'UNKNOWN', 'context_kind': 'UNKNOWN',
               'coupon_shop_scope': 'UNKNOWN', 'coupon_brand_scope': 'UNKNOWN'}
    binding = require_collector_identity_binding(task)
    subject = binding['merchant_subject']
    observed = capture.get('platform_identity')
    fields = {'version', 'context_kind', 'source_url', 'subject_selector', 'subject_count', 'subject',
              'coupon_ids', 'expected_shop', 'coupon_shop_scope', 'coupon_brand_scope'}
    if not isinstance(observed, dict) or set(observed) != fields:
        reject('COLLECTOR_IDENTITY_REQUIRED')
    try:
        source = urlsplit(observed['source_url']) if isinstance(observed.get('source_url'), str) else None
    except ValueError:
        source = None
    ids = observed.get('coupon_ids')
    expected_shop = binding['expected_shop']
    if (type(observed.get('version')) is not int or observed['version'] != 1
            or observed.get('context_kind') != 'MERCHANT_GLOBAL'
            or source is None or source.scheme != 'https' or source.netloc != 'innoadmin.innourl.cn'
            or source.path != '/inno/bonus.php' or source.fragment
            or observed.get('subject_selector') != '.login_brand'
            or type(observed.get('subject_count')) is not int or observed['subject_count'] != 1
            or observed.get('subject') != subject or observed.get('expected_shop') != expected_shop
            or not isinstance(ids, list) or any(not isinstance(value, str) for value in ids)
            or len(ids) != len(set(ids)) or set(ids) != set(task['parameters']['coupon_ids'])
            or observed.get('coupon_shop_scope') != 'UNKNOWN' or observed.get('coupon_brand_scope') != 'UNKNOWN'):
        reject('COLLECTOR_IDENTITY_MISMATCH', 409)
    return {**unknown, 'identity_source': 'COLLECTOR_OBSERVED', 'context_kind': 'MERCHANT_GLOBAL'}


def configured_collector_identity(scope, shop):
    subject, external = scope.get('merchant_subject'), scope.get('external_shop')
    if (not isinstance(subject, str) or not subject.strip() or not isinstance(external, dict)
            or set(external) != {'code', 'native_id', 'name'}
            or any(not isinstance(v, str) or not v.strip() for v in external.values())):
        reject('COLLECTOR_IDENTITY_NOT_CONFIGURED', 503)
    return {'merchant_subject': subject, 'expected_shop': {'internal_scope': shop, **external}}


def require_collector_identity_binding(task, frozen=None):
    binding = task.get('collector_identity_config')
    if (not isinstance(binding, dict) or set(binding) != {'merchant_subject', 'expected_shop'}
            or not isinstance(binding.get('expected_shop'), dict)
            or set(binding['expected_shop']) != {'internal_scope', 'code', 'native_id', 'name'}
            or binding['expected_shop']['internal_scope'] != task['shop_id']):
        reject('COLLECTOR_IDENTITY_NOT_CONFIGURED', 503)
    configured = configured_collector_identity({'merchant_subject': binding['merchant_subject'],
        'external_shop': {k: v for k, v in binding['expected_shop'].items() if k != 'internal_scope'}}, task['shop_id'])
    if frozen is not None and frozen.get('collector_identity_config') != configured:
        reject('COLLECTOR_IDENTITY_BINDING_MISMATCH', 409)
    return configured


def review_fact(task, result):
    return {"producer": "FUNCTIONS", "complete": result["complete"], "outcome": result["outcome"],
            "result_sha256": digest(result), "standard_sha256": task["standard_sha256"],
            "capture_sha256": task["capture_sha256"]}


def engine(name, *args):
    # Lazy import keeps existing ANF/BAPE deployments independent of brand engines.
    try:
        from . import brand_engines
        return getattr(brand_engines, name)(*args)
    except ImportError:
        reject("BRAND_ENGINE_UNAVAILABLE", 503)
    except ValueError:
        reject("REVIEW_NOT_CONFIRMED")


def encoded_files(values):
    if not isinstance(values, dict) or len(values) > 8:
        reject("INVALID_REVIEW_FILES")
    files = {}
    total = 0
    for role, entry in values.items():
        if not re.fullmatch(r"[a-z_]{1,32}", role) or not isinstance(entry, dict) or set(entry) != {"name", "base64"}:
            reject("INVALID_REVIEW_FILE")
        name, data = entry["name"], entry["base64"]
        if (not isinstance(name, str) or not 1 <= len(name) <= 180 or any(c in name for c in "/\\")
                or any(ord(c) < 32 for c in name) or not name.lower().endswith((".xlsx", ".xls"))
                or not isinstance(data, str) or len(data) > MAX_FILE_BYTES * 4 // 3 + 4):
            reject("INVALID_REVIEW_FILE")
        try:
            content = base64.b64decode(data, validate=True)
        except (ValueError, binascii.Error):
            reject("INVALID_REVIEW_FILE")
        total += len(content)
        if not content or total > MAX_FILE_BYTES:
            reject("FILE_SIZE_LIMIT", 413)
        if name.lower().endswith(".xlsx"):
            from .bape_routes import inspect_source_bytes
            inspect_source_bytes(content).close()
        files[role] = content
    return files


def standard(tool, body):
    if not isinstance(body, dict):
        reject("INVALID_STANDARD")
    if tool == "rapido":
        if set(body) - {"operation", "files", "coupon_ids", "size_mode", "mapping"}:
            reject("INVALID_STANDARD")
        operation = body.get("operation")
        values = body.get("files", {})
        parameters = {k: v for k, v in body.items() if k not in ("operation", "files")}
        required = RAPIDO.get(operation) if isinstance(operation, str) else None
    else:
        operation = body.get("operation", body.get("mode"))
        values = body.get("files", {})
        if not isinstance(values, dict):
            reject("INVALID_REVIEW_FILES")
        values = dict(values)
        for key, value in body.items():
            if key.endswith("_xlsx"):
                role = key[:-5]
                if role in values:
                    reject("DUPLICATE_REVIEW_FILE")
                values[role] = {"name": role + ".xlsx", "base64": value}
        parameters = {k: v for k, v in body.items()
                      if k not in ("operation", "files", "preview_sha256", "selection_confirmed") and not k.endswith("_xlsx")}
        parameters["mode"] = operation
        for old, new in {"brand_sheet": "source1_sheet", "brand_price_column": "source1_price_column", "second_sheet": "source2_sheet"}.items() if operation == "direct" else {}.items():
            if old in parameters:
                parameters[new] = parameters.pop(old)
        if operation == "membership" and "brand_sheet" in parameters:
            parameters["sheet"] = parameters.pop("brand_sheet")
        if operation == "fixed-price-custom":
            for old, new in (("brand_price_column", "brand_column"), ("platform_price_column", "platform_column")):
                if old in parameters:
                    parameters[new] = parameters.pop(old)
        required = COLUMBIA.get(operation) if isinstance(operation, str) else None
    if required is None:
        reject("UNSUPPORTED_REVIEW_OPERATION")
    if not isinstance(operation, str):
        reject("UNSUPPORTED_REVIEW_OPERATION")
    files = encoded_files(values)
    allowed = ({"price", "time"} if operation == "price" else required | {"original"} if operation == "listing_before" else {"price", "listing", "commission", "follow"} if operation == "listing_after" else required) if tool == "rapido" else required
    if tool == "rapido" and operation == "price" and not set(files) & {"price", "time"}:
        reject("REQUIRED_REVIEW_FILES")
    if tool == "rapido" and operation == "listing_after" and not files:
        reject("REQUIRED_REVIEW_FILES")
    if not required.issubset(files) or not set(files).issubset(allowed):
        reject("REQUIRED_REVIEW_FILES")
    if operation == "coupon" and tool == "rapido":
        ids = parameters.get("coupon_ids")
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 500 or len(set(str(v) for v in ids)) != len(ids)
                or any(not isinstance(v, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", v) for v in ids)):
            reject("INVALID_COUPON_IDS")
    if tool == "rapido" and parameters.get("size_mode") not in (None, "old", "new"):
        reject("INVALID_SIZE_MODE")
    if tool == "rapido" and "mapping" in parameters:
        mapping = parameters["mapping"]
        options = {"1": ("跟随规则", "允许", "可使用"), "0": ("", "不允许", "不可用", "不使用")}
        if (operation != "listing_after" or not isinstance(mapping, dict) or set(mapping) - options.keys()
                or any(not isinstance(value, str) or value not in options[key] for key, value in mapping.items())):
            reject("INVALID_FOLLOW_MAPPING")
        # The original page omits an unconfirmed zero selection from engine input.
        parameters["mapping"] = {key: value for key, value in mapping.items() if value != ""}
    if tool == "columbia" and operation == "web":
        if type(parameters.get("year")) is not int or not 2000 <= parameters["year"] <= 2100:
            reject("EXPLICIT_SCHEDULE_YEAR_REQUIRED")
    frozen = {"operation": operation, "files": values, "parameters": parameters}
    if len(canonical(frozen)) > MAX_FILE_BYTES:
        reject("FILE_SIZE_LIMIT", 413)
    return frozen, files


def preview_value(frozen, files):
    parameters = {k: v for k, v in frozen["parameters"].items() if k not in ("selection", "confirmed", "all_sizes_confirmed")}
    preview_operation = {"coupon": "coupon-preview", "membership": "membership-preview", "direct": "direct-preview", "fixed-price-custom": "fixed-price-preview"}.get(frozen["operation"], frozen["operation"])
    roles = {"membership": {"brand"}, "direct": {"brand", "second"}}.get(frozen["operation"], set(files))
    value = engine("preview_columbia", preview_operation, {k: v for k, v in files.items() if k in roles}, parameters)
    if not isinstance(value, dict):
        reject("INVALID_ENGINE_PREVIEW", 503)
    fingerprint = digest({"operation": frozen["operation"], "files": frozen["files"], "parameters": parameters, "preview": value})
    return value, fingerprint


def confirmed_standard(tool, body):
    frozen, files = standard(tool, body)
    if tool == "columbia":
        operation, parameters = frozen["operation"], frozen["parameters"]
        if operation in ("legacy", "fixed-price"):
            if parameters.get("all_sizes_confirmed") is not True and parameters.get("confirmed") is not True:
                reject("ALL_SIZES_CONFIRMATION_REQUIRED")
            parameters["confirmed"] = True
        elif operation != "web":
            value, fingerprint = preview_value(frozen, files)
            if body.get("preview_sha256") != fingerprint or not (body.get("selection_confirmed") is True or parameters.get("confirmed") is True):
                reject("PREVIEW_CONFIRMATION_REQUIRED")
            selection = parameters.get("selection", value)
            if selection != value:
                reject("PREVIEW_SELECTION_MISMATCH")
            parameters.update(selection=selection, confirmed=True)
        if operation == "web" and parameters.get("confirmed") is not True:
            reject("SCHEDULE_CONFIRMATION_REQUIRED")
    return frozen, files


def capture_request(task):
    return {"task_id": task["task_id"], "standard_sha256": task["standard_sha256"],
            "operation": task["operation"], "coupon_ids": task["parameters"].get("coupon_ids", [])}


class BrandReviews:
    def __init__(self, workspace):
        self.ws = workspace

    def owned(self, request, tid, tool):
        self.ws.require_tool(tid, tool)
        return self.ws.owned(request, tid, "execute")

    def response(self, task):
        response = {**self.ws.public(task), "coupon_ids": task["parameters"].get("coupon_ids", []),
                    "capture_request": capture_request(task)}
        if chrome_coupon.BINDING in task and response["state"] in ("COMPLETED", "INCOMPLETE"):
            response["state"] = "VALIDATING" if response["state"] == "COMPLETED" else "RUNNING"
        return response

    def stage_standard(self, request, task, frozen):
        self.ws.authority.bind(request, task)
        snapshot = self.ws.stage(task, "inputs", task["task_id"], ArchiveFile(
            "original", "frozen_plan_source", task["tool"] + "-standard.json", "application/json", canonical(frozen)))
        if snapshot["inputs"]["state"] != "VERIFIED":
            reject("STANDARD_RECEIPT_PENDING", 503)
        return self.ws.require_tool(task["task_id"])

    def create(self, request, tool, brand, shop, body, key, application=None):
        if application is not None and application != APPS[tool]:
            reject("PILOT_SCOPE_NOT_FOUND", 404)
        if not isinstance(brand, str) or not isinstance(shop, str):
            reject("INVALID_REVIEW_SCOPE")
        owner = self.ws.employee(request, brand, APPS[tool], shop, tool, "execute")
        self.ws.employee(request, brand, APPS[tool], shop, tool, "file.upload")
        if not isinstance(key, str) or not 1 <= len(key) <= 160:
            reject("IDEMPOTENCY_KEY_REQUIRED")
        frozen, files = confirmed_standard(tool, body)
        scope = self.ws.scopes[(brand, APPS[tool], shop)]
        binding = None
        if tool == 'rapido' and frozen['operation'] == 'coupon':
            binding = configured_collector_identity(scope, shop)
            frozen['collector_identity_config'] = binding
        fields = {"tool": tool, "brand_id": brand, "application_id": APPS[tool], "shop_id": shop,
                  "brand": scope["brand"], "pilot": 1, "operation": frozen["operation"],
                  "parameters": frozen["parameters"], "standard_sha256": digest(frozen),
                  "standard_files": [{'role': role, 'name': entry['name']} for role, entry in frozen['files'].items()]}
        if binding is not None:
            fields['collector_identity_config'] = binding
        task = self.ws.state.create(owner, digest([brand, APPS[tool], shop, key]), fields)
        task = self.stage_standard(request, task, frozen)
        if tool == "columbia" and frozen["operation"] not in ("web", "coupon"):
            return self.response(task)
        task = self.ws.changes(task["task_id"], {"state": "WAITING_FOR_CAPTURE"}) if not task.get("review_started") else task
        return self.response(task)

    def load(self, task):
        snapshot = self.ws.state.snapshot(task)["inputs"]
        if snapshot["state"] != "VERIFIED" or len(snapshot["files"]) != 1 or self.ws.service is None:
            reject("STANDARD_RECEIPT_REQUIRED", 409)
        item = snapshot["files"][0]
        from .core_files import file_scope
        raw = self.ws.service.read_original(file_scope(task), item["operation_id"],
                                            expected_size=item["size"], expected_sha256=task["standard_sha256"])
        if len(raw) != item["size"] or hashlib.sha256(raw).hexdigest() != task["standard_sha256"]:
            reject("STANDARD_INTEGRITY_FAILED", 503)
        try:
            frozen = json.loads(raw)
            if chrome_coupon.BINDING in task and (frozen["operation"] != "coupon" or frozen["parameters"] != task["parameters"]):
                reject("STANDARD_MISMATCH", 409)
            return frozen, encoded_files(frozen["files"])
        except (ValueError, KeyError, TypeError):
            reject("STANDARD_INTEGRITY_FAILED", 503)

    def resume(self, request, tool, tid, body):
        task = self.owned(request, tid, tool)
        self.ws.authority.bind(request, task)
        if body is not None:
            frozen, files = confirmed_standard(tool, body)
            if tool == 'rapido' and task['operation'] == 'coupon':
                frozen['collector_identity_config'] = require_collector_identity_binding(task)
            if digest(frozen) != task["standard_sha256"]:
                reject("STANDARD_MISMATCH", 409)
            task = self.stage_standard(request, task, frozen)
        else:
            frozen, files = self.load(task)
        if tool == "columbia" and task["operation"] not in ("web", "coupon"):
            return self.response(task)
        return self.response(task)

    def capture(self, request, tool, tid, body, *, device=False):
        if device:
            self.ws.require_tool(tid, tool)
            task = self.ws.leased(request, tid)
        else:
            task = self.owned(request, tid, tool)
        if tool == "columbia" and task["operation"] not in ("web", "coupon"):
            reject("COLLECTION_NOT_REQUIRED", 409)
        if not isinstance(body, dict) or body.get("task_id") != tid or body.get("standard_sha256") != task["standard_sha256"]:
            reject("CAPTURE_BINDING_MISMATCH", 409)
        if body.get("operation", task["operation"]) != task["operation"]:
            reject("CAPTURE_BINDING_MISMATCH", 409)
        if body.get("complete") is False or body.get("collection_complete") is not True or body.get("error") or body.get("failed"):
            reject("CAPTURE_INCOMPLETE")
        capture_files = encoded_files(body.get("files", {}))
        if task["operation"] == "coupon" or tool == "columbia" and task["operation"] == "web":
            if body.get("collection_complete") is not True:
                reject("CAPTURE_INCOMPLETE")
            if not isinstance(body.get("records"), list) or not body["records"] or any(not isinstance(row, dict) for row in body["records"]):
                reject("CAPTURE_EMPTY")
        else:
            role = "processed" if task["operation"] == "listing_before" else "backend"
            if set(capture_files) != {role}:
                reject("CAPTURE_FILES_REQUIRED")
        if chrome_coupon.BINDING in task:
            if not device or chrome_coupon.STOP in task:
                reject("CAPTURE_BINDING_MISMATCH", 409)
            chrome_coupon.validate_packet(task, body)
        if tool == "rapido" and task["operation"] == "coupon":
            ids = []
            for row in body["records"]:
                try:
                    ids.append(parse_qs(urlsplit(row["url"]).query)["type_id"][0])
                except (KeyError, TypeError, ValueError):
                    reject("INVALID_COUPON_CAPTURE")
            if len(ids) != len(set(ids)) or set(ids) != set(task["parameters"]["coupon_ids"]):
                reject("COUPON_CAPTURE_INCOMPLETE")
        if not device:
            self.ws.authority.bind(request, task)
        frozen, files = self.load(task)
        if set(files) & set(capture_files):
            reject("CAPTURE_ROLE_CONFLICT")
        files.update(capture_files)
        if chrome_coupon.BINDING in task:
            chrome_coupon.recheck(self.ws, request, task)
            ack = chrome_coupon.receipt(self.evaluate(task, frozen, files, body))
            return JSONResponse(ack, headers={"Cache-Control": "no-store"})
        return self.evaluate(task, frozen, files, body)

    def evaluate(self, task, frozen, files, capture):
        tid = task["task_id"]
        if task['tool'] == 'rapido' and task['operation'] == 'coupon' and capture is not None:
            require_collector_identity_binding(task, frozen)
        identity = collector_identity_facts(task, capture)
        fingerprint = digest(capture) if capture is not None else digest({"standard": task["standard_sha256"]})
        claimed = False
        def claim(current):
            nonlocal claimed
            claimed = False
            if chrome_coupon.BINDING in task:
                if chrome_coupon.STOP in current or current.get("review_started") and current.get(chrome_coupon.BINDING) != task[chrome_coupon.BINDING]:
                    reject("CAPTURE_BINDING_MISMATCH", 409)
                current.update({chrome_coupon.BINDING: task[chrome_coupon.BINDING], "execution_id": task["execution_id"]})
            if current.get("capture_sha256") not in (None, fingerprint):
                reject("CAPTURE_CONFLICT", 409)
            if current.get("review_started"):
                return
            collection = {"state": "NOT_REQUIRED", "complete": None, "recordCount": None, "fileCount": None}
            if capture is not None:
                collection = {"state": "COMPLETE", "complete": True,
                              "recordCount": len(capture["records"]) if isinstance(capture.get("records"), list) else None,
                              "fileCount": len(capture.get("files", {}))}
                collection.update(identity)
            current.update(capture_sha256=fingerprint, review_started=True, state="UNKNOWN",
                           review_outcome="UNKNOWN", collection=collection)
            claimed = True
        task = self.ws.state.mutate(tid, claim)
        if claimed:
            started = perf_counter()
            try:
                raw = engine("review_" + task["tool"], task["operation"], files, frozen["parameters"], capture)
                summary = engine("summarize_review", task["tool"], raw)
                outcome = summary.get("outcome") if isinstance(summary, dict) else summary
                if isinstance(summary, dict) and summary.get("complete") is not True:
                    outcome = "UNKNOWN"
                if not isinstance(raw, dict) or outcome not in ("PASS", "FAIL", "UNKNOWN"):
                    reject("INVALID_ENGINE_RESULT", 503)
                result = {**raw, "outcome": outcome, "complete": outcome != "UNKNOWN"}
                output = canonical({"task_id": tid, "standard_sha256": task["standard_sha256"],
                                    "capture_sha256": fingerprint, "capture": capture, "result": result})
                if len(output) > MAX_FILE_BYTES:
                    reject("FILE_SIZE_LIMIT", 413)
                fields = {"result": result, "review_outcome": outcome, "state": "ARCHIVE_PENDING",
                          "review_result": review_fact(task, result), "executionFinishedAt": stamp(),
                          "timing": {"executionMs": round((perf_counter() - started) * 1000), "deliveryMs": None}}
                if task["tool"] == "rapido" and task["operation"] == "coupon":
                    fields.update(coupon_checks={str(row["key"]): row.get("status", "pending") for row in raw.get("records", [])}, coupon_capture=capture, coupon_review_revision=0)
                task = self.ws.changes(tid, fields, immutable=["result"])
            except (ValueError, KeyError, TypeError) as exc:
                # A started calculation is never automatically replayed after an unknown outcome.
                raise HTTPException(422, "REVIEW_NOT_CONFIRMED") from exc
        if not task.get("result"):
            return self.response(task)
        return self.archive_capture(task, capture)

    def archive_capture(self, task, capture):
        tid, fingerprint = task["task_id"], task["capture_sha256"]
        output = canonical({"task_id": tid, "standard_sha256": task["standard_sha256"],
                            "capture_sha256": fingerprint, "capture": capture, "result": task["result"]})
        started = perf_counter()
        snapshot = self.ws.stage(task, "output", fingerprint, ArchiveFile(
            "result", "audit_package", task["tool"] + "-review.json", "application/json", output))
        if snapshot["output"]["state"] == "VERIFIED" and not task.get("deliveryFinishedAt"):
            self.ws.changes(tid, {"deliveryFinishedAt": stamp(), "timing": {
                **task.get("timing", {}), "deliveryMs": round((perf_counter() - started) * 1000)}})
        return self.response(self.ws.require_tool(tid))

    def finish_coupon_review(self, task):
        started = perf_counter()
        pending = task['coupon_review_pending']
        output = canonical({'task_id': task['task_id'], 'standard_sha256': task['standard_sha256'],
                            'capture_sha256': task['capture_sha256'], 'capture': task['coupon_capture'],
                            'result': pending['result'], 'coupon_review_revision': pending['revision'],
                            'coupon_reviews': pending['reviews']})
        task = transfer_coupon_review(self.ws.state, task, ServiceFileArchive(self.ws.service), output)
        if task.get('coupon_review_pending', {}).get('archive', {}).get('state') not in (None, 'VERIFIED'):
            reject('COUPON_REVIEW_ARCHIVE_PENDING', 503)
        def commit(current):
            saved = current.get('coupon_review_pending')
            if saved is None:
                if current.get('coupon_review_revision') != pending['revision']:
                    reject('COUPON_REVIEW_REVISION_CONFLICT', 409)
                return
            if saved['request_sha256'] != pending['request_sha256'] or saved['archive']['state'] != 'VERIFIED':
                reject('COUPON_REVIEW_ARCHIVE_PENDING', 409)
            result = saved['result']
            current.setdefault('coupon_review_archives', []).append({**saved['archive'], 'revision': saved['revision']})
            current.update(coupon_reviews=saved['reviews'], coupon_review_revision=saved['revision'],
                           coupon_review_result=result, review_outcome=result['outcome'],
                           review_result=review_fact(current, result),
                           coupon_checks={str(row['key']): row.get('status', 'pending') for row in result['records']},
                           deliveryFinishedAt=stamp(), timing={**current.get('timing', {}),
                                                               'deliveryMs': round((perf_counter() - started) * 1000)})
            del current['coupon_review_pending']
        return self.response(self.ws.state.mutate(task['task_id'], commit))


def install_brand_routes(app):
    reviews = BrandReviews(app.state.pilot)
    app.state.brand_reviews = reviews
    from .brand_issue_handling import install_issue_handling
    install_issue_handling(app, reviews)
    from .brand_generation import install_generation_routes
    install_generation_routes(app)

    @app.post(PREFIX + "/{tool}/tasks/{tid}/dispatch")
    def collector_dispatch(request: Request, tool: str, tid: str):
        if tool not in APPS:
            reject("TASK_NOT_FOUND", 404)
        task = reviews.owned(request, tid, tool)
        if tool == "columbia" and task["operation"] not in ("web", "coupon"):
            reject("COLLECTION_NOT_REQUIRED", 409)
        if task.get("review_started"):
            reject("REVIEW_ALREADY_STARTED", 409)
        reviews.ws.dispatch(request, tid)
        return reviews.response(reviews.ws.require_tool(tid, tool))

    @app.get(PREFIX + "/{tool}/tasks/{tid}/collector-context")
    def collector_context(request: Request, tool: str, tid: str):
        if tool not in APPS:
            reject("TASK_NOT_FOUND", 404)
        reviews.ws.require_tool(tid, tool)
        task = reviews.ws.leased(request, tid)
        binding = require_collector_identity_binding(task) if tool == 'rapido' and task['operation'] == 'coupon' else None
        frozen, files = reviews.load(task)
        if binding is not None:
            require_collector_identity_binding(task, frozen)
        if chrome_coupon.BINDING in task:
            context = {**chrome_coupon.receipt(task), **capture_request(task), "collector_identity": binding,
                       "coupon_state": {"capture_sha256": task.get("capture_sha256")}}
            return JSONResponse(context, headers={"Cache-Control": "no-store"})
        return {**capture_request(task), "tool": tool, "execution_id": task["execution_id"],
                "brand_id": task["brand_id"], "application_id": task["application_id"],
                "shop_id": task["shop_id"], "employee_id": task["employee_id"],
                "collector_identity": binding,
                "coupon_state": {"revision": task.get("coupon_review_revision", 0),
                                 "capture_sha256": task.get("capture_sha256"),
                                 "rules": task.get("result", {}).get("rules"),
                                 "records": task.get("result", {}).get("records", []),
                                 "timeReview": task.get("coupon_review_result", task.get("result", {})).get("timeReview"),
                                 "reviews": task.get("coupon_reviews", {})} if tool == "rapido" and task["operation"] == "coupon" else None,
                "standard_files": [{"role": role, "name": frozen["files"][role]["name"],
                                    "sha256": hashlib.sha256(content).hexdigest(), "size": len(content)}
                                   for role, content in files.items()]}

    @app.post(PREFIX + "/{tool}/tasks/{tid}/collector-captures")
    def collector_capture(request: Request, tool: str, tid: str, body: dict):
        if tool not in APPS:
            reject("TASK_NOT_FOUND", 404)
        return reviews.capture(request, tool, tid, body, device=True)

    @app.middleware("http")
    async def bounded_brand_body(request, call_next):
        if request.url.path.startswith((PREFIX + "/rapido/", PREFIX + "/columbia/")) and request.method == "POST":
            limit = 16 * 1024**2 if request.url.path == PREFIX + "/rapido/promotion-reader/complete" else MAX_FILE_BYTES
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > limit:
                    return JSONResponse({"detail": "FILE_SIZE_LIMIT"}, status_code=413)
                raw.extend(chunk)
            if raw:
                from .stop_proof import strict_json
                try:
                    strict_json(raw)
                except (ValueError, RecursionError):
                    return JSONResponse({"detail": "INVALID_REVIEW_JSON"}, status_code=422)
            request._body = bytes(raw)
        return await call_next(request)

    @app.post(PREFIX + "/rapido/tasks", status_code=201)
    def rapido_create(request: Request, body: dict, idempotency_key: str = Header(min_length=1, max_length=160)):
        if set(body) != {"brand_id", "application_id", "shop_id", "standard"}:
            reject("INVALID_REVIEW_REQUEST")
        return reviews.create(request, "rapido", body["brand_id"], body["shop_id"], body["standard"], idempotency_key, body["application_id"])

    @app.post(PREFIX + "/columbia/preview")
    def columbia_preview(request: Request, body: dict, brand_id: str, shop_id: str):
        reviews.ws.employee(request, brand_id, APPS["columbia"], shop_id, "columbia", "execute")
        reviews.ws.employee(request, brand_id, APPS["columbia"], shop_id, "columbia", "file.upload")
        frozen, files = standard("columbia", body)
        value, fingerprint = preview_value(frozen, files)
        return {"preview": value, "preview_sha256": fingerprint}

    @app.post(PREFIX + "/columbia/tasks", status_code=201)
    def columbia_create(request: Request, body: dict, brand_id: str, shop_id: str,
                        idempotency_key: str = Header(min_length=1, max_length=160)):
        return reviews.create(request, "columbia", brand_id, shop_id, body, idempotency_key)

    @app.post(PREFIX + "/rapido/tasks/{tid}/resume")
    def rapido_resume(request: Request, tid: str, body: dict | None = None):
        return reviews.resume(request, "rapido", tid, body)

    @app.post(PREFIX + "/columbia/tasks/{tid}/resume")
    def columbia_resume(request: Request, tid: str, body: dict | None = None):
        return reviews.resume(request, "columbia", tid, body)

    @app.post(PREFIX + "/rapido/tasks/{tid}/captures")
    def rapido_capture(request: Request, tid: str, body: dict):
        return reviews.capture(request, "rapido", tid, body)

    @app.post(PREFIX + "/columbia/tasks/{tid}/captures")
    def columbia_capture(request: Request, tid: str, body: dict):
        return reviews.capture(request, "columbia", tid, body)

    def save_coupon_reviews(task, tid, body):
        if chrome_coupon.STOP in task:
            reject("COUPON_REVIEW_CLOSED", 409)
        if task["operation"] != "coupon" or not task.get("capture_sha256") or not task.get("coupon_checks"):
            reject("COUPON_CAPTURE_REQUIRED", 409)
        if set(body) != {"standard_sha256", "capture_sha256", "expected_revision", "reviews"}:
            reject("INVALID_COUPON_REVIEW")
        if body["standard_sha256"] != task["standard_sha256"] or body["capture_sha256"] != task["capture_sha256"]:
            reject("CAPTURE_BINDING_MISMATCH", 409)
        updates = {}
        if not isinstance(body["reviews"], list) or not body["reviews"]:
            reject("INVALID_COUPON_REVIEW")
        for row in body["reviews"]:
            if (not isinstance(row, dict) or set(row) != {"coupon_id", "status", "note"}
                    or not isinstance(row["coupon_id"], str) or row["coupon_id"] not in task["coupon_checks"] or row["coupon_id"] in updates
                    or row["status"] not in ("pending", "passed", "problem")
                    or not isinstance(row["note"], str) or len(row["note"]) > 500):
                reject("INVALID_COUPON_REVIEW")
            updates[row["coupon_id"]] = {"status": row["status"], "note": row["note"]}
        revision = task.get("coupon_review_revision", 0)
        if type(body["expected_revision"]) is not int or revision != body["expected_revision"]:
            reject("COUPON_REVIEW_REVISION_CONFLICT", 409)
        request_sha = digest(body)
        pending = task.get('coupon_review_pending')
        if pending is not None:
            if pending['request_sha256'] != request_sha:
                reject('COUPON_REVIEW_ARCHIVE_PENDING', 409)
            return reviews.finish_coupon_review(task)
        # Bind human decisions to the fingerprints generated by the original tool.
        original_rows = {str(row["key"]): row for row in task["result"]["records"]}
        saved = dict(task.get("coupon_reviews", {}))
        for key, value in updates.items():
            source = original_rows[key]
            saved[key] = {**value, "data": source["data"], "rules": source["rules"]}
        parameters = {**task["parameters"], "reviews": saved}
        raw = engine("review_rapido", "coupon", {}, parameters, task["coupon_capture"])
        summary = engine("summarize_review", "rapido", raw)
        outcome = summary.get("outcome") if isinstance(summary, dict) else summary
        if isinstance(summary, dict) and summary.get("complete") is not True:
            outcome = "UNKNOWN"
        if not isinstance(raw, dict) or outcome not in ("PASS", "FAIL", "UNKNOWN"):
            reject("INVALID_ENGINE_RESULT", 503)
        result = {**raw, "outcome": outcome, "complete": outcome != "UNKNOWN"}
        output = canonical({'task_id': tid, 'standard_sha256': task['standard_sha256'],
                            'capture_sha256': task['capture_sha256'], 'capture': task['coupon_capture'],
                            'result': result, 'coupon_review_revision': revision + 1, 'coupon_reviews': saved})
        if len(output) > MAX_FILE_BYTES:
            reject('FILE_SIZE_LIMIT', 413)
        role, name, mime, size, fingerprint = archive_metadata(ArchiveFile(
            'result', 'audit_package', 'rapido-review.json', 'application/json', output))
        intent = {'request_sha256': request_sha, 'revision': revision + 1, 'reviews': saved, 'result': result,
                  'archive': {'state': 'PENDING', 'local_ref': request_sha, 'error': None,
                              'files': [{'object_id': 'result', 'role': role, 'name': name, 'mime': mime,
                                         'size': size, 'sha256': fingerprint, 'operation_id': str(uuid4()), 'file_id': None}]}}
        def record(current):
            if chrome_coupon.STOP in current:
                reject("COUPON_REVIEW_CLOSED", 409)
            if current.get("coupon_review_revision", 0) != revision:
                reject("COUPON_REVIEW_REVISION_CONFLICT", 409)
            existing = current.get('coupon_review_pending')
            if existing is not None and existing['request_sha256'] != request_sha:
                reject('COUPON_REVIEW_ARCHIVE_PENDING', 409)
            if existing is None:
                current['coupon_review_pending'] = intent
        return reviews.finish_coupon_review(reviews.ws.state.mutate(tid, record))

    @app.get(PREFIX + "/{tool}/tasks/{tid}/collector-result")
    def collector_result(request: Request, tool: str, tid: str):
        if tool not in APPS:
            reject("TASK_NOT_FOUND", 404)
        reviews.ws.require_tool(tid, tool)
        task = reviews.ws.leased(request, tid)
        if chrome_coupon.BINDING in task:
            return JSONResponse(chrome_coupon.result(reviews.ws, task), headers={"Cache-Control": "no-store"})
        return reviews.response(task)

    @app.post(PREFIX + "/rapido/tasks/{tid}/coupon-reviews")
    def coupon_reviews(request: Request, tid: str, body: dict):
        task = reviews.owned(request, tid, "rapido")
        if chrome_coupon.BINDING in task:
            for action in ("view", "file.upload"):
                reviews.ws.owned(request, tid, action)
            if task["_pilot_archive"].get("output", {}).get("state") != "VERIFIED":
                reject("COUPON_CAPTURE_ARCHIVE_PENDING", 409)
        return save_coupon_reviews(task, tid, body)

    @app.post(PREFIX + "/rapido/tasks/{tid}/collector-coupon-reviews")
    def collector_coupon_reviews(request: Request, tid: str, body: dict):
        reviews.ws.require_tool(tid, "rapido")
        task = reviews.ws.leased(request, tid)
        if chrome_coupon.BINDING in task:
            reject("COUPON_EMPLOYEE_REVIEW_REQUIRED", 403)
        return save_coupon_reviews(task, tid, body)
