"""Offline, synthetic diagnostics; no browser login data or network access."""
import hashlib
import importlib.metadata
import sqlite3
import tempfile
from pathlib import Path

from browser_control import BrowserControl
from execution_contract import SCHEMA_PATH

SCHEMA_SHA256 = "f8cf70d6ecf93c8ee5e4183afbe9775c5251e2a1c80e58f2ec3b4d0e353c7374"
REQUIRED_DEPENDENCIES = {"playwright": "1.65.3", "jsonschema": "4.26.0"}


def check_static(schema_path=SCHEMA_PATH, version=importlib.metadata.version):
    actual = hashlib.sha256(Path(schema_path).read_bytes()).hexdigest()
    if actual != SCHEMA_SHA256:
        raise RuntimeError("SCHEMA_INTEGRITY_FAILED")
    for package, expected in REQUIRED_DEPENDENCIES.items():
        if version(package) != expected:
            raise RuntimeError("DEPENDENCY_VERSION_MISMATCH")


def run_self_check():
    check_static()
    with tempfile.TemporaryDirectory() as folder:
        db_path = Path(folder) / "check.db"
        connection = sqlite3.connect(db_path)
        try:
            connection.execute("CREATE TABLE check_value (value INTEGER NOT NULL)")
            connection.execute("INSERT INTO check_value VALUES (1)")
            connection.commit()
            if connection.execute("SELECT value FROM check_value").fetchone() != (1,):
                raise RuntimeError("LOCAL_STORAGE_CHECK_FAILED")
        finally:
            connection.close()
        browser = BrowserControl(folder, headless=True)
        try:
            context = browser.start()
            page = context.new_page()
            page.set_content("<title>synthetic</title>")
            if page.title() != "synthetic":
                raise RuntimeError("BROWSER_CHECK_FAILED")
            page.close()
        finally:
            browser.close()
