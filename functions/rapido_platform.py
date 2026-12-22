"""Same-origin composition for enrolled RAPIDO P3 standards and P4 read-only comparisons."""

import json
import re

import httpx
from fastapi import HTTPException, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response

from p3.api import RAPIDO_APP, RAPIDO_BRAND, _invalid_constant, _json_object
from p3.rapido_file import StandardFileError, standard_template, valid_registration
from p3.rapido_platform import (MODE, SHOP, confirmed, confirmed_record, preview, require,
                                resolve_coverage)
from p4.web_authority import CSRF, SESSION
from platform_task_workspace import WorkspaceError
from rapido_multi_review import approved_coverage, review_capture

P3 = "/api/p3/v1/rapido/standard/"
P4 = "/api/p4/v1/rapido/"
READER = P4 + "promotion-reader/"
REVIEW = "p4-rapido-review"
APPS = {"P3": RAPIDO_APP, "P4": REVIEW}
WORKSPACE = f"service-task-workspaces/P4/{REVIEW}/{RAPIDO_BRAND}/rapido-promotions/"
RULE = re.compile("[1-9][0-9]{0,18}")
ID = re.compile("[a-f0-9]{32}")
HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
FAILURES = {
    "LOGIN": (422, "请登录商家后台并打开常规促销列表，再重新读取。"),
    "MISMATCH": (422, "商家主体、场次或读取内容与任务不符，请核对后重新读取。"),
    "INTERRUPTED": (503, "本次读取已中断，请检查插件和商家页面，再重新读取。"),
    "UNAVAILABLE": (503, "暂时无法读取，请检查插件和商家页面后重试。"),
}
CONFLICTS = {
    "REVISION_CONFLICT": "标准或活动场次已变化，请核对当前版本后重新操作。",
    "TASK_EXPIRED": "本次读取已超时，请重新发起读取。",
    "TASK_CONFLICT": "本次任务已被领取、结束或更新，请核对最新结果。",
    "ACTIVITY_REQUIRED": "当前目录中没有所选场次，请重新读取活动列表。",
}
INVALID = (TypeError, ValueError, KeyError, IndexError, AttributeError, OverflowError, RecursionError)


def error(status, code, message):
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status, headers=HEADERS)


def reply(status=200, **body):
    return JSONResponse({"mode": MODE, **body}, status_code=status, headers=HEADERS)


def checked_listing(listing):
    require(isinstance(listing, dict) and set(listing) == {"total", "pages"})
    total, pages = listing["total"], listing["pages"]
    require(type(total) is int and type(pages) is int and 0 <= total < 2**53)
    require((total == 0 and pages in (0, 1)) or 1 <= pages <= min(total, 500))
    return total


def checked_catalog(result):
    require(isinstance(result, dict) and set(result) == {"activities", "listing"})
    rows = result["activities"]
    require(isinstance(rows, list) and len(rows) <= min(500, checked_listing(result["listing"])))
    require(all(valid_registration(row) and RULE.fullmatch(row["rule_id"]) for row in rows))
    require(len({row["rule_id"] for row in rows}) == len(rows))
    return result


def catalog_view(view):
    if view["result"] is None:
        return []
    rows = checked_catalog(view["result"])["activities"]
    activities = []
    for row in rows:
        prior = view["records"].get(row["rule_id"])
        approved = approved_coverage(row)
        if prior and (prior["kind"] != row["kind"] or prior["name"] != row["name"]
                      or approved not in ("UNCONFIRMED", prior["coverage"])):
            # A reused number must not invalidate the whole directory or inherit the old approval.
            # Return only the original identity for history. Never show new dates against an old name.
            require(prior["rule_id"] == row["rule_id"])
            activities.append(history_activity(prior))
        else:
            activities.append({**row, "coverage": resolve_coverage(row, approved, prior)})
    active = {row["rule_id"] for row in rows}
    for rule, previous in sorted(view.get("previous", {}).items()):
        if rule in active:
            continue
        prior = view["records"].get(rule) or previous
        require(prior["rule_id"] == rule)
        activities.append(history_activity(prior))
    return activities


def history_activity(prior):
    return {key: prior[key] for key in ("name", "kind", "rule_id")} | {
        "coverage": prior.get("coverage", "UNCONFIRMED"),
        "starts_at": prior["starts_at"][:19].replace("T", " "),
        "ends_at": prior["ends_at"][:19].replace("T", " "), "history_only": True}


def employee_session(authority, request):
    if len(request.headers.getlist("origin")) != 1 or len(request.headers.getlist("x-csrf-token")) != 1:
        raise HTTPException(403, "CSRF_REJECTED")
    names = [pair.strip().partition("=")[0] for value in request.headers.getlist("cookie") for pair in value.split(";")]
    if names.count(SESSION) != 1 or names.count(CSRF) != 1:
        raise HTTPException(401, "UNAUTHENTICATED")
    return authority.session(request)


