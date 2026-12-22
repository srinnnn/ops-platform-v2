from copy import deepcopy
from unittest import TestCase

from fastapi import HTTPException

from p1_tb_weekly.contract import PROJECT, WIDGET, check_rules, latest, validate_capture, week
from p1_tb_weekly.engine import DEFAULT_RULES, HEADERS


class WeeklyContract(TestCase):
    def setUp(self):
        self.run = {"job_id": "task", "report_date": "2023-12-31", "end": "2024-01-06", "rules": DEFAULT_RULES}
        days = ["2023-12-31", *[f"2024-01-0{day}" for day in range(1, 7)]]
        self.rows = [[day, "渠道", 1267, "001", 10] + [0] * 19 for day in days]
        self.packet = {"project": PROJECT, "task_id": "task", "start": "2023-12-31", "end": "2024-01-06",
                       "headers": HEADERS["uv"], "widget": WIDGET["uv"], "total": 7,
                       "page_size": 2000, "terminal_page": 2, "pages": [{"page": 1, "rows": self.rows}]}

    def test_single_closed_week_only(self):
        self.assertEqual(week("2023-12-31"), "2024-01-06")
        self.assertEqual(week("1900-01-07"), "1900-01-13")
        self.assertEqual(latest().weekday(), 6)
        for value in ("1899-12-31", "2024-01-01", "20231231", "2099-01-04", None, ["2023-12-31"]):
            with self.subTest(value=value), self.assertRaises(HTTPException):
                week(value)

    def test_exact_task_date_widget_and_schema(self):
        self.rows[0][5] = None
        rows = validate_capture("uv", self.packet, self.run)
        self.assertEqual(rows[0][2:7], [1267, "001", 10, None, 0])
        for field, bad in dict(project="其他项目", start="2023-12-24", end="2024-01-13",
                               second_week="2024-01-07", total=8, page_size=3, terminal_page=3,
                               headers=HEADERS["uv"][::-1], widget=WIDGET["paid"], task_id="another").items():
            with self.subTest(field=field), self.assertRaises(HTTPException):
                validate_capture("uv", {**self.packet, field: bad}, self.run)

    def test_reject_incomplete_duplicated_or_misordered_pages(self):
        for pages in ([self.rows[:-1]], [self.rows + self.rows[-1:]], [self.rows[:4], self.rows[4:]],
                      [self.rows + [["2024-01-07", *self.rows[0][1:]]]], [self.rows[:6] + [self.rows[6][:-1]]]):
            bad = {**self.packet, "pages": [{"page": i+1, "rows": rows} for i, rows in enumerate(pages)],
                   "terminal_page": len(pages)+1, "total": sum(map(len, pages))}
            with self.assertRaises(HTTPException):
                validate_capture("uv", bad, self.run)
        bad = deepcopy(self.packet)
        bad["pages"][0]["page"] = 2
        with self.assertRaises(HTTPException):
            validate_capture("uv", bad, self.run)

    def test_rule_ambiguity(self):
        self.assertEqual(check_rules(DEFAULT_RULES), DEFAULT_RULES)
        for bad in ([], DEFAULT_RULES * 2, [{"prefix": " ", "channel": "渠道"}],
                    [{"prefix": "渠道", "channel": "总计"}], [{"prefix": "渠道", "channel": "（空白）"}]):
            with self.assertRaises(HTTPException):
                check_rules(bad)
