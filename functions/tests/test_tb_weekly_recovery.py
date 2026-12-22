"""Weekly collection rechecks the active employee and closes interrupted input writes."""

from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from p1_platform.boundary import Actor
from p1_tb_weekly.api import create_app
from p1_tb_weekly.contract import APP, PROJECT, WIDGET, digest, encode
from p1_tb_weekly.engine import DEFAULT_RULES, HEADERS
from p1_tb_weekly.service import Weekly


class WeeklyRecoveryTest(TestCase):
    def setUp(self):
        self.actor = Actor("owner", "brand", APP)
        task = "tb-week-fixture"
        self.path = f"/p1/brand/{APP}/api/weekly/{task}"
        self.run = {"job_id": task, "brand_id": "brand", "owner_id": "owner", "project": PROJECT,
                    "report_date": "2026-01-04", "end": "2026-01-10", "state": "COLLECTING",
                    "created_at": "2026-01-12T00:00:00+08:00", "rule_version": 1, "rules": DEFAULT_RULES,
                    "counts": {}, "catalog": {"version": "fixture", "sha256": "a" * 64}}
        self.payload = {"run": self.run, "files": {}}
        self.row = {"employee_id": "owner", "task_id": task, "payload": self.payload}
        self.ws = Mock(client=SimpleNamespace(brand_id="brand"))
        self.ws.get.return_value = self.row

        def change(job, owner, transition):
            self.assertEqual((job, owner), (task, self.actor.employee_id))
            transition(self.payload)
            return self.row

        self.ws.change.side_effect = change
        self.files = SimpleNamespace(recover_initial_file=AsyncMock(return_value=None),
                                     read_archive_original=AsyncMock(), publish=AsyncMock())
        self.boundary = SimpleNamespace(application_id=APP, brand_id="brand", workspace=self.ws,
                                        public_origin="https://local.test", files=self.files,
                                        authorize=AsyncMock(return_value=self.actor))
        self.dictionary = self.enterContext(patch.object(Weekly, "dictionary", return_value=self.run["catalog"]))
        self.client = self.enterContext(TestClient(create_app(self.boundary), base_url=self.boundary.public_origin))

    def archived(self, kind):
        headers = HEADERS[kind]
        rows = [[f"2026-01-{day:02}", "渠道", "描述", "01", "02"] + [0] * (len(headers) - 5)
                for day in range(4, 11)]
        data = {"task_id": self.row["task_id"], "start": self.run["report_date"], "end": self.run["end"],
                "project": PROJECT, "widget": WIDGET[kind], "headers": headers, "total": 7,
                "page_size": 2000, "terminal_page": 2, "pages": [{"page": 1, "rows": rows}]}
        receipt = {"name": kind + ".json", "sha256": digest(data)}
        self.payload["files"]["input-" + kind] = receipt
        self.files.recover_initial_file.return_value = receipt
        self.files.read_archive_original.return_value = encode(data)
        return data

    def test_current_permissions_required_before_accessing_task(self):
        for missing in ("view", "dictionary.read", "execute", "file.upload"):
            def check(request, action):
                if action == missing:
                    raise HTTPException(403, "denied")
                return self.actor

            with self.subTest(action=missing):
                self.boundary.authorize.side_effect = check
                response = self.client.get(self.path + "/collect/uv")
                self.assertEqual(response.status_code, 403)
                self.assertEqual(response.json(), {"detail": "denied"})
        self.ws.get.assert_not_called()
        self.files.recover_initial_file.assert_not_awaited()

    def test_identity_change_and_stale_dictionary_stop_collection(self):
        self.boundary.authorize.side_effect = [self.actor, Actor("peer", "brand", APP)]
        self.assertEqual(self.client.get(self.path + "/collect/uv").status_code, 403)
        self.boundary.authorize.side_effect = None
        self.dictionary.return_value = {**self.run["catalog"], "sha256": "b" * 64}
        self.assertEqual(self.client.get(self.path + "/collect/uv").status_code, 409)
        self.files.recover_initial_file.assert_not_awaited()

    def test_preflight_and_final_check_reauthorize_before_collection(self):
        path = self.path + "/collect/uv"
        expected = {"employee_id": "owner", "brand_id": "brand", "task_id": "tb-week-fixture",
                    "slot": "uv", "start": "2026-01-04", "end": "2026-01-10"}
        for _ in range(2):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertEqual(response.json(), expected)
        self.assertEqual(self.dictionary.await_count, 2)
        self.assertEqual(self.files.recover_initial_file.await_count, 2)
        self.assertEqual([call.args[1] for call in self.boundary.authorize.await_args_list],
                         ["view", "dictionary.read", "execute", "file.upload"] * 2)
        self.ws.change.assert_not_called()

    def test_incomplete_page_evidence_is_rejected_before_recovery(self):
        data = self.archived("uv")
        rows = data["pages"][0]["rows"]
        short_pages = [{"page": 1, "rows": rows[:3]}, {"page": 2, "rows": rows[3:]}]
        for changed in ({"terminal_page": 1}, {"page_size": 100}, {"pages": short_pages, "terminal_page": 3}):
            with self.subTest(fields=list(changed)):
                response = self.client.post(self.path + "/sources/uv", json={**data, **changed})
                self.assertEqual(response.status_code, 422)
        self.files.recover_initial_file.assert_not_awaited()
        self.files.publish.assert_not_awaited()

    def test_interrupted_count_on_last_input_reaches_ready_once(self):
        self.run["counts"]["uv"] = 7
        self.archived("paid")
        for _ in range(2):
            self.assertEqual(self.client.get(self.path + "/collect/paid").status_code, 409)
        self.assertEqual(self.run["counts"], {"uv": 7, "paid": 7})
        self.assertEqual(self.run["state"], "READY")
        self.files.recover_initial_file.assert_awaited_once_with(
            self.actor, self.row["task_id"], "input-paid", {"name": "paid.json"})
        self.files.read_archive_original.assert_awaited_once()
        self.ws.change.assert_called_once()

    def test_changed_replay_recovers_first_input_without_replacement(self):
        data = self.archived("uv")
        data["pages"][0]["rows"][0][HEADERS["uv"].index("UV")] = 10
        response = self.client.post(self.path + "/sources/uv", json=data)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.run["counts"], {"uv": 7})
        self.files.publish.assert_not_awaited()

    def test_finish_recovers_only_the_available_input(self):
        self.archived("uv")
        self.files.recover_initial_file.side_effect = [self.payload["files"]["input-uv"], None]
        self.assertEqual(self.client.post(self.path + "/finish", json={}).status_code, 409)
        self.assertEqual(self.run["counts"], {"uv": 7})
        self.assertEqual(self.run["state"], "COLLECTING")
        self.files.publish.assert_not_awaited()

    def test_unknown_receipt_and_unverified_content_do_not_allow_recollection(self):
        self.files.recover_initial_file.side_effect = HTTPException(503, "unavailable")
        self.assertEqual(self.client.get(self.path + "/collect/uv").status_code, 503)
        self.files.recover_initial_file.side_effect = None
        data = self.archived("uv")
        self.files.read_archive_original.return_value = encode({**data, "task_id": "other"})
        self.assertEqual(self.client.get(self.path + "/collect/uv").status_code, 422)
        self.assertEqual(self.run["counts"], {})
        self.ws.change.assert_not_called()