class Promotions:
    def __init__(self, client, workspace):
        self.session = client
        self.workspace = workspace
        self.employee = client.get("me").raise_for_status().json()["employee_id"]
        if not isinstance(self.employee, str) or not self.employee:
            raise HTTPException(401, "UNAUTHENTICATED")

    def access(self, module, execute=False):
        scope = {"brand_id": RAPIDO_BRAND, "application_id": APPS[module], "module_id": module}
        grants = self.session.get("me/permissions", params=scope).raise_for_status().json()
        actions = {row.get("action") for row in grants.get("permissions", [])
                   if row.get("module_id") == module and row.get("application_id") == APPS[module]}
        if (grants.get("employee_id") != self.employee or grants.get("brand_id") != RAPIDO_BRAND
                or "view" not in actions or (execute and "execute" not in actions)):
            raise HTTPException(403, "PERMISSION_DENIED")

    def core(self, op, **fields):
        return self.workspace._request_at("POST", WORKSPACE + op, (200,),
                                          json={"employee_id": self.employee, **fields})

    def handle(self, path, rule, body):
        if path.startswith(READER):
            require(rule is None)
            return self.reader(path.removeprefix(READER), body)
        module = "P3" if path.startswith(P3) else "P4"
        action = path.rsplit("/", 1)[1]
        self.access(module, action in ("manual", "preview", "confirm", "promotion-observation")
                    or action == "activities" and body == {})
        if action == "activities":
            require(rule is None)
            if set(body) == {"stored"} and body["stored"] is True:
                return reply(activities=catalog_view(self.core("stored", module=module)))
            require(body == {})
            return reply(202, task_id=self.core("catalog", module=module)["task_id"])
        require(rule and RULE.fullmatch(rule))
        if module == "P4":
            require(body == {})
            if action == "promotion-history":
                return reply(reports=self.core("reports", rule_id=rule)["reports"])
            return reply(202, task_id=self.core("capture", rule_id=rule)["task_id"])
        return self.standard(action, rule, body)

    def standard(self, action, rule, body):
        def read(snapshot):
            return confirmed(self.employee, rule, snapshot)

        if action == "history":
            require(body == {})
            return reply(records=[confirmed_record(self.employee, rule, item)
                                  for item in self.core("history", rule_id=rule)["items"]])
        if action in ("current", "confirm"):
            if action == "confirm":
                require(set(body) == {"version", "standard_sha256"} and
                        re.fullmatch("[a-f0-9]{64}", body["standard_sha256"]))
            else:
                require(set(body) <= {"version"})
            if "version" in body:
                require(type(body["version"]) is int and 0 < body["version"] < 2**53)
            snapshot = self.core(action, rule_id=rule, **body)["current"]
            if snapshot is None and action == "current" and not body:
                return reply(record=None)
            read(snapshot)
            require(all(snapshot[k] == v for k, v in body.items()))
            return reply(record=confirmed_record(self.employee, rule, snapshot))

        opened = self.core("template" if action == "template" else "open", rule_id=rule)
        prior = read(opened["current"])
        scope = opened["scope"]
        require(scope["rule_id"] == rule and valid_registration(scope))
        approved = approved_coverage(scope)
        if action == "template":
            require(body == {})
            coverage = resolve_coverage(scope, approved, prior)
            return Response(standard_template(scope, sample=False, coverage=coverage),
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            headers={**HEADERS, "Content-Disposition": f'attachment; filename="rapido-{rule}.xlsx"'})
        draft = preview(self.employee, scope, approved, prior, body, manual=action == "manual")
        record = draft["record"]
        stored = self.core("preview", rule_id=rule, ticket=opened["ticket"],
                           standard_sha256=record["standard_sha256"], payload=draft)
        require(stored["version"] == record["version"])
        return reply(record=record)

    def reader(self, action, body):
        fields = {"task_id"}
        if action in ("complete", "fail"):
            fields.update(("claim_id", "result" if action == "complete" else "reason"))
        require(set(body) == fields and ID.fullmatch(body["task_id"]))
        ref = {"task_id": body["task_id"]}
        if "claim_id" in fields:
            require(ID.fullmatch(body["claim_id"]))
            ref["claim_id"] = body["claim_id"]
        view = self.core("task", **ref)
        task = view["task"]
        require(task["task_id"] == body["task_id"] and task["action"] in ("catalog", "capture"))
        self.access(task["module"], task["state"] != "COMPLETE")
        if action == "status":
            if task["state"] == "FAILED":
                reason = task["reason"]
                status, message = FAILURES[reason]
                return error(status, reason, message)
            if task["state"] != "COMPLETE":
                return reply(202, **ref, claimed=task["state"] == "CLAIMED")
            if task["action"] == "catalog":
                return reply(**ref, activities=catalog_view(view["catalog"]))
            report = view["result"]
            require(report["task_id"] == ref["task_id"] and report["rule_id"] == task["rule_id"])
            return reply(**report)
        if action == "claim":
            claimed = self.core("claim", **ref)["task"]
            return reply(**ref, employee_id=self.employee, claim_id=claimed["claim_id"],
                         action=claimed["action"], scope=claimed["scope"])
        if task["state"] != "CLAIMED" or task["claim_id"] != ref["claim_id"]:
            return error(409, "TASK_CONFLICT", CONFLICTS["TASK_CONFLICT"])
        if action == "fail":
            require(body["reason"] in FAILURES)
            self.core("fail", **ref, reason=body["reason"])
        else:
            try:
                result = self.validate_result(view, body["result"])
            except INVALID:
                self.core("fail", **ref, reason="MISMATCH")
                return error(422, "MISMATCH", FAILURES["MISMATCH"][1])
            self.core("complete", **ref, payload=result)
        return reply(task_id=task["task_id"])

    def validate_result(self, view, body):
        task = view["task"]
        if task["action"] == "catalog":
            return checked_catalog(body)
        require(checked_listing(body["listing"]) > 0 and valid_registration(body["scope"]))
        scope = task["scope"]
        prior = confirmed(self.employee, task["rule_id"], view["standard"])
        require((prior["version"] if prior else 0) == task["version"])
        coverage = resolve_coverage(scope, approved_coverage(scope), prior)
        # Only persist the validated projection, never browser HTML, controls, raw evidence or credentials.
        report = review_capture(MODE, scope, coverage, prior, body)
        if prior:
            report["comparison"]["record"]["confirmed_by"] = self.employee
        return {**report, "task_id": task["task_id"]}


