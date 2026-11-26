from fastapi.testclient import TestClient

from p4.cli import enable_container_health
from p4.platform import create_app


def test_container_exposes_health_but_keeps_synthetic_routes_on_loopback(tmp_path):
    app = create_app("http://127.0.0.1:9", tmp_path, {})
    enable_container_health(app)
    try:
        with TestClient(app, client=("192.0.2.1", 54321)) as remote:
            response = remote.get("/api/health")
            assert response.status_code == 200 and response.json() == {"status": "ok", "service": "p4"}
            response = remote.get("/openapi.json", headers={"Host": "127.0.0.1", "X-Forwarded-For": "127.0.0.1"})
            assert response.status_code == 403 and response.json()["detail"] == "LOCAL_CLIENT_REQUIRED"
        with TestClient(app, client=("127.0.0.1", 54321)) as loopback:
            assert loopback.get("/openapi.json").status_code == 200
    finally:
        app.state.store.db.close()
