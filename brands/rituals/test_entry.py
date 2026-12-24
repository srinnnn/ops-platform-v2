"""Local contract checks. A full ASGI smoke test requires the actual PDF and capture modules."""
from base64 import urlsafe_b64encode
from importlib.util import find_spec
import json
import os
import sys

from fastapi.testclient import TestClient
import httpx
import pytest

from brands.rituals import entry
from p4.core_files import FileArchiveError
from p4.pilot_state import CorePilotState
from p4.rituals_enrollment import SCOPE
from p4.tools.rituals.src.rituals_audit.batch import Catalogue, verify_batch
from p4.tools.rituals.src.rituals_audit.models import StandardRow
from p4.web_authority import CSRF, SESSION


CONFIG = "OPS_FIRST_PILOTS_CONFIG_JSON"
SERVICE = "OPS_BUSINESS_CORE_WORKLOAD_SECRET"
WORKSPACE = SCOPE["workspace_secret_env"]
SIGNER = "OPS_P4_RITUALS_STOP_PROOF_SECRET"
TRUST = "OPS_P4_STOP_PROOF_TRUST_JSON"
SHOPS = {"mini_program": "118", "wechat_shop": "wx" + "a" * 16}


@pytest.fixture
def profile(monkeypatch):
    def offline(*args, **kwargs):
        pytest.fail("unexpected outbound HTTP request")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", offline)
    monkeypatch.setenv("ENV_ORIGIN", "sit")
    monkeypatch.delenv("OPS_AF_HCO_REVIEW_CONFIG_JSON", raising=False)
    monkeypatch.delenv("OPS_P4_CONTAINER_PROFILE", raising=False)
    monkeypatch.setenv("OPS_P4_REQUIRE_PORTABLE_PROOF", "1")
    for i, variable in enumerate((SERVICE, WORKSPACE, SIGNER), 1):
        monkeypatch.setenv(variable, urlsafe_b64encode(bytes([i]) * 32).decode().rstrip("="))
    monkeypatch.setenv(TRUST, json.dumps([{
        "key_id": "test-rituals", "secret_env": SIGNER, "brand_id": SCOPE["brand_id"],
        "application_id": SCOPE["application_id"], "store_id": SCOPE["shop_id"],
    }]))
    config = {"public_origin": "https://public.invalid", "biore_archive_core_origin": "https://core.invalid",
              "review_pilots": [{**SCOPE, "channel_shops": SHOPS.copy()}]}
    monkeypatch.setenv(CONFIG, json.dumps(config))
    return config


@pytest.mark.parametrize("field,value", [
    ("brand_id", "foreign"), ("brand", "foreign"), ("tool", "other"), ("operation", "review"),
    ("application_id", "foreign"), ("shop_id", "other"), ("workspace_secret_env", SERVICE),
    ("channel_shops", {"mini_program": "118"}), ("channel_shops", {**SHOPS, "extra": "123"}),
    ("channel_shops", {**SHOPS, "mini_program": "bad"}), ("channel_shops", {**SHOPS, "wechat_shop": "bad"}),
])
def test_reject_changed_scope(profile, monkeypatch, field, value):
    profile["review_pilots"][0][field] = value
    monkeypatch.setenv(CONFIG, json.dumps(profile))
    with pytest.raises(ValueError, match="INVALID_RITUALS_SCOPE"):
        entry.create_app()


def test_reject_mixed_or_ambiguous_config(profile, monkeypatch):
    row = profile["review_pilots"][0]
    for data in ({**profile, "daily_report": {}}, {**profile, "review_pilots": []},
                 {**profile, "review_pilots": [row, {**row, "tool": "other"}]}):
        monkeypatch.setenv(CONFIG, json.dumps(data))
        with pytest.raises(ValueError, match="INVALID_RITUALS_PROFILE"):
            entry.create_app()
    monkeypatch.setenv(CONFIG, '{"review_pilots":[],' + json.dumps(profile)[1:])
    with pytest.raises(ValueError, match="DUPLICATE"):
        entry.create_app()


