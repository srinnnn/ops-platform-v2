"""Build an unsigned SIT connection candidate in a new output directory."""
import argparse
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
from version import VERSION, DELIVERY_MODE

ROOT = Path(__file__).resolve().parent
SCHEMA = ROOT.parent / "backend" / "docs" / "execution-envelope.schema.json"


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def source_snapshot():
    files = sorted(path for path in ROOT.rglob("*") if path.is_file() and "__pycache__" not in path.parts
                   and (path.suffix in (".py", ".md") or path.name.startswith("requirements") or path.parent==ROOT/"assets"))
    return {path.relative_to(ROOT).as_posix(): digest(path) for path in files}


def verify_locked_versions():
    result = {}
    for line in (ROOT / "requirements-lock.txt").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        spec = line.split()[0]
        name, expected = spec.split("==", 1)
        if importlib.metadata.version(name) != expected:
            raise RuntimeError("build dependency differs from lock: " + name)
        result[name] = expected
    return result


def build(output):
    output = Path(output)
    if os.name != "nt" or not output.is_absolute():
        raise ValueError("Windows build requires an absolute output directory")
    output.mkdir(parents=True, exist_ok=False)
    snapshot = source_snapshot()
    schema_before = digest(SCHEMA)
    if schema_before != "f8cf70d6ecf93c8ee5e4183afbe9775c5251e2a1c80e58f2ec3b4d0e353c7374":
        raise RuntimeError("Core schema differs from the recorded frozen structure")
    dependencies = verify_locked_versions()
    subprocess.run([sys.executable, "-m", "pip", "check"], check=True)
    common = [sys.executable, "-m", "PyInstaller", "--onefile", "--windowed"]
    client_dir = output / "client"
    subprocess.run(common + ["--collect-all", "playwright", "--collect-all", "jsonschema", "--add-data", str(ROOT/"assets")+";assets",
                   "--add-data", str(SCHEMA) + ";backend/docs", "--name", "OpsEmployeeAgent",
                   "--distpath", str(client_dir), "--workpath", str(output / "client-work"),
                   "--specpath", str(output), str(ROOT / "app.py")], check=True, cwd=ROOT)
    client = client_dir / "OpsEmployeeAgent.exe"
    staging = output / "agent.exe"
    shutil.copyfile(client, staging)
    if digest(staging) != digest(client):
        raise RuntimeError("client staging hash mismatch")
    setup_dir = output / "installer"
    subprocess.run(common + ["--paths", str(ROOT), "--add-data", str(staging) + ";.", "--add-data", str(ROOT/"assets")+";assets",
                   "--name", "OpsEmployeeAgentSetup", "--distpath", str(setup_dir),
                   "--workpath", str(output / "installer-work"), "--specpath", str(output),
                   str(ROOT / "packaging" / "installer.py")], check=True, cwd=ROOT)
    if source_snapshot() != snapshot or digest(SCHEMA) != schema_before:
        raise RuntimeError("source changed during build; artifacts are not eligible for delivery")
    setup = setup_dir / "OpsEmployeeAgentSetup.exe"
    archive = output / "source-snapshot.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as target:
        for name in snapshot:
            entry = zipfile.ZipInfo("employee-agent/" + name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(entry, (ROOT / name).read_bytes())
        entry = zipfile.ZipInfo("backend/docs/execution-envelope.schema.json", (1980, 1, 1, 0, 0, 0))
        entry.compress_type = zipfile.ZIP_DEFLATED
        target.writestr(entry, SCHEMA.read_bytes())
    if source_snapshot() != snapshot or digest(SCHEMA) != schema_before:
        raise RuntimeError("source changed while archiving; artifacts are not eligible for delivery")
    manifest = {"version": VERSION, "mode": DELIVERY_MODE, "signed": False,
                "source_files": snapshot, "dependencies": dependencies, "schema_sha256": digest(SCHEMA),
                "source_archive_sha256": digest(archive), "client_sha256": digest(client), "installer_sha256": digest(setup)}
    (output / "build-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build a new unsigned SIT device connection candidate")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    build(args.output)
