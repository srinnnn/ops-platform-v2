"""Synthetic confirmations share one in-memory table, including the two modes."""

import sqlite3
import unittest
from pathlib import Path
from unittest.mock import patch

from p3.api import RAPIDO_BRAND, _json_bytes
from p3.rapido_activity import Activity
from p3.rapido_preview import rapido_preview
from p3.rapido_versions import Confirmations, InvalidStandard, digest


SCOPE = dict(name="同名合成活动", rule_id="51", kind="QUANTITY_DISCOUNT",
             starts_at="2030-01-01 00:00:00", ends_at="2030-02-01 00:00:00")


def standard(start="2030-01-02T00:00:01+08:00", kind="QUANTITY_DISCOUNT"):
    tier = {"threshold": "100", "value": "10"} if kind == "AMOUNT_OFF" else {"threshold": "2", "value": "8.5"}
    settings = dict(name=SCOPE["name"], kind=kind, starts_at=start, ends_at="2030-01-31T23:59:59+08:00",
                    tiers=[tier], scope="SELECTED", codes=["0003", "Test-A"])
    return dict(standard=rapido_preview(settings, RAPIDO_BRAND)["standard"], exclusion="UNKNOWN", excluded_codes=[])


def reference(row):
    return {key: row[key] for key in ("version", "standard_sha256")}


class VersionTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        connections = patch("p3.rapido_versions.sqlite3.connect", return_value=self.db)
        self.connect = connections.start()
        self.addCleanup(connections.stop)

    def open_stream(self, **overrides):
        options = {"directory": ".", "mode": "LOCAL", "scope": SCOPE, "owner": "first"}
        return Confirmations(**{**options, **overrides})

    def test_same_name_same_standard_independent_bindings_and_history(self):
        a = self.open_stream()
        pending = a.preview(standard())
        other_streams = [
            self.open_stream(scope=dict(SCOPE, rule_id="52")),
            self.open_stream(coverage="RAPIDO"),
            self.open_stream(mode="SAMPLE"),
            self.open_stream(owner="second"),
            self.open_stream(scope=dict(SCOPE, kind="AMOUNT_OFF")),
        ]
        first = a.confirm(pending, reference(pending))
        for other in other_streams:
            self.assertIsNone(other.current())
            self.assertIsNone(other.read(1))
            draft = other.preview(standard(kind=other.scope["kind"]))
            self.assertNotEqual(draft["standard_sha256"], pending["standard_sha256"])
            with self.assertRaises(InvalidStandard):
                other.confirm(pending, reference(pending))
            with self.assertRaises(InvalidStandard):
                other.confirm(draft, reference(pending))
            confirmed = other.confirm(draft, reference(draft))
            self.assertEqual(other.current(), confirmed)
            self.assertEqual(confirmed["version"], 1)
        newer = a.preview(standard(start="2030-01-03T00:00:00+08:00"))
        latest = a.confirm(newer, reference(newer))
        reopened = self.open_stream(coverage="RAPIDO_BEANPOLE")
        self.assertEqual(reopened.read(1), first)
        self.assertEqual(reopened.read(2), latest)
        self.assertEqual(reopened.current(), latest)
        self.assertIsNone(reopened.read(3))
        for other in other_streams:
            self.assertEqual(other.current()["version"], 1)
            self.assertIsNone(other.read(2))
        with self.assertRaises(InvalidStandard):
            reopened.confirm(pending, reference(pending))
        self.db.execute("UPDATE standard_versions SET checksum='corrupt' WHERE stream=? AND version=1", (a.stream,))
        with self.assertRaises(InvalidStandard):
            reopened.read(1)
        self.assertEqual(reopened.current(), latest)

    def test_legacy_dual_brand_checksum_and_original_file_paths(self):
        binding = dict(mode="LOCAL", owner="first", activity=SCOPE, brand=RAPIDO_BRAND,
                       shop="sit-rapido-review", coverage="RAPIDO_BEANPOLE")
        data = dict(binding=binding, content=standard())
        legacy = dict(**data, state="CONFIRMED", version=1, confirmed_at="2030-01-01T00:01:00+08:00",
                      standard_sha256=digest(data))
        old = self.open_stream()
        self.assertEqual(self.connect.call_args.args[0].name, "rapido-local.sqlite3")
        self.db.execute("INSERT INTO standard_versions VALUES (?,?,?,?)",
                        (digest(binding), 1, _json_bytes(legacy), digest(legacy)))
        self.db.commit()
        self.assertEqual(old.current(), legacy)
        self.assertEqual(self.open_stream(coverage="RAPIDO_BEANPOLE").read(1), legacy)
        self.assertEqual(old.preview(standard()), legacy)
        self.assertIsNone(self.open_stream(coverage="RAPIDO").current())
        self.assertIsNone(self.open_stream(mode="SAMPLE").read(1))
        self.assertEqual(self.connect.call_args.args[0].name, "rapido-sample.sqlite3")

    def test_mutating_a_preview_cannot_rebind_the_stream(self):
        stream = self.open_stream()
        draft = stream.preview(standard())
        draft["binding"]["coverage"] = "RAPIDO"
        draft["binding"]["activity"]["rule_id"] = "52"
        with self.assertRaises(InvalidStandard):
            stream.confirm(draft, reference(draft))
        clean = stream.preview(standard())
        saved = stream.confirm(clean, reference(clean))
        self.assertEqual(self.open_stream().current(), saved)
        self.assertIsNone(self.open_stream(coverage="RAPIDO").current())
        self.assertIsNone(self.open_stream(scope=dict(SCOPE, rule_id="52")).current())

    def test_no_unresolved_brand_or_unknown_registration_enters_the_version_table(self):
        for invalid in ({"coverage": "UNCONFIRMED"}, {"coverage": "BEANPOLE"}, {"owner": " "}, {"mode": "OTHER"},
                        {"scope": dict(SCOPE, shop="other")}, {"scope": dict(SCOPE, rule_id=51)},
                        {"scope": dict(SCOPE, starts_at="yesterday")}, {"scope": {"name": SCOPE["name"]}}):
            with self.subTest(invalid=invalid), self.assertRaises(InvalidStandard):
                self.open_stream(**invalid)
        self.connect.assert_not_called()
        stream = self.open_stream()
        for version in (True, "1", 0, -1, None, 2**63):
            with self.assertRaises(InvalidStandard):
                stream.read(version)
        for content in (dict(standard(), coverage="RAPIDO"), standard(kind="AMOUNT_OFF")):
            with self.assertRaises(InvalidStandard):
                stream.preview(content)
        self.assertIsNone(stream.current())


