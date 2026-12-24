import hashlib
from io import BytesIO
from zipfile import ZipFile
import json

from fastapi import HTTPException
from fastapi.testclient import TestClient

from p4.web_authority import BRAND
from p4.web_review import create_web_app


def write_catalog(directory):
    """Supply inert test input with the two existing archive formats."""
    directory.mkdir()
    items = []
    for component, version, members in (
        ("biore-worker", "0.5.24", {"BioreReview.exe": b"fixture", "Enable-BioreAssistant.ps1": b"# fixture"}),
        ("biore-chrome", "0.5.23", {"worker.js": b"// fixture", "popup.js": b"// fixture",
                                    "manifest.json": b'{"version":"0.5.23"}'}),
    ):
        stream = BytesIO()
        with ZipFile(stream, "w") as archive:
            for name, content in members.items():
                archive.writestr(name, content)
        data = stream.getvalue()
        digest = hashlib.sha256(data).hexdigest()
        (directory / (digest + ".zip")).write_bytes(data)
        items.append({"id": component, "version": version, "sha256": digest, "size": len(data)})
    (directory / "catalog.json").write_text(json.dumps({"brand_id": BRAND, "items": items}), encoding="utf-8")


def test_toolkit_catalog_checks_scope_contents_and_access(tmp_path):
    class Authority:
        allowed = True

        def employee(self, request, action):
            assert action == "view"
            if not self.allowed:
                raise HTTPException(403)
            return "employee"

    auth = Authority()
    packages = tmp_path / "catalog"
    app = create_web_app(tmp_path / "p4", auth, toolkit_directory=packages)
    with TestClient(app) as client:
        path = "/api/p4/v2/toolkits"
        url = path + "?brand_id=" + BRAND
        pending = client.get(url).json()["items"]
        assert len(pending) == 2 and all(not r["available"] for r in pending)
        assert client.get(path + "?brand_id=other").status_code == 403
        write_catalog(packages)
        tools = client.get(url).json()["items"]
        assert {t["id"] for t in tools} == {"biore-chrome", "biore-worker"}
        for tool in tools:
            data = client.get(tool["path"])
            assert data.status_code == 200 and len(data.content) == tool["size"]
            assert hashlib.sha256(data.content).hexdigest() == tool["sha256"]
            if tool["id"] == "biore-worker":
                with ZipFile(BytesIO(data.content)) as package:
                    assert set(package.namelist()) == {"BioreReview.exe", "Enable-BioreAssistant.ps1"}
        (packages / (tools[0]["sha256"] + ".zip")).write_bytes(b"corrupted")
        assert client.get(tools[0]["path"]).status_code == 503
        auth.allowed = False
        assert client.get(url).status_code == 403
        assert client.get(tools[1]["path"]).status_code == 403
    app.state.store.db.close()