@pytest.mark.parametrize("name,value", [
    ("ENV_ORIGIN", "production"), ("OPS_P4_REQUIRE_PORTABLE_PROOF", "0"),
    ("OPS_AF_HCO_REVIEW_CONFIG_JSON", "{}"), ("OPS_P4_CONTAINER_PROFILE", "af-hco-review-shanghai-sit"),
    (SERVICE, ""), (WORKSPACE, ""), (SIGNER, ""), (TRUST, ""),
])
def test_no_local_fallback(profile, monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    with pytest.raises(FileArchiveError if name in (SERVICE, WORKSPACE, SIGNER) else ValueError):
        entry.create_app()


@pytest.mark.parametrize("variable,reused", [(WORKSPACE, SERVICE), (SIGNER, SERVICE), (SIGNER, WORKSPACE)])
def test_no_secret_reuse(profile, monkeypatch, variable, reused):
    monkeypatch.setenv(variable, os.environ[reused])
    with pytest.raises(ValueError, match="SECRET_REUSE"):
        entry.create_app()


def test_reject_foreign_signer(profile, monkeypatch):
    trust = json.loads(os.environ[TRUST])
    trust[0]["store_id"] = "foreign"
    monkeypatch.setenv(TRUST, json.dumps(trust))
    with pytest.raises(ValueError, match="INVALID_STOP_PROOF_TRUST_SCOPE"):
        entry.create_app()
    trust[0].update(store_id=SCOPE["shop_id"], secret_env="OPS_P4_ANF_STOP_PROOF_SECRET")
    monkeypatch.setenv(TRUST, json.dumps(trust))
    with pytest.raises(ValueError, match="INVALID_RITUALS_SIGNER"):
        entry.create_app()


def test_incomplete_installation_cannot_start(profile, monkeypatch):
    clients = []
    make_service = entry.configured_service_transport

    def capture(config):
        service = make_service(config)
        clients.append(service.http)
        return service

    monkeypatch.setattr(entry, "configured_service_transport", capture)
    monkeypatch.setitem(sys.modules, "p4.rituals_pdf", None)
    with pytest.raises(ModuleNotFoundError, match="rituals_pdf"):
        entry.create_app()
    assert len(clients) == 1 and clients[0].is_closed


def test_real_two_channel_price_check():
    row = StandardRow(code="00765432", name="Gift", specification="single", price_minor=1990,
                      channels=list(SHOPS), source_regions=[{
                          "document_sha256": "a" * 64, "page": 1, "bbox": [0, 0, 1, 1],
                          "text": "00765432 CNY 19.90", "method": "text",
                      }], confirmation_note="Checked original")
    pages = {"mini_program": "https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary",
             "wechat_shop": "https://store.weixin.qq.com/shop/goods/list"}
    captures = [Catalogue(
        channel=channel, shop_id=shop, shop_name="Rituals", page_url=pages[channel], adapter_version="test",
        requested_codes=[row.code], complete=True, errors=[], captured_at=1000.0, product_count=1,
        items=[dict(product_id="product", product_title="Gift", sku_id="sku", sku_code=row.code,
                    specification="single", price_minor=row.price_minor, live=True, verified=True, revision="v1")],
    ) for channel, shop in SHOPS.items()]
    assert verify_batch([row], captures, now=1001)["status"] == "PASS"
    captures[1].items[0].price_minor = 199
    assert verify_batch([row], captures, now=1001)["status"] == "FAIL"
    assert verify_batch([row], captures[:1], now=1001)["status"] == "INCOMPLETE"


def test_service_scope_and_permissions(profile):
    if find_spec("p4.rituals_pdf") is None:
        with pytest.raises(ModuleNotFoundError, match="rituals_pdf"):
            entry.create_app()
        pytest.skip("Full ASGI smoke requires the Rituals service components")
    app = entry.create_app()
    ws = app.state.pilot
    prefix = "/api/p4/v1"
    pair = {key: SCOPE[key] for key in ("brand_id", "application_id")}
    shop = {key: SCOPE[key] for key in ("brand_id", "shop_id")}
    grants = []
    calls = []

    def core(request):
        calls.append(request.url.path)
        assert request.url.host == "core.invalid" and request.method == "GET"
        if request.url.path.endswith("/me"):
            return httpx.Response(200, json={"employee_id": "tester"})
        assert request.url.path == "/api/core/v1/me/permissions"
        assert dict(request.url.params) == {**pair, "module_id": "P4"}
        return httpx.Response(200, json={
            "employee_id": "tester", "brand_id": pair["brand_id"],
            "permissions": [{"module_id": "P4", "application_id": pair["application_id"], "action": action}
                            for action in grants],
        })

    ws.authority.transport = httpx.MockTransport(core)
    with TestClient(app, base_url=profile["public_origin"]) as client:
        assert isinstance(ws.state, CorePilotState) and not ws.service.http.is_closed
        assert list(ws.scopes.values()) == profile["review_pilots"]
        assert client.get("/api/health").json() == {
            "status": "ok", "service": "p4", "portable_stop_proof": {"rituals": True},
        }
        paths = {route.path for route in app.routes}
        assert {prefix + "/rituals/" + suffix for suffix in (
            "pdf-inspection", "pdf-confirmation", "tasks/{tid}/resume", "tasks/{tid}/collector-result",
        )} <= paths
        assert not any(tag in path for tag in ("anf", "bape", "rapido", "columbia", "/schedule", "/input/prepared")
                       for path in paths)
        for route in ("/pilot-shops", "/tasks", "/device"):
            fields = {**pair, **shop}
            for key in fields:
                assert client.get(prefix + route, params={**fields, key: "foreign"}).status_code == 404
                duplicated = [(key, "foreign"), *fields.items()]
                assert client.get(prefix + route, params=duplicated).status_code == 404
            assert client.get(prefix + route, params=pair).status_code == 401
        inspect = prefix + "/rituals/pdf-inspection"
        assert client.post(inspect, params={**shop, "shop_id": "foreign"}).status_code == 404
        assert client.post(inspect, params=shop).status_code == 401
        client.cookies.set(SESSION, "local-test")
        client.cookies.set(CSRF, "synthetic")
        assert client.post(inspect, params=shop).status_code == 403
        assert not calls
        client.headers.update({"Origin": profile["public_origin"], "X-CSRF-Token": "synthetic"})
        assert client.get(prefix + "/pilot-shops", params=pair).status_code == 403
        grants.extend(["view", "execute"])
        assert client.get(prefix + "/pilot-shops", params=pair).json() == {
            "items": [{"shop_id": shop["shop_id"], "label": shop["shop_id"]}]}
        assert client.post(inspect, params=shop).json() == {"detail": "PERMISSION_DENIED"}
        grants.append("file.upload")
        assert client.post(inspect, params=shop).status_code == 415
    assert ws.service.http.is_closed