class ActivityTests(unittest.TestCase):
    def setUp(self):
        # Independent sqlite connections, sharing the same in-memory database only in this test.
        connect = sqlite3.connect
        uri = f"file:activity-{id(self)}?mode=memory&cache=shared"
        self.db = connect(uri, uri=True)
        self.addCleanup(self.db.close)
        self.enterContext(patch("sqlite3.connect", side_effect=lambda *a, **kw: connect(uri, uri=True)))
        self.enterContext(patch.object(Path, "is_file", return_value=True))
        Confirmations(".", "LOCAL", SCOPE, "first").db.close()

    def activity(self, **override):
        options = dict(directory=".", mode="LOCAL", scope=SCOPE, owner="first", approved="UNCONFIRMED")
        return Activity(**{**options, **override})

    def test_competing_first_confirmations_are_checked_inside_the_write_transaction(self):
        a = self.activity()
        draft = a.preview(dict(standard(), coverage="RAPIDO"))
        other = self.activity()
        pending = other.preview(dict(standard(), coverage="RAPIDO_BEANPOLE"))
        moved = self.activity(scope=dict(SCOPE, starts_at="2030-01-02 00:00:00"))
        shifted = moved.preview(dict(standard(), coverage="RAPIDO"))
        self.assertIsNone(a.current())
        original = a.confirm(draft, reference(draft))
        self.assertEqual(original, a.confirm(draft, reference(draft)))
        for activity, stale in ((other, pending), (moved, shifted)):
            transactions = []
            lookup = activity._prior

            def check_lock(db):
                transactions.append(db.in_transaction)
                return lookup(db)

            with patch.object(activity, "_prior", side_effect=check_lock), self.assertRaises(InvalidStandard):
                activity.confirm(stale, reference(stale))
            self.assertEqual(transactions, [True])
            self.assertEqual(activity.current(), original)
        with self.assertRaises(InvalidStandard):
            other.preview(dict(standard(), coverage="RAPIDO_BEANPOLE"))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM standard_versions").fetchone()[0], 1)

    def test_original_dual_brand_identity_survives_observed_date_shift_and_reopen(self):
        old = Confirmations(".", "LOCAL", SCOPE, "first")
        draft = old.preview(standard())
        original = old.confirm(draft, reference(draft))
        self.addCleanup(old.db.close)
        moved = self.activity(scope=dict(SCOPE, ends_at="2030-02-02 00:00:00"), approved="RAPIDO_BEANPOLE")
        self.assertEqual(moved.current(), original)
        newer = moved.preview(standard(start="2030-01-04T00:00:00+08:00"))
        second = moved.confirm(newer, reference(newer))
        self.assertEqual(self.activity().current(), second)
        self.assertEqual(second["binding"]["activity"], SCOPE)
        self.assertEqual(moved.record(second)["coverage"], "RAPIDO_BEANPOLE")
        self.assertEqual(moved.record(second)["rule_id"], "51")
        self.assertEqual(old.read(1), original)
        self.assertEqual(old.current()["version"], 2)
        for changed in ({"name": "同编号改名"}, {"kind": "AMOUNT_OFF"}):
            with self.assertRaises(InvalidStandard):
                self.activity(scope=dict(SCOPE, **changed)).current()
        with self.assertRaises(InvalidStandard):
            self.activity(approved="RAPIDO").current()

    def test_explicit_scope_required_and_foreign_draft_rejected_before_first_write(self):
        shared = self.activity(approved="RAPIDO_BEANPOLE")
        draft = shared.preview(standard())
        for other in (self.activity(owner="second"), self.activity(mode="SAMPLE"),
                      self.activity(scope=dict(SCOPE, rule_id="52")), self.activity(approved="RAPIDO")):
            with self.assertRaises(InvalidStandard):
                other.confirm(draft, reference(draft))
            self.assertIsNone(other.current())
        with self.assertRaises(InvalidStandard):
            shared.preview(dict(standard(), coverage="RAPIDO"))
        with self.assertRaises(InvalidStandard):
            self.activity().preview(standard())
        for invalid in ({"owner": ""}, {"mode": "OTHER"}, {"scope": {}}, {"approved": "BEANPOLE"}):
            with self.assertRaises(InvalidStandard):
                self.activity(**invalid)
        self.assertIsNone(shared.current())

    def test_two_preexisting_streams_never_resolve_by_newest_date(self):
        for coverage in ("RAPIDO_BEANPOLE", "RAPIDO"):
            versions = Confirmations(".", "LOCAL", SCOPE, "first", coverage)
            draft = versions.preview(standard())
            versions.confirm(draft, reference(draft))
            versions.db.close()
        with self.assertRaises(InvalidStandard):
            self.activity().current()

    def test_incomplete_or_unreadable_history_does_not_allow_a_second_first_version(self):
        activity = self.activity(approved="RAPIDO")
        draft = activity.preview(standard())
        activity.confirm(draft, reference(draft))
        self.db.execute("UPDATE standard_versions SET version=2")
        self.db.commit()
        with self.assertRaises(InvalidStandard):
            activity.preview(standard())
        self.db.execute("UPDATE standard_versions SET version=1, checksum='corrupt'")
        self.db.commit()
        with self.assertRaises(InvalidStandard):
            self.activity().current()
