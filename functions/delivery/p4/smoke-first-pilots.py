"""Check the deployed P4 startup and anonymous routes over an isolated loopback."""

from io import BytesIO
import json
import os
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import ProxyHandler, Request, build_opener

from openpyxl import Workbook


ORIGIN = "http://127.0.0.1:8080"
PILOT_API = "/api/p4/v1"
OPENER = build_opener(ProxyHandler({}))


def check(path, expected_status, expected_detail=None, *, body=None, headers=None):
    req = Request(ORIGIN + path, data=body, headers=headers or {})
    try:
        with OPENER.open(req, timeout=3) as res:
            status = res.status
            data = json.load(res)
    except HTTPError as res:
        with res:
            status = res.code
            data = json.load(res)
    if status != expected_status or (expected_detail is not None and data.get("detail") != expected_detail):
        raise RuntimeError(f"{req.get_method()} {path} returned {status}; expected {expected_status}")
    return data


def inspection_body(scope, boundary):
    source = BytesIO()
    workbook = Workbook()
    workbook.active.append(["PLU", "target"])
    workbook.active.append(["SYNTHETIC", 10])
    workbook.save(source)
    workbook.close()
    fields = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{scope[name]}\r\n'.encode()
        for name in ("brand_id", "application_id", "shop_id")
    )
    head = f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.xlsx"\r\n'
    head += "Content-Type: application/octet-stream\r\n\r\n"
    return fields + head.encode() + source.getvalue() + f"\r\n--{boundary}--\r\n".encode()


def main():
    scopes = {row["brand"]: row for row in json.loads(os.environ["OPS_FIRST_PILOTS_CONFIG_JSON"])["review_pilots"]}
    if set(scopes) != {"ANF", "HCO", "BAPE"} or os.getuid() == 0:
        raise RuntimeError("Expected three P4 fixture scopes in a non-root startup")
    health = check("/api/health", 200)
    if health != {"status": "ok", "service": "p4"}:
        raise RuntimeError("Unexpected P4 health response")
    for scope in scopes.values():
        query = urlencode({"brand_id": scope["brand_id"], "application_id": scope["application_id"]})
        check(PILOT_API + "/device?" + query, 401, "UNAUTHENTICATED")
    check("/api/p4/v2/tasks", 401, "UNAUTHENTICATED")
    check("/p1/", 503, "P1_PILOT_NOT_CONFIGURED")
    path = PILOT_API + "/bape/price-verifications/inspection"
    check(path, 422, body=b"")
    boundary = "p4-isolated-smoke"
    check(path, 401, "UNAUTHENTICATED", body=inspection_body(scopes["BAPE"], boundary),
          headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    print(json.dumps({"health": 200, "ANF_v1": 401, "HCO_v1": 401, "BAPE_v1_device": 401,
                      "BAPE_v1_form_required": 422, "BAPE_v1_multipart": 401, "Biore_v2": 401, "P1_disabled": 503}))


if __name__ == "__main__":
    main()
