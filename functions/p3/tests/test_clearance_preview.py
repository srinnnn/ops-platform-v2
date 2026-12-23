import io
import json
import unittest
from hashlib import sha256
from urllib.parse import parse_qs, urlsplit
from zipfile import ZIP_STORED, ZipFile

from openpyxl import Workbook

from p3.api import ANF_BRAND, HCO_BRAND, create_application
from p3.auth import CoreEmployeeAuthorizer
from p3.clearance_preview import APPLICATION
from test_previews import CoreReply, OBSERVED, PORTAL, invoke


URL = f"/api/p3/v1/brands/{ANF_BRAND}/anf-hco-clearance-previews"
ONE = "KIC_1-1-1-1"
TWO = "KIC_1-1-1-2"
THREE = "KIC_1-1-1-3"
OTHER = "KIC_2-1-1-1"


def row(code, index, *, brand="ANF", marked=True, price_type="RL", stock=5):
    return {"source_row": index, "code": code, "brand": brand, "group": f"{brand}男", "gender": "男",
            "price_type": price_type, "on_sale": None, "stock": stock, "marked": marked}


def request(mode="new", **extra):
    products = [row(ONE, 4), row(TWO, 5, marked=False), row(THREE, 6, stock=0)]
    return {"mode": mode, "gender": "男", "category_date": "2026-12-18",
            "snapshot": {"brand_id": ANF_BRAND, "observed_at": OBSERVED, "products": products}, **extra}


def source(name, id_, members):
    return {"id": id_, "name": name, "status": "VALID", "sync_status": "SYNCED",
            "count": len(members), "codes": members}


def original(*, conflicting_supplement=False):
    wb = Workbook()
    sheet = wb.active
    sheet.title = "资料表"
    sheet.append([""])
    sheet.append([""])
    sheet.append(["商品编号", "Brand2", "时间备注", "性别", "生效时间", "RP/RL", "在售款", "库存", "sale专区"])
    sheet.append([ONE, "ANF", "ANF男", "男", "", "RL", "", 5, "Y-新增"])
    sheet.append([OTHER, "HCO", "HCO男", "男", "", "RL", "", 5, "Y-新增"])
    if conflicting_supplement:
        sheet.append([TWO, "ANF", "ANF男", "男", "", "RL", "", 5, None])
        sheet.append([TWO, "HCO", "HCO男", "男", "", "RP", "", 5, None])
    file = io.BytesIO()
    wb.save(file)
    wb.close()
    # Keep this flight entirely synthetic while testing the 13+ MiB file path.
    with ZipFile(file, "a", ZIP_STORED) as package:
        package.writestr("docProps/fixture-padding.bin", b"\0" * 14014004)
    return file.getvalue()


