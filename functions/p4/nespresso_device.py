"""Task-bound Taobao Live collector. No standard, mapping, price comparison or report on this device."""
from base64 import b64decode, b64encode
from collections import defaultdict
from time import monotonic, sleep

import httpx
import re

from .collector_stop_receipts import NESPRESSO_APP, nespresso_scope
from .core_files import _id, _json, canonical, digest
from .stop_proof import strict_json
from .rituals_device import LeasedCapture
from .web_device_worker import ExecutionReconciliationRequired, Worker, portable_stop_context

STATUSES = ("草稿", "待审核", "审核中", "审核通过（初审通过）", "排期待确认",
            "已排期待发布（终审通过）", "异常", "已发布设定", "活动中")
FIELDS = {"shop_id", "start_date", "end_date", "statuses"}
ENTRY = {"productId", "marketingId", "status", "activity"}
RECORD = ENTRY | {"skuId", "spec", "price", "time", "singleSku"}


def check_scope(value, assignment):
    brand, shop, tool = nespresso_scope()
    expected = dict(task_id=assignment["task_id"], execution_id=assignment["execution_id"],
                    brand_id=brand, application_id=NESPRESSO_APP, shop_id=shop,
                    tool=tool, operation="price_review")
    if not isinstance(value, dict) or any(value.get(k) != v for k, v in expected.items()):
        raise ValueError("NESPRESSO_SCOPE_MISMATCH")


def validate_capture(facts, plan):
    if (not isinstance(facts, dict) or facts.keys() != FIELDS | {
            "shop_after", "channel", "completedStatuses", "records", "commission", "scanSummary", "coverage"}
            or any(facts[k] != plan[k] for k in FIELDS)
            or facts["channel"] != "淘宝直播" or facts["shop_after"] != plan["shop_id"]
            or facts["completedStatuses"] != plan["statuses"]
            or not isinstance(facts["records"], list) or not isinstance(facts["commission"], list)
            or not isinstance(facts["coverage"], list) or not isinstance(facts["scanSummary"], dict)
            or set(facts["scanSummary"]) != set(plan["statuses"])):
        raise ValueError("NESPRESSO_CAPTURE_MISMATCH")
    products = {}
    by_product = defaultdict(list)
    for group, fields in (("records", RECORD), ("commission", ENTRY)):
        for row in facts[group]:
            if (not isinstance(row, dict) or row.keys() != fields
                    or not all(isinstance(row[k], str) and 0 < len(row[k].strip()) <= 1000 for k in ENTRY)
                    or not all(re.fullmatch("[0-9]{1,30}", row[k]) for k in ("marketingId", "productId"))
                    or row["status"] not in plan["statuses"]):
                raise ValueError("NESPRESSO_UNEXPECTED_FIELD")
            if group == "records" and (
                    not all(isinstance(row[k], str) and len(row[k]) <= 1000 for k in ("time", "spec", "skuId"))
                    or not row["spec"].strip() or type(row["singleSku"]) is not bool
                    or type(row["price"]) not in (str, float, int, type(None))):
                raise ValueError("NESPRESSO_INVALID_RECORD")
            key = row["marketingId"], row["productId"]
            value = group, row["status"], row["activity"]
            if products.setdefault(key, value) != value:
                raise ValueError("NESPRESSO_PRODUCT_SCOPE_CHANGED")
            if group == "records":
                by_product[key].append(row)
    for item in facts["coverage"]:
        if not isinstance(item, dict) or item.keys() != {"productId", "marketingId", "expectedCount", "expectedIds"}:
            raise ValueError("NESPRESSO_INCOMPLETE_SPECS")
        rows = by_product.pop((item["marketingId"], item["productId"]), None)
        count, ids = item["expectedCount"], item["expectedIds"]
        if (not rows or type(count) is not int or len(rows) != count
                or not isinstance(ids, list) or not all(isinstance(k, str) and k.strip() for k in ids)
                or len({r["skuId"] or r["spec"].strip() for r in rows}) != count
                or any(r["singleSku"] and (count != 1 or r["skuId"]) for r in rows)
                or ids and (len(ids) != count or set(ids) != {r["skuId"] for r in rows})):
            raise ValueError("NESPRESSO_INCOMPLETE_SPECS")
    if by_product:
        raise ValueError("NESPRESSO_INCOMPLETE_SPECS")
    for status, pages in facts["scanSummary"].items():
        if (not isinstance(pages, dict) or not pages
                or set(pages) != {str(i + 1) for i in range(len(pages))}
                or any(type(v) is not int or v < 0 for v in pages.values())
                or sum(pages.values()) != sum(v[1] == status for v in products.values())):
            raise ValueError("NESPRESSO_INCOMPLETE_SCAN")


