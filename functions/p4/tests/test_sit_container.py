from fastapi import FastAPI
from fastapi.testclient import TestClient

from p4.sit_container import SharedApplications


def fixture(path, app):
    application = FastAPI()

    @application.get(path)
    def endpoint():
        return {"application": app}

    return application


def test_one_listener_preserves_v2_and_dispatches_new_application_prefixes():
    current = fixture("/api/p4/v2/tasks", "biore-review")
    pilot = fixture("/api/p4/v1/tasks", "p4-pilots")
    p1 = fixture("/p1/biore/test", "biore-report")
    with TestClient(SharedApplications(current, review_pilots=pilot, daily_report=p1)) as client:
        for path, app in [
            ("/api/p4/v2/tasks", "biore-review"),
            ("/api/p4/v1/tasks", "p4-pilots"),
            ("/p1/biore/test", "biore-report"),
        ]:
            assert client.get(path).json() == {"application": app}
        assert client.get("/api/core/v1/me").status_code == 404
    with TestClient(SharedApplications(current, daily_report=p1)) as client:
        assert client.get("/api/p4/v1/tasks").status_code == 503
        assert client.get("/api/p4/v2/tasks").json() == {"application": "biore-review"}
