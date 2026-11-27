import base64
from contextlib import ExitStack
import json
import os
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient

from p1_platform import gateway
from p4 import cli, sit_container
from p4.sit_container import configured_pilot_workspaces, first_pilots_profile


def secret(number):
    return base64.urlsafe_b64encode(bytes([number]) * 32).decode().rstrip("=")


def test_first_pilot_profile_retains_the_released_biore_transport():
    base = {"mode": "biore_web", "public_origin": "https://portal.example.invalid",
            "biore_archive_core_origin": "https://portal.example.invalid"}
    daily = {"brand_id": "biore", "application_id": "p1-biore-daily-report"}
    config = first_pilots_profile(base, json.dumps({"daily_report": daily}))
    assert all(config[key] == value for key, value in base.items())
    assert config["daily_report"] == {**daily, "core_origin": base["public_origin"],
                                       "config_root": "/app/biore/config"}
    with pytest.raises(ValueError, match="INVALID_FIRST_PILOTS_CONFIG"):
        first_pilots_profile(base, json.dumps({"daily_report": daily, "public_origin": "https://other.invalid"}))


def test_pilot_workspace_credentials_are_scoped_for_each_brand(monkeypatch):
    app = "p4-anf-hco-review"
    anf = {"brand_id": "anf", "application_id": app, "workspace_secret_env": "OPS_P4_ANF_WORKSPACE_SECRET"}
    hco = {"brand_id": "hco", "application_id": app, "workspace_secret_env": "OPS_P4_HCO_WORKSPACE_SECRET"}
    service = SimpleNamespace(http=object(), workload_bearer=lambda: secret(0))
    monkeypatch.setenv(anf["workspace_secret_env"], secret(1))
    monkeypatch.setenv(hco["workspace_secret_env"], secret(2))
    clients = configured_pilot_workspaces([anf, {**anf, "shop_id": "shop-2"}, hco], service, secret(3))
    assert set(clients) == {("anf", app), ("hco", app)}
    assert clients["anf", app].bearer() != clients["hco", app].bearer()
    monkeypatch.setenv(hco["workspace_secret_env"], secret(1))
    with pytest.raises(ValueError, match="P4_WORKSPACE_SECRET_REUSE"):
        configured_pilot_workspaces([anf, hco], service, secret(3))


@pytest.fixture
def proof_profile(monkeypatch, tmp_path):
    base = tmp_path / "biore-web-shanghai-sit.json"
    origin = "https://portal.example.invalid"
    base.write_text(json.dumps({
        "mode": "biore_web", "public_origin": origin, "biore_archive_core_origin": origin,
    }), encoding="utf-8")
    pilots = json.loads((Path(__file__).parents[2] / "delivery/p4/first-pilots-ci.json").read_text())["review_pilots"]
    monkeypatch.setattr(cli, "Path", lambda _: base)
    monkeypatch.setattr("sys.argv", ["p4.cli", "--container", "--first-pilots-from-env"])
    monkeypatch.setenv("ENV_ORIGIN", "sit")
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps({"review_pilots": pilots}))
    monkeypatch.setenv("OPS_P4_BIORE_WORKSPACE_SECRET", secret(1))
    monkeypatch.delenv("OPS_P4_REQUIRE_PORTABLE_PROOF", raising=False)
    monkeypatch.delenv("OPS_P4_STOP_PROOF_TRUST_JSON", raising=False)
    transport = SimpleNamespace(http=object(), workload_bearer=lambda: secret(0), close=lambda: None)
    monkeypatch.setattr(cli, "configured_service_transport", lambda _: transport)
    trust = {}
    for index, pilot in enumerate(pilots, start=2):
        brand = pilot["brand"]
        monkeypatch.setenv(pilot["workspace_secret_env"], secret(index))
        key_env = f"OPS_P4_{brand}_STOP_PROOF_SECRET"
        monkeypatch.setenv(key_env, secret(index + 3))
        trust[brand] = {
            "key_id": f"test-{brand}", "brand_id": pilot["brand_id"], "application_id": pilot["application_id"],
            "store_id": pilot["shop_id"], "secret_env": key_env,
        }
    listeners = []
    monkeypatch.setattr(uvicorn, "run", lambda app, **_: listeners.append(app))
    return pilots, trust, listeners