class NespressoDevice(LeasedCapture):
    check_scope = staticmethod(check_scope)

    def __init__(self, remote, assignment, *, verify_lease):
        brand, shop, _ = nespresso_scope()
        self.tid = _id(assignment["task_id"])
        self.eid = _id(assignment["execution_id"])
        if (not re.fullmatch("[a-f0-9]{32}", self.tid) or assignment.get("payload_ref") != self.tid
                or assignment.get("execution_target") != "EMPLOYEE_AGENT"
                or assignment.get("shop_id", shop) != shop
                or (assignment.get("brand_id"), assignment.get("application_id")) != (brand, NESPRESSO_APP)):
            raise ValueError("NESPRESSO_ASSIGNMENT_MISMATCH")
        self.remote, self.verify_lease, self.assignment = remote, verify_lease, assignment
        self.path = "/api/p4/v1/nespresso/tasks/" + self.tid
        self.headers = Worker.lease_headers(assignment)
        self.input = self.receipt = None
        self.stage = "READY"
        self.packet = None
        self.retry_sent = False

    def context(self):
        self.verify_lease()
        task = _json(self.remote.get(self.path + "/input", headers=self.headers))
        check_scope(task, self.assignment)
        portable_stop_context(self.remote, self.assignment, task)
        statuses = task["statuses"]
        if (not isinstance(statuses, list) or not statuses or not set(statuses) <= set(STATUSES)
                or len(set(statuses)) != len(statuses)
                or not re.fullmatch("[a-f0-9]{64}", task["standard_sha256"])):
            raise ValueError("NESPRESSO_INVALID_PLAN")
        self.input = task
        return {k: task[k] for k in FIELDS}

    def prepare(self, facts, crypt):
        validate_capture(facts, self.input)
        packet = dict(task_id=self.tid, execution_id=self.eid, standard_sha256=self.input["standard_sha256"],
                      plan_sha256=self.input["plan_sha256"], captures=facts)
        data = canonical(packet)
        if len(data) > 10 * 1024**2:
            raise ValueError("NESPRESSO_CAPTURE_TOO_LARGE")
        # CurrentUser DPAPI has a 64 KiB per-call ceiling including encryption overhead.
        # The shutdown signature authenticates the ordered sequence and assignment together.
        self.encrypted = [b64encode(crypt(data[i:i+49152])).decode("ascii") for i in range(0, len(data), 49152)]
        self.capture_sha = digest(facts)
        self.packet = strict_json(data)
        self.stage = "AWAIT_RECEIPT"

    def snapshot(self):
        if self.stage == "BEFORE_CAPTURE":
            return {"stage": self.stage}
        return {**super().snapshot(), "encrypted": self.encrypted}

    def resume_packet(self, snapshot, crypt):
        super().restore(snapshot)
        self.encrypted = snapshot["encrypted"]
        data = b"".join(crypt(b64decode(part, validate=True), decrypt=True) for part in self.encrypted)
        packet = strict_json(data)
        if (packet["task_id"] != self.tid or packet["execution_id"] != self.eid
                or digest(packet["captures"]) != self.capture_sha
                or packet["standard_sha256"] != self.input["standard_sha256"]):
            raise ExecutionReconciliationRequired("NESPRESSO_PENDING_PACKET_CHANGED")
        self.packet = packet

    def result(self):
        try:
            return super().result()
        except httpx.HTTPStatusError as error:
            # A timeout, generic 404 or pending archive never authorizes another POST.
            if error.response.status_code != 409 or self.receipt or self.retry_sent:
                raise
            expected = {k: self.packet[k] for k in ("task_id", "execution_id", "standard_sha256", "plan_sha256")}
            if error.response.json().get("detail") != {**expected, "code": "NESPRESSO_CAPTURE_NOT_RECEIVED"}:
                raise
            self.retry_sent = True
            self._upload(self.packet)
            self.verify_lease()
            return super().result()


def collect(remote, assignment, verify, launch, quiesced, shutdown, *, crypt, wait=None):
    bridge = NespressoDevice(remote, assignment, verify_lease=verify)
    try:
        plan = bridge.context()
        facts = launch(plan, verify)
        bridge.prepare(facts, crypt)
    except Exception:
        # No POST can have occurred. The controller must still verify browser shutdown
        # before the original assignment is ever allowed to launch again.
        bridge.stage = "BEFORE_CAPTURE"
        quiesced(bridge.tid, bridge.eid, {"closed": True, "active_operations": 0})
        shutdown(bridge)
        raise
    quiesced(bridge.tid, bridge.eid, {"closed": True, "active_operations": 0})
    shutdown(bridge)
    bridge._upload(bridge.packet)
    return bridge.report(wait)


def browse(browser, collectors, plan, verify):
    from playwright.sync_api import Error as BrowserError
    try:
        return _read_browser(browser, collectors, plan, verify)
    except BrowserError as error:
        # collect() must still obtain a signed shutdown before retrying any read.
        raise ValueError("NESPRESSO_BROWSER_UNAVAILABLE") from error


def _read_browser(browser, collectors, plan, verify):
    """Load only the packaged collector in the private managed profile. No external RPC."""
    verify()
    context = browser.start()
    try:
        cdp = context.browser.new_browser_cdp_session()
        try:
            identity = cdp.send("Extensions.loadUnpacked", {"path": str(collectors / "nespresso")})["id"]
        finally:
            cdp.detach()
        if not re.fullmatch("[a-p]{32}", identity):
            raise ValueError("NESPRESSO_EXTENSION_INVALID")
        url = "chrome-extension://" + identity + "/collector.mjs"
        worker = next((w for w in context.service_workers if w.url == url), None)
        if worker is None:
            worker = context.wait_for_event("serviceworker", predicate=lambda w: w.url == url, timeout=10000)
        verify()
        worker.evaluate("plan => { globalThis.startCollection(plan); }", plan)
        deadline = monotonic() + 1800
        while monotonic() < deadline:
            verify()
            if worker not in context.service_workers or worker.url != url:
                raise ValueError("NESPRESSO_COLLECTOR_CHANGED")
            state = worker.evaluate("globalThis.collectionState")
            if state == "COMPLETE":
                return worker.evaluate("globalThis.capture")
            if state != "RUNNING":
                raise ValueError("NESPRESSO_CAPTURE_INCOMPLETE")
            sleep(2)
        raise ValueError("NESPRESSO_CAPTURE_TIMEOUT")
    finally:
        browser.close()
