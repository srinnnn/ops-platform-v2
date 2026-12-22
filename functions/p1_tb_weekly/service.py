"""Scoped Core workspaces hold the week and receipts, with immutable original files."""
from datetime import datetime
from functools import partial
import json
from tempfile import TemporaryDirectory
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException
from fastapi.concurrency import run_in_threadpool
import httpx

from p1_platform.boundary import SESSION_COOKIE
from p1_platform.workspace import timed_compute
from platform_task_workspace import WorkspaceError

from .contract import PROJECT, WIDGET, check_rules, digest, encode, now, require, validate_capture, week
from .engine import DEFAULT_RULES, HEADERS, build_workbook, summarize


def public(row):
    run = row["payload"]["run"]
    return {
        "task_id": row["task_id"], "brand_id": run["brand_id"], "employee_id": row["employee_id"],
        "start": run["report_date"], "received": list(run["counts"]),
        **{field: run[field] for field in ("project", "end", "created_at", "state", "counts", "rule_version")},
    }


class Weekly:
    def __init__(self, boundary):
        self.boundary = boundary
        self.files = boundary.files
        self.ws = boundary.workspace
        self.client = self.ws.client

    async def dictionary(self, request):
        b = self.boundary
        async with httpx.AsyncClient(base_url=b.core_origin, cookies={SESSION_COOKIE: b._session(request)},
                                     transport=b._transport, trust_env=False, timeout=6) as client:
            data = await b._get(client, f"/brands/{b.brand_id}/channel-weekly-dictionary")
        require(data.get("fields") == HEADERS and data.get("version") == "2026-12-11-evidence-v3"
                and data.get("sha256") == "b212ba8a14aec861a6225216ae062d4396dc334cddeadc0fab760f3c1fa68bf8",
                "有数字段与当前周报不一致，请核对数据字典。", 409)
        return {"version": data["version"], "sha256": data["sha256"]}

    def versions(self):
        versions = [{"version": 1, "created_at": "", "rules": DEFAULT_RULES}]
        while True:
            number = len(versions) + 1
            try:
                row = self.client.get(f"tb-rules-{number}")
            except WorkspaceError as exc:
                if (exc.status_code, exc.code) == (404, "TASK_WORKSPACE_NOT_FOUND"):
                    break
                raise
            value = row["payload"]
            require(value.get("version") == number and row["summary"] == {"kind": "channel_rules", "version": number}
                    and row["request_sha256"] == digest({k: v for k, v in value.items() if k != "created_at"}),
                    "规则版本暂时无法核对。", 503)
            versions.append({"version": number, "created_at": value["created_at"],
                             "rules": check_rules(value["rules"])})
        return versions[::-1]

    def history(self, owner, key=None):
        result, cursor = [], "0"
        while cursor and len(result) < 20:
            page = self.client.list(owner, cursor, idempotency_key=key)
            for item in page["items"]:
                if item["task_id"].startswith("tb-week-"):
                    result.append(public(self.get(item["task_id"], owner)))
                    if len(result) == 20:
                        break
            cursor = page.get("next_cursor")
        return result

    def create(self, owner, key, start, catalog):
        end = week(start)
        rules = self.versions()[0]
        fingerprint = digest({"start": start, "project": PROJECT})
        run = {"job_id": "tb-week-" + uuid4().hex, "owner_id": owner, "brand_id": self.client.brand_id,
               "project": PROJECT, "report_date": start, "end": end, "created_at": now(),
               "catalog": catalog, "state": "COLLECTING", "counts": {},
               "rule_version": rules["version"], "rules": rules["rules"]}
        return public(self.ws.create(owner, key, fingerprint, run))

    def get(self, task, owner):
        require(isinstance(task, str) and task.startswith("tb-week-"), "未找到此周报。", 404)
        row = self.ws.get(task, owner)
        run = row["payload"]["run"]
        require(run["brand_id"] == self.client.brand_id and run["project"] == PROJECT,
                "未找到此周报。", 404)
        return row

    async def archive(self, request, actor, task, kind, name, content):
        with TemporaryDirectory(dir=self.boundary.state_dir) as scratch:
            path = Path(scratch) / name
            path.write_bytes(content)
            return await self.files.publish(request, actor, task, kind, path)

    async def original(self, actor, row, kind, receipt=None):
        key = "input-" + kind
        if receipt is None:
            receipt = row["payload"]["files"][key]
        raw = await self.files.read_archive_original(actor, row["task_id"], key, receipt)
        try:
            data = json.loads(raw)
        except (ValueError, RecursionError):
            raise HTTPException(503, "已收到的明细无法核实，请稍后再试。") from None
        require(isinstance(data, dict), "已收到的明细无法核实，请稍后再试。", 503)
        return validate_capture(kind, data, row["payload"]["run"])

    async def save_count(self, actor, task, kind, count):
        def save(payload):
            current = payload["run"]
            require("input-" + kind in payload["files"] and current["counts"].get(kind, count) == count,
                    "已收到的明细与本次不一致。", 409)
            current["counts"][kind] = count
            if current["state"] == "COLLECTING" and set(current["counts"]) == set(WIDGET):
                current["state"] = "READY"
        return await self.update(task, actor.employee_id, save)

    async def recover_source(self, actor, row, kind):
        run = row["payload"]["run"]
        if run["state"] != "COLLECTING" or kind in run["counts"]:
            return row
        # Core may have committed the immutable input before either workspace write.
        receipt = await self.files.recover_initial_file(
            actor, row["task_id"], "input-" + kind, {"name": kind + ".json"})
        if receipt is None:
            return row
        rows = await self.original(actor, row, kind, receipt)
        return await self.save_count(actor, row["task_id"], kind, len(rows))

    async def check_source(self, request, run, kind):
        require(kind in WIDGET and week(run["report_date"]) == run["end"])
        require(run["catalog"] == await self.dictionary(request), "数据字典已变化，请重新核对。", 409)

    async def collect(self, request, actor, row, kind):
        await self.check_source(request, row["payload"]["run"], kind)
        row = await self.recover_source(actor, row, kind)
        run = row["payload"]["run"]
        require(run["state"] == "COLLECTING" and kind not in run["counts"],
                "该明细已收到，请回到原任务查看。", 409)
        return {"task_id": row["task_id"], "brand_id": actor.brand_id, "employee_id": actor.employee_id,
                "slot": kind, "start": run["report_date"], "end": run["end"]}

    async def receive(self, request, actor, row, kind, data):
        run = row["payload"]["run"]
        task = row["task_id"]
        rows = validate_capture(kind, data, run)
        await self.check_source(request, run, kind)
        row = await self.recover_source(actor, row, kind)
        if kind in row["payload"]["run"]["counts"]:
            receipt = row["payload"]["files"]["input-" + kind]
            require(receipt["sha256"] == digest(data), "已收到的明细与本次不一致。", 409)
            return public(row)
        await self.archive(request, actor, task, "input-" + kind, kind + ".json", encode(data))
        return public(await self.save_count(actor, task, kind, len(rows)))

    async def update(self, task, owner, change):
        return await run_in_threadpool(self.ws.change, task, owner, change)

    async def finish(self, request, actor, row):
        task, owner = row["task_id"], actor.employee_id
        run = row["payload"]["run"]
        if run["state"] == "COMPLETED":
            return public(row)
        if run["state"] == "COLLECTING":
            require(run["catalog"] == await self.dictionary(request), "数据字典已变化，请重新核对。", 409)
            for kind in WIDGET:
                row = await self.recover_source(actor, row, kind)
            run = row["payload"]["run"]
        require(run["state"] == "READY" and set(run["counts"]) == set(WIDGET), "还没有收齐两张明细。", 409)
        for kind in WIDGET:
            result = "result-" + kind
            received = row["payload"]["files"]
            if result in received and kind in run.get("ms", {}):
                continue
            rows = await self.original(actor, row, kind)
            generate = partial(build_workbook, kind, rows, run["rules"], datetime.fromisoformat(run["created_at"]))
            content, ms, _ = await run_in_threadpool(timed_compute, generate)
            await self.archive(request, actor, task, result, f"TB-{run['report_date']}-{kind.upper()}.xlsx", content)

            def record(payload):
                payload["run"].setdefault("ms", {}).setdefault(kind, ms)
            await self.update(task, owner, record)

        def complete(payload):
            current = payload["run"]
            if current["state"] == "COMPLETED":
                return
            require(all("result-" + kind in payload["files"] for kind in WIDGET), "归档结果待确认。", 409)
            current.update(state="COMPLETED", compute_ms=sum(current["ms"].values()), compute_attempts=1,
                           compute_finished_at=now(), delivered_at=now())
        return public(await self.update(task, owner, complete))

    async def preview(self, actor, row, data):
        require(row["payload"]["run"]["state"] == "COMPLETED", "请先选择一份已生成的周报。")
        rules = check_rules(data["rules"])
        rows = await self.original(actor, row, "paid")
        groups = summarize("paid", rows, rules)
        preview = digest(data)
        await self.update(row["task_id"], actor.employee_id, lambda p: p["work"].update(preview=preview))
        return {"preview_id": preview, "groups": groups}

    def publish(self, row, data):
        preview = data.pop("preview_id")
        version = data["version"]
        require(type(version) is int and version >= 1 and preview == digest(data)
                and row["payload"]["work"].get("preview") == preview, "规则已更改，请重新试算。", 409)
        number = version + 1
        payload = {"version": number, "rules": check_rules(data["rules"]), "preview_id": preview,
                   "task_id": row["task_id"]}
        versions = self.versions()
        if versions[0]["version"] >= number:
            previous = self.client.get(f"tb-rules-{number}")
            require(previous["employee_id"] == row["employee_id"] and previous["request_sha256"] == digest(payload),
                    "已有新版本，请重新核对。", 409)
            return versions
        require(versions[0]["version"] == version, "请先核对当前版本。", 409)
        self.client.create(f"tb-rules-{number}", row["employee_id"], "publish-" + preview,
                           digest(payload), {**payload, "created_at": now()}, {"kind": "channel_rules", "version": number})
        return self.versions()
