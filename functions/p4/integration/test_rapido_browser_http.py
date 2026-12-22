"""Desk and extension worker with real loopback HTTP, synthetic merchant DOM only."""

from html import escape
import json
from pathlib import Path
import subprocess
from urllib.parse import parse_qs

from p4.integration.test_rapido_platform_http import capture, catalog, confirm, manual, post, real_core
from p4.integration.three_brand_http import functions_server, json_result, session_client
from p4.tests.test_rapido_readonly import edit
from rapido_platform import P3, P4, READER

BRIDGE = Path(__file__).resolve().parents[3] / "frontend/anf-extension/fixtures/rapido-promotion-bridge.mjs"
SUBJECT = '<span class="login_brand">三星法绅</span>'
LIST = "/inno/promotion_rule.php"


def merchant_pages(detail=False):
    activities = catalog()["activities"]
    labels = {"AMOUNT_OFF": "商品金额", "QUANTITY_DISCOUNT": "商品数量"}
    rows = "".join(
        f'<tr><td>{a["name"]}</td><td>{labels[a["kind"]]}</td><td>开启</td>'
        f'<td>{a["starts_at"]}</td><td>{a["ends_at"]}</td>'
        f'<td><a href="?act=edit&amp;rule_id={a["rule_id"]}">编辑</a></td></tr>' for a in activities
    )
    listing = SUBJECT + f'<div id="listDiv"><table>{rows}</table><span id="totalRecords">3</span>' \
        '<input id="pageSize" value="3"><span id="pageCurrent">1</span><span id="totalPages">1</span></div>'
    if not detail:
        return [listing]

    data = capture("58")
    packet, evidence = data["packet"], data["evidence"]
    edit(packet, "is_allow_coupon", checked=False)
    fields = []
    for item in packet["before"]["fields"]:
        kind = "radio" if item["name"] == "is_all_goods" else "checkbox" if item["checked"] is not None else "text"
        checked = " checked" if item["checked"] else ""
        fields.append(f'<input name="{item["name"]}" type="{kind}" value="{escape(item["value"])}"{checked}>')
    form = SUBJECT + '<form id="rule_form">' + "".join(fields) + "</form>"
    selected = packet["selection"]
    goods = {k: selected[k] for k in ("error", "count", "goods_obj")}
    goods["content"] = "".join(
        f'<li><input type="checkbox" checked name="rule_goods_id" goods_id="{r["id"]}" value="{r["id"]}">'
        f'<div class="cont">{title}</div><p>货号：{r["code"]}</p></li>'
        for r, title in zip(selected["rows"], ("RAPIDO", "BEANPOLE"), strict=True)
    )
    options = [{"goods_brand_name": name, "goods_brand_id": code}
               for name, code in zip(("RAPIDO", "BEANPOLE", "BEANPOLE SPORT"), evidence["filters"], strict=True)]
    brands = SUBJECT + f'<script>var optionsListJSON = `{json.dumps(options)}`;</script>'
    stats = []
    for stat in evidence["stats"]:
        hits = "".join(
            f'<tr><td><input name="checkboxes[]" value="{r["id"]}"></td><td></td><td></td><td>{r["code"]}</td></tr>'
            for r in stat["sample"]
        )
        stats.append({"error": 0, "content": f"<table>{hits}</table>",
                      "filter": {"goods_brand_id": stat["brand"], "brand_id": "66", "page": 1,
                                 "record_count": stat["count"], "page_size": 10}})
    return [listing, form, goods, brands, *stats, form]