def install_promotions(app, workspace, clients, read_body):
    registration = workspace.scopes.get((RAPIDO_BRAND, REVIEW, SHOP))
    if not registration or registration["tool"] != "rapido" or registration["brand"] != "RAPIDO":
        return
    transport = clients[RAPIDO_BRAND, REVIEW]

    def process(request, path, raw):
        with employee_session(workspace.authority, request) as client:
            handler = Promotions(client, transport)
            # A second tab can replace the session while a form is still visible.
            # Reader calls already require a task bound to the current employee.
            if not path.startswith(READER) and request.headers.getlist("x-rapido-employee") != [handler.employee]:
                raise HTTPException(403, "EMPLOYEE_CHANGED")
            require(not request.url.query and len(request.headers.getlist("x-rapido-activity")) <= 1)
            media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
            if path == P3 + "preview":
                require(media_type == "application/octet-stream")
                body = raw
            else:
                require(media_type == "application/json")
                body = json.loads(raw.decode("utf-8"), object_pairs_hook=_json_object, parse_constant=_invalid_constant)
                require(isinstance(body, dict))
                # Reject lone surrogates and non-finite numbers before any business or storage call.
                json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
            return handler.handle(path, request.headers.get("x-rapido-activity"), body)

    async def endpoint(request: Request):
        path = request.scope["route"].path
        limit = 16 * 1024 * 1024 if path == READER + "complete" else 2 * 1024 * 1024
        try:
            raw = await read_body(request, limit)
            return await run_in_threadpool(process, request, path, raw)
        except StandardFileError as exc:
            return error(422, "INVALID_FILE", str(exc))
        except INVALID:
            return error(422, "INVALID_PROMOTION", "场次或标准内容无效，请核对活动编号、品牌、档期、优惠档位及货号。")
        except (WorkspaceError, httpx.HTTPError, HTTPException) as exc:
            status = (exc.response.status_code if isinstance(exc, httpx.HTTPStatusError)
                      else getattr(exc, "status_code", 503))
            if status == 409:
                code = getattr(exc, "code", "")
                if code not in CONFLICTS:
                    code = "TASK_CONFLICT"
                return error(status, code, CONFLICTS[code])
            if status in (401, 403, 404):
                return error(status, "ACCESS_DENIED", "无法访问本场记录，请核对登录身份、品牌和应用权限。")
            if status in (413, 422):
                return error(status, "INVALID_REQUEST", "读取内容为空、过大或格式不符，请检查后重试。")
            return error(503, "UNAVAILABLE", "暂时无法核实结果，请稍后查看原记录。")

    for prefix, actions in (
        (P3, ("activities", "current", "template", "manual", "preview", "confirm", "history")),
        (P4, ("activities", "promotion-observation", "promotion-history")),
        (READER, ("claim", "complete", "fail", "status")),
    ):
        for action in actions:
            app.add_api_route(prefix + action, endpoint, methods=["POST"])