class ClearancePreviewTests(unittest.TestCase):
    def setUp(self):
        self.allowed = True
        self.original = None
        self.file_application = APPLICATION
        self.calls = []
        self.app = create_application(CoreEmployeeAuthorizer(
            "https://core.example.test", PORTAL, open_request=self.core))

    def core(self, req, timeout):
        path = urlsplit(req.full_url)
        self.assertEqual((req.method, path.netloc), ("GET", "core.example.test"))
        self.assertEqual(req.get_header("Cookie"), "__Host-ops-core-session=fixture-session")
        self.calls.append(path.path)
        query = parse_qs(path.query)
        if path.path.endswith("/permissions"):
            brand = query["brand_id"][0]
            return CoreReply({"employee_id": "fixture-user", "brand_id": brand,
                              "permissions": [{"module_id": "P3", "application_id": APPLICATION, "action": "view"}]
                              if self.allowed else []})
        if path.path.endswith("/metadata"):
            return CoreReply({"file_id": "fixture-file", "brand_id": ANF_BRAND, "module_id": "P3",
                              "application_id": self.file_application, "original_name": "fixture.xlsx",
                              "size": len(self.original), "sha256": sha256(self.original).hexdigest()})
        self.assertEqual(path.path, "/api/core/v1/files/fixture-file/content")
        self.assertEqual(query["authorization_id"], ["fixture-grant"])
        result = io.BytesIO(self.original)
        result.status = 200
        return result

    def test_new_rebuild_exact_members_and_applied_adjustments(self):
        a = invoke(self.app, URL, request(supplements=[TWO], exclusions=[ONE]))
        self.assertEqual((a[0], a[1]["batches"], a[1]["writes_performed"]), (200, [[TWO]], 0))
        self.assertEqual(a[1]["reconciliation"]["supplement_added"], 1)
        self.assertEqual(a[1]["target_category"], "1218 新增 ANF 男装")
        preview = dict(a[1])
        digest = preview.pop("preview_sha256")
        canonical = json.dumps(preview, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8")
        self.assertEqual(sha256(canonical).hexdigest(), digest)
        b = invoke(self.app, URL, request("rebuild"))
        self.assertEqual((b[0], b[1]["batches"]), (200, [[ONE, TWO]]))
        self.assertEqual(b[1]["target_category"], "1218 全部整合 男")
        self.assertEqual(invoke(self.app, URL, request("rebuild"))[1]["preview_sha256"], b[1]["preview_sha256"])

    def test_full_category_date_is_part_of_preview_digest(self):
        first = request()
        second = {**first, "category_date": "2027-12-18"}
        a, b = invoke(self.app, URL, first), invoke(self.app, URL, second)
        self.assertEqual(a[1]["target_category"], b[1]["target_category"])
        self.assertEqual((a[1]["category_date"], b[1]["category_date"]), ("2026-12-18", "2027-12-18"))
        self.assertNotEqual(a[1]["preview_sha256"], b[1]["preview_sha256"])

    def test_merge_exact_union_and_duplicate_target(self):
        request_body = {"mode": "merge", "gender": "男", "category_date": "2026-12-18", "snapshot": {
            "brand_id": ANF_BRAND, "observed_at": OBSERVED, "categories": [
                source("1202 全部整合 男", "previous", [ONE]),
                source("1203 新增 男", "recent", [ONE, TWO]),
            ]}}
        response = invoke(self.app, URL, request_body)
        self.assertEqual((response[0], response[1]["batches"], response[1]["duplicates"]), (200, [[ONE, TWO]], 1))
        request_body["snapshot"]["categories"].append(source("1218 全部整合 男", "target", [ONE]))
        response = invoke(self.app, URL, request_body)
        self.assertEqual((response[0], response[1]["error"]["code"]), (409, "TARGET_ALREADY_EXISTS"))

    def test_cross_brand_inputs_and_missing_core_grant_rejected(self):
        request_body = request()
        request_body["snapshot"]["brand_id"] = HCO_BRAND
        self.assertEqual(invoke(self.app, URL, request_body)[0], 422)
        request_body["snapshot"]["brand_id"] = ANF_BRAND
        request_body["snapshot"]["products"].append(row(OTHER, 8, brand="HCO"))
        self.assertEqual(invoke(self.app, URL, request_body)[0], 422)
        self.allowed = False
        self.assertEqual(invoke(self.app, URL, request())[0], 403)

    def test_supplement_rejects_conflicting_rows_before_brand_projection(self):
        self.original = original(conflicting_supplement=True)
        ref = {"file_id": "fixture-file", "authorization_id": "fixture-grant",
               "sha256": sha256(self.original).hexdigest()}
        body = {"mode": "new", "gender": "男", "category_date": "2026-12-18", "observed_at": OBSERVED,
                "file": ref, "supplements": [TWO]}
        status, result, *_ = invoke(self.app, URL, body)
        self.assertEqual((status, result["error"]["code"]), (422, "PRICE_SCOPE_REQUIRES_REVIEW"))

    def test_large_original_uses_authorized_id_and_returns_only_scope(self):
        self.original = original()
        ref = {"file_id": "fixture-file", "authorization_id": "fixture-grant",
               "sha256": sha256(self.original).hexdigest()}
        body = {"mode": "new", "gender": "男", "category_date": "2026-12-18", "observed_at": OBSERVED, "file": ref}
        result = invoke(self.app, URL, body)
        self.assertEqual(result[0], 200, result)
        self.assertEqual(result[1]["batches"], [[ONE]])
        self.assertEqual(result[1]["file"], {"file_id": "fixture-file", "sha256": ref["sha256"]})
        self.assertEqual(result[1]["source"], "CORE_FILE")
        self.file_application = "p3-bape-price-adjustment"
        self.calls.clear()
        self.assertEqual(invoke(self.app, URL, body)[0], 403)
        self.assertEqual(len(self.calls), 2)


class IsolationRoundTripTests(unittest.TestCase):
    def test_frozen_device_shop_scope_replay_and_legacy_compatibility(self):
        from copy import deepcopy
        from p3.clearance_task import owned_task, task_action
        from p3.clearance_preview import member_digest
        from p3.validation import PreviewError

        class Workspace:
            row = None
            def create(self, task, employee, key, digest, payload, summary):
                if self.row is None:
                    self.row = {"task_id": task, "employee_id": employee, "revision": 1,
                                "request_sha256": digest, "idempotency_key": key,
                                "payload": deepcopy(payload), "summary": deepcopy(summary)}
                return deepcopy(self.row)
            def get(self, task):
                return deepcopy(self.row)

        digest = "a" * 64
        plan = {"preview_sha256": digest, "mode": "new", "gender": "男",
                "rule_version": "afhco-m48-clearance-v1", "category_date": "2026-12-18", "target_category": "1218 新增 ANF 男装",
                "channel": "unex2", "members_sha256": member_digest([ONE]),
                "member_count": 1, "batches": [[ONE]]}
        scope = {"shop_id": "synthetic-shop", "resource_id": "synthetic-device", "resource_generation": 1}
        freeze = {"operation": "freeze", "task_id": "fixture-id", "preview": {},
                  "preview_sha256": digest, "execution_scope": scope}
        workspace = Workspace()
        action = lambda body, register=None: task_action(body, workspace, "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan, register)
        self.assertEqual(action(freeze)["execution_scope"], scope)
        self.assertEqual(action(freeze)["execution_scope"], scope)
        calls = []
        prepare = {"operation": "prepare", "task_id": "fixture-id", "preview_sha256": digest, "expected_revision": 1}
        def register():
            calls.append(True)
            return {"binding_id": "b" * 64, "binding_state": "PENDING", "binding_revision": 0}
        self.assertEqual(action(prepare, register)["binding_state"], "PENDING")
        self.assertEqual(calls, [True])
        with self.assertRaises(PreviewError):
            action({**prepare, "expected_revision": 2}, register)
        self.assertEqual(calls, [True])
        for changed in ({**scope, "shop_id": "other-shop"}, {**scope, "resource_id": "other-device"},
                        {**scope, "resource_generation": 2}):
            with self.assertRaises(PreviewError) as error:
                action({**freeze, "execution_scope": changed})
            self.assertEqual(error.exception.code, "CLEARANCE_TASK_SCOPE_CONFLICT")
        for bad in ({**scope, "resource_generation": True}, {**scope, "resource_generation": 0},
                    {**scope, "shop_id": ""}, {**scope, "extra": "x"}, None):
            with self.assertRaises(PreviewError):
                action({**freeze, "execution_scope": bad})
        broken = deepcopy(workspace.row)
        broken["payload"]["execution_scope"]["shop_id"] = "tampered-shop"
        with self.assertRaises(PreviewError):
            owned_task(broken, "fixture-id", ANF_BRAND, "fixture-user")
        legacy = Workspace()
        old = {key: value for key, value in freeze.items() if key != "execution_scope"}
        task_action(old, legacy, "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan)
        read = task_action({"operation": "read", "task_id": "fixture-id"}, legacy,
                           "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan)
        self.assertNotIn("execution_scope", read)
        with self.assertRaises(PreviewError) as error:
            task_action(prepare, legacy, "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan, register)
        self.assertEqual(error.exception.code, "CLEARANCE_TASK_NOT_READY")
        self.assertEqual(calls, [True])
        with self.assertRaises(PreviewError) as error:
            task_action(freeze, legacy, "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan)
        self.assertEqual(error.exception.code, "CLEARANCE_TASK_SCOPE_CONFLICT")

    def test_intent_transport_is_scoped_and_preserves_unknown(self):
        import httpx
        from unittest.mock import patch
        from p3.clearance_task import register_intent
        from p3.validation import PreviewError

        calls = []
        def ok(request):
            calls.append((request.method, request.url.path, json.loads(request.content)))
            return httpx.Response(200, json={"binding_id": "a" * 64, "state": "PENDING", "revision": 0, "expires_at": None})
        with patch.dict("os.environ", {"OPS_P3_CLEARANCE_INTENT_BEARER": "a" * 43}), \
                httpx.Client(base_url="https://core.example.test/api/core/v1/", transport=httpx.MockTransport(ok)) as client:
            result = register_intent(client, ANF_BRAND, "fixture-user", "fixture-id")
        self.assertEqual(result["binding_state"], "PENDING")
        self.assertEqual(calls, [("POST", "/api/core/v1/service-task-intents", {"module_id": "P3", "brand_id": ANF_BRAND,
                         "application_id": APPLICATION, "task_id": "fixture-id", "employee_id": "fixture-user"})])
        for status, code in ((403, "CLEARANCE_INTENT_REJECTED"), (503, "CLEARANCE_INTENT_OUTCOME_UNKNOWN")):
            with patch.dict("os.environ", {"OPS_P3_CLEARANCE_INTENT_BEARER": "a" * 43}), \
                    httpx.Client(base_url="https://core.example.test/api/core/v1/",
                                 transport=httpx.MockTransport(lambda _: httpx.Response(status))) as client:
                with self.assertRaises(PreviewError) as error:
                    register_intent(client, ANF_BRAND, "fixture-user", "fixture-id")
                self.assertEqual(error.exception.code, code)
        attempts = []
        def timed_out(request):
            attempts.append(request.url.path)
            raise httpx.ReadTimeout("synthetic timeout", request=request)
        with patch.dict("os.environ", {"OPS_P3_CLEARANCE_INTENT_BEARER": "a" * 43}), \
                httpx.Client(base_url="https://core.example.test/api/core/v1/", transport=httpx.MockTransport(timed_out)) as client:
            with self.assertRaises(PreviewError) as error:
                register_intent(client, ANF_BRAND, "fixture-user", "fixture-id")
            self.assertEqual(error.exception.code, "CLEARANCE_INTENT_OUTCOME_UNKNOWN")
            self.assertEqual(len(attempts), 1)

    def test_freeze_preserves_preview_input_and_merge_sources(self):
        from copy import deepcopy
        from p3.clearance_task import owned_task, task_action
        from p3.clearance_preview import member_digest
        from p3.validation import PreviewError

        class Workspace:
            def create(self, task, employee, key, digest, payload, summary):
                self.row = {"task_id": task, "employee_id": employee, "revision": 1,
                            "request_sha256": digest, "idempotency_key": key,
                            "payload": deepcopy(payload), "summary": deepcopy(summary)}
                return self.row

        digest = "a" * 64
        for mode in ("new", "merge"):
            plan = {"preview_sha256": digest, "mode": mode, "gender": "男", "rule_version": "afhco-m48-clearance-v1", "category_date": "2026-12-18",
                    "target_category": "1218 新增 ANF 男装" if mode == "new" else "1218 全部整合 男",
                    "channel": "unex2", "members_sha256": member_digest([ONE]),
                    "member_count": 1, "batches": [[ONE]]}
            if mode == "new":
                plan["file"] = {"file_id": "fixture-file", "sha256": "b" * 64}
                key = "input_file"
            else:
                plan["categories"] = [{"id": "fixture-source", "name": "1201 新增 男",
                                       "member_count": 1, "members_sha256": member_digest([ONE])}]
                key = "source_categories"
            workspace = Workspace()
            stale = {**plan, "rule_version": "afhco-m48-clearance-v0"}
            with self.assertRaises(PreviewError):
                task_action({"operation": "freeze", "task_id": "fixture-id", "preview": {}, "preview_sha256": digest},
                            workspace, "fixture-id", ANF_BRAND, "fixture-user", lambda _: stale)
            result = task_action({"operation": "freeze", "task_id": "fixture-id", "preview": {}, "preview_sha256": digest},
                                 workspace, "fixture-id", ANF_BRAND, "fixture-user", lambda _: plan)
            self.assertEqual(result[key], plan["file" if mode == "new" else "categories"])
            self.assertEqual((result["employee_id"], result["rule_version"]), ("fixture-user", "afhco-m48-clearance-v1"))
            workspace.row["payload"]["employee_id"] = "other-user"
            with self.assertRaises(PreviewError):
                owned_task(workspace.row, "fixture-id", ANF_BRAND, "fixture-user")
            workspace.row["payload"]["employee_id"] = "fixture-user"
            workspace.row["payload"][key] = {} if mode == "new" else []
            with self.assertRaises(PreviewError):
                owned_task(workspace.row, "fixture-id", ANF_BRAND, "fixture-user")

    def test_freeze_preserves_each_mode_and_legacy_readback(self):
        from p3.clearance_task import owned_task, task_action
        from p3.validation import PreviewError
        from p3.clearance_preview import member_digest

        class Workspace:
            def create(self, task, employee, key, digest, payload, summary):
                return {"task_id": task, "employee_id": employee, "revision": 1,
                        "request_sha256": digest, "idempotency_key": key, "payload": payload, "summary": summary}

        digest = "a" * 64
        for mode, gender in ((mode, gender) for mode in ("new", "merge", "rebuild") for gender in ("男", "女")):
            target = f"1218 新增 ANF {gender}装" if mode == "new" else f"1218 全部整合 {gender}"
            preview = {"preview_sha256": digest, "mode": mode, "gender": gender, "target_category": target, "rule_version": "afhco-m48-clearance-v1", "category_date": "2026-12-18",
                       "channel": "unex2", "members_sha256": member_digest([ONE]), "member_count": 1, "batches": [[ONE]]}
            captured = {}
            class Capture(Workspace):
                def create(self, *args):
                    captured["row"] = super().create(*args)
                    return captured["row"]
            result = task_action({"operation": "freeze", "task_id": "fixture-id", "preview": {}, "preview_sha256": digest},
                                 Capture(), "fixture-id", ANF_BRAND, "fixture-user", lambda _: preview)
            self.assertEqual((result["mode"], result["gender"], result["category_date"]), (mode, gender, "2026-12-18"))
            row = captured["row"]
            row["summary"]["gender"] = "女" if gender == "男" else "男"
            with self.assertRaises(PreviewError):
                owned_task(row, "fixture-id", ANF_BRAND, "fixture-user")
            row["summary"]["gender"] = gender
            for key in ("mode", "gender", "category_date"):
                del row["summary"][key]
                del row["payload"][key]
            legacy = owned_task(row, "fixture-id", ANF_BRAND, "fixture-user")
            self.assertNotIn("mode", legacy)
            self.assertEqual(legacy["state"], "FROZEN")

    def test_freeze_owner_bound_simulated_receipt_and_recovery(self):
        from contextlib import nullcontext
        from unittest.mock import patch

        stored = {}
        reply_owner = {"employee": "fixture-user"}

        class Workspace:
            def __init__(self, _http, module, app, brand, bearer):
                if (module, app, brand, bearer()) != ("P3", APPLICATION, ANF_BRAND, "fixture-bearer"):
                    raise AssertionError("Wrong workspace scope")

            def create(self, task, employee, key, digest, payload, summary):
                if task not in stored:
                    stored[task] = {"task_id": task, "employee_id": employee, "revision": 1,
                                    "request_sha256": digest, "idempotency_key": key, "payload": payload, "summary": summary}
                return stored[task]

            def get(self, task):
                return stored[task]

            def replace(self, task, revision, payload, summary):
                self_call = stored[task]
                if self_call["revision"] != revision:
                    raise AssertionError("unexpected replace")
                updated = {**self_call, "revision": revision + 1, "payload": payload, "summary": summary}
                stored[task] = updated
                return updated

        def permission(request, timeout):
            return CoreReply({"employee_id": reply_owner["employee"], "brand_id": ANF_BRAND, "permissions": [
                {"module_id": "P3", "application_id": APPLICATION, "action": "view"}
            ]})

        app = create_application(CoreEmployeeAuthorizer("https://core.example.test", PORTAL, open_request=permission))
        task_url = f"/api/p3/v1/brands/{ANF_BRAND}/anf-hco-clearance-isolated-tasks"
        self.assertEqual(invoke(app, task_url, {})[0], 404)
        with patch.dict("os.environ", {"OPS_P3_CLEARANCE_ISOLATED_TASKS": "1",
                                        "OPS_P3_CLEARANCE_ANF_WORKSPACE_BEARER": "fixture-bearer"}), \
                patch("httpx.Client", return_value=nullcontext(None)), \
                patch("platform_task_workspace.TaskWorkspaceClient", Workspace):
            digest = invoke(app, URL, request())[1]["preview_sha256"]
            base = {"task_id": "fixture-id", "preview_sha256": digest}
            scope = {"shop_id": "synthetic-shop", "resource_id": "synthetic-device", "resource_generation": 1}
            freeze = {**base, "operation": "freeze", "preview": request(), "execution_scope": scope}
            bad = invoke(app, task_url, {**freeze, "preview_sha256": "a" * 64})
            self.assertEqual((bad[0], stored), (409, {}))
            one = invoke(app, task_url, freeze)
            two = invoke(app, task_url, freeze)
            self.assertEqual((one[0], two[1]["revision"]), (200, 1))
            self.assertEqual((one[1]["mode"], one[1]["gender"]), ("new", "男"))
            self.assertEqual(one[1]["execution_scope"], scope)
            changed = invoke(app, task_url, {**freeze, "execution_scope": {**scope, "shop_id": "other-shop"}})
            self.assertEqual((changed[0], changed[1]["error"]["code"]), (409, "CLEARANCE_TASK_SCOPE_CONFLICT"))
            with patch("p3.clearance_task.register_intent", return_value={"binding_id": "a" * 64,
                       "binding_state": "PENDING", "binding_revision": 0}) as registered:
                prepared = invoke(app, task_url, {**base, "operation": "prepare", "expected_revision": 1})
                self.assertEqual((prepared[0], prepared[1]["binding_state"]), (200, "PENDING"))
                registered.assert_called_once_with(None, ANF_BRAND, "fixture-user", "fixture-id")
            row = stored["fixture-id"]
            row["payload"]["mode"] = "rebuild"
            self.assertEqual(invoke(app, task_url, {"operation": "read", "task_id": "fixture-id"})[0], 503)
            row["payload"]["mode"] = "new"
            reply_owner["employee"] = "other-user"
            self.assertEqual(invoke(app, task_url, {"operation": "read", "task_id": "fixture-id"})[0], 404)
            reply_owner["employee"] = "fixture-user"
            first = {**base, "operation": "simulate", "expected_revision": 1}
            self.assertEqual(invoke(app, task_url, first)[1]["state"], "SIMULATED")
            self.assertEqual(invoke(app, task_url, first)[0], 409)
            read = invoke(app, task_url, {"operation": "read", "task_id": "fixture-id"})[1]
            self.assertEqual((read["revision"], read["writes_performed"]), (2, 0))
            rolled = invoke(app, task_url, {**base, "operation": "rollback", "expected_revision": 2})
            self.assertEqual((rolled[1]["state"], rolled[1]["writes_performed"]), ("SIMULATED_ROLLBACK", 0))


if __name__ == "__main__":
    unittest.main()