def run_bridge(core, reader, config):
    """Relay only the desk's known paths, using the existing in-memory test clients."""
    operations = []
    with subprocess.Popen(["node", str(BRIDGE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
        def send(value):
            child.stdin.write(json.dumps(value).encode() + b"\n")
            child.stdin.flush()

        try:
            send(config)
            for line in child.stdout:
                request = json.loads(line)
                op = request["op"]
                if op == "done":
                    child.stdin.close()
                    assert child.wait(timeout=10) == 0
                    return operations, request
                operations.append(op)
                if op == "me":
                    response = core.get("/api/core/v1/me")
                    identity = json_result(response)
                    body = {k: identity[k] for k in ("status", "employee_id")}
                else:
                    assert op in ("claim", "complete", "fail")
                    assert request["body"]["task_id"] == config["task_id"]
                    response = reader.post(READER + op, json=request["body"])
                    body = json_result(response)
                send({"status": response.status_code, "body": body})
            raise AssertionError("Extension stopped before its final receipt")
        finally:
            if child.poll() is None:
                child.kill()


def read_task(employee, core, reader, module, *, detail=False, wrong=False):
    base = P3 if module == "p3" else P4
    action = "promotion-observation" if detail else "activities"
    ref = {"task_id": post(employee, base + action, rule="58" if detail else None, status=202)["task_id"]}
    assert post(employee, READER + "status", ref, status=202)["task_id"] == ref["task_id"]
    operations, result = run_bridge(core, reader, {
        **ref, "module": module, "wrongSubject": wrong, "responses": [] if wrong else merchant_pages(detail),
    })
    queries = result["queries"]
    assert operations == ["me", "claim", "me", "fail" if wrong else "complete"]
    assert result["phases"] == ["claimed", "failed" if wrong else "sent"]
    if wrong:
        assert queries == []
        return post(employee, READER + "status", ref, status=422)
    if detail:
        form = ["GET", LIST + "?act=edit&rule_id=58"]
        assert [q[:2] for q in queries] == [
            ["GET", LIST], form, ["POST", LIST + "?act=goods_query"], ["GET", "/inno/goods.php?act=list"],
            *([["POST", "/inno/goods.php?is_ajax=1"]] * 4), form,
        ]
        assert parse_qs(queries[2][2], keep_blank_values=True) == {
            "goods_ids": ['{"7":"7","19":"19"}'], "keyword": [""], "show_select": ["1"],
        }
        for q, code in zip(queries[4:8], ("0", "190", "220", "221"), strict=True):
            fields = parse_qs(q[2])
            assert fields["act"] == ["query"] and fields["goods_brand_id"] == [code]
            assert fields["keyword"] == ["0019,CaseX"]
    else:
        assert queries == [["GET", LIST, None]]
    report = post(employee, READER + "status", ref)
    assert report["task_id"] == ref["task_id"] and report["mode"] == "PLATFORM"
    return report


def test_rapido_browser_http(tmp_path):
    with real_core(tmp_path) as manifest, functions_server(manifest) as (origin, _), \
            session_client(manifest["core_url"], manifest["sessions"]["user"]) as core, \
            session_client(origin, manifest["sessions"]["user"]) as reader, \
            session_client(origin, manifest["sessions"]["user"]) as employee:
        employee.headers["X-Rapido-Employee"] = "user"
        for module in ("p3", "p4"):
            result = read_task(employee, core, reader, module)
            assert [a["rule_id"] for a in result["activities"]] == ["57", "58", "59"]
        standard = confirm(employee, post(employee, P3 + "manual", manual(), rule="58")["record"])
        report = read_task(employee, core, reader, "p4", detail=True)
        assert report["outcome"] == "UNKNOWN" and report["brand_evidence"]["verified"]
        comparison = report["comparison"]
        assert comparison["record"] == standard
        assert {"使用优惠券", "参加品牌"} <= {d["field"] for d in comparison["differences"]}
        assert comparison["missing_codes"] == ["SYNTHETIC"]
        assert comparison["extra_codes"] == comparison["excluded_selected"] == ["CaseX"]
        failed = read_task(employee, core, reader, "p4", detail=True, wrong=True)
        assert failed["error"]["code"] == "MISMATCH"
        assert post(employee, P4 + "promotion-history", rule="58")["reports"] == [report]
