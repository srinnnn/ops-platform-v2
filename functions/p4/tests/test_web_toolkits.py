import hashlib
from io import BytesIO
from zipfile import ZipFile
import json
from pathlib import Path
import runpy

from fastapi import HTTPException
from fastapi.testclient import TestClient

from p4.web_authority import BRAND
from p4.web_review import create_web_app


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
        native = tmp_path / "native"
        extension = tmp_path / "extension"
        native.mkdir()
        extension.mkdir()
        (native / "BioreReview.exe").write_bytes(b"isolated package fixture")
        for name in ("worker.js", "popup.js"):
            (extension / name).write_text("// fixture")
        (extension / "manifest.json").write_text(json.dumps({"version": "0.5.23"}))
        root = Path(__file__).resolve().parents[2]
        runpy.run_path(str(root / "delivery/p4/package-toolkit.py"))["pack"](native, extension, packages)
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