@pytest.mark.parametrize("mode, expected", [
    (None, {"status": "ok", "service": "p4"}),
    ("0", {"status": "ok", "service": "p4", "portable_stop_proof": {"anf": False, "hco": False, "bape": False}}),
])
def test_first_pilot_listener_health_mode(proof_profile, monkeypatch, mode, expected):
    _, _, listeners = proof_profile
    if mode is not None:
        monkeypatch.setenv("OPS_P4_REQUIRE_PORTABLE_PROOF", mode)

    cli.main()

    with TestClient(listeners[0]) as client:
        response = client.get("/api/health")
        assert response.status_code == 200
        assert response.json() == expected
        if mode is not None:
            assert response.headers["cache-control"] == "no-store"


def test_required_proof_blocks_missing_store_and_allows_anf_bape_without_hco(
    proof_profile, monkeypatch, capsys,
):
    pilots, trust, listeners = proof_profile
    monkeypatch.setenv("OPS_P4_REQUIRE_PORTABLE_PROOF", "1")
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps([trust["ANF"], trust["BAPE"]]))
    extra_anf = {**pilots[0], "shop_id": "another-anf-shop"}
    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps({"review_pilots": [*pilots, extra_anf]}))

    with pytest.raises(SystemExit, match="2"):
        cli.main()
    assert "P4_PORTABLE_PROOF_NOT_READY" in capsys.readouterr().err
    assert listeners == []

    monkeypatch.setenv("OPS_FIRST_PILOTS_CONFIG_JSON", json.dumps({"review_pilots": pilots}))
    cli.main()
    with TestClient(listeners[0]) as client:
        assert client.get("/api/health").json()["portable_stop_proof"] == {"anf": True, "hco": False, "bape": True}


def test_required_proof_rejects_cross_scope_signer(proof_profile, monkeypatch):
    _, trust, listeners = proof_profile
    monkeypatch.setenv("OPS_P4_REQUIRE_PORTABLE_PROOF", "1")
    cross_scope = {**trust["ANF"], "store_id": trust["HCO"]["store_id"]}
    monkeypatch.setenv("OPS_P4_STOP_PROOF_TRUST_JSON", json.dumps([cross_scope, trust["BAPE"]]))

    with pytest.raises(ValueError, match="INVALID_STOP_PROOF_TRUST_SCOPE"):
        cli.main()
    assert listeners == []


def test_proof_mode_rejects_invalid_setting(proof_profile, monkeypatch, capsys):
    _, _, listeners = proof_profile
    monkeypatch.setenv("OPS_P4_REQUIRE_PORTABLE_PROOF", "true")

    with pytest.raises(SystemExit, match="2"):
        cli.main()
    assert "OPS_P4_REQUIRE_PORTABLE_PROOF must be 0 or 1" in capsys.readouterr().err
    assert listeners == []


def test_daily_worker_ready_before_gateway_exposure(monkeypatch, tmp_path):
    isolated_env = {**os.environ, "OPS_P4_BAPE_WORKSPACE_SECRET": secret(4),
                    "OPS_P1_BIORE_WORKSPACE_SECRET": secret(5)}
    monkeypatch.setattr(sit_container.os, "environ", isolated_env)
    app = object()
    monkeypatch.setattr(gateway, "create_app", lambda: app)
    calls = []
    process = SimpleNamespace(poll=lambda: None, terminate=lambda: calls.append("stop"), wait=lambda **_: None)

    def start(command, env):
        assert env["P1_WORKSPACE_STORAGE"] == "core"
        assert env["OPS_P1_BIORE_WORKSPACE_SECRET"] == secret(5)
        assert "OPS_P4_BAPE_WORKSPACE_SECRET" not in env
        routing = json.loads(Path(env["P1_ROUTES_FILE"]).read_text())
        assert routing[0]["upstream"] == "http://127.0.0.1:8002"
        calls.append("start")
        return process

    def probe(request):
        assert str(request.url) == "http://127.0.0.1:8002/api/health"
        calls.append("ready")
        return httpx.Response(200, json={"status": "ok"})

    client = httpx.Client(transport=httpx.MockTransport(probe))
    monkeypatch.setattr(sit_container.subprocess, "Popen", start)
    monkeypatch.setattr(sit_container.httpx, "Client", lambda **_: client)
    with ExitStack() as resources:
        found = sit_container.start_daily_report("https://portal.example.invalid", {
            "core_origin": "https://portal.example.invalid", "brand_id": "biore",
            "application_id": "p1-biore-daily-report", "config_root": str(tmp_path),
        }, resources)
        assert found is app and calls == ["start", "ready"]
    assert calls == ["start", "ready", "stop"]
