"""Build the Windows P4 pilot adapter from committed files and locked wheels."""

import argparse
import ast
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[2]
PYTHON_MODULES = (
    "__init__", "adapters", "agent", "anf_archive", "archive_sources", "bape_employee", "bape_collector", "bape_pilot",
    "bape_release", "bape_sidecar", "bape_stop_receipts", "brand_capture_bridge", "biore_archive_worker", "biore_handoff", "core_files", "file_archive",
    "pilot_worker", "platform", "portable_review", "web_authority", "web_device_worker", "web_employee",
    "audit", "biore_archive", "external_archive", "rituals_archive", "native_host", "runtime",
)
WHEELS = {
    "anyio": "anyio-4.16.0-py3-none-any.whl",
    "certifi": "certifi-2026.11.20-py3-none-any.whl",
    "httpcore": "httpcore-1.0.9-py3-none-any.whl",
    "httpx": "httpx-0.27.0-py3-none-any.whl",
    "sniffio": "sniffio-1.3.1-py3-none-any.whl",
}
RUNTIME = "delivery/p4/runtime"
DESKTOP = "delivery/p4/pilot-desktop"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def module_constant(source, name):
    for statement in ast.parse(source).body:
        if isinstance(statement, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == name for target in statement.targets
        ):
            return ast.literal_eval(statement.value)
    raise ValueError("P4_RUNTIME_METADATA_MISSING")


def collect(commit):
    def committed(path):
        return git("show", f"{commit}:{path}")

    files = {f"p4/{name}.py": committed(f"p4/{name}.py") for name in PYTHON_MODULES}
    for filename in ("run.py", "README.md", "Install-P4ReviewLink.ps1"):
        files[filename] = committed(f"{DESKTOP}/{filename}")
    checksums = {
        path: digest for digest, path in
        (line.split() for line in committed(f"{RUNTIME}/SHA256SUMS").decode("ascii").splitlines() if line.strip())
    }
    for package, wheel in WHEELS.items():
        path = f"wheels/{wheel}"
        raw = committed(f"{RUNTIME}/{path}")
        if sha256(raw).hexdigest() != checksums.get(path):
            raise ValueError(f"P4_RUNTIME_WHEEL_HASH_MISMATCH {wheel}")
        metadata = wheel.split("-py3-")[0] + ".dist-info"
        with ZipFile(BytesIO(raw)) as archive:
            for entry in archive.infolist():
                member = PurePosixPath(entry.filename)
                if (entry.is_dir() or not member.parts or member.parts[0] not in (package, metadata)
                        or member.as_posix() != entry.filename or ".." in member.parts
                        or "\\" in entry.filename or ":" in entry.filename
                        or stat.S_ISLNK(entry.external_attr >> 16)):
                    raise ValueError(f"P4_RUNTIME_WHEEL_INVALID_MEMBER {wheel}")
                output = f"vendor/{member}"
                if output in files:
                    raise ValueError(f"P4_RUNTIME_WHEEL_DUPLICATE_MEMBER {wheel}")
                files[output] = archive.read(entry)
    return files


def add_v24_runtime(files, package):
    release_source = files["p4/bape_release.py"]
    expected_manifests = {
        module_constant(release_source, "SIT_MANIFEST_SHA256"),
        module_constant(release_source, "CURRENT_ACCOUNT_MANIFEST_SHA256"),
    }
    with ZipFile(package) as source:
        raw = source.read("package-manifest.json")
        if sha256(raw).hexdigest() not in expected_manifests:
            raise ValueError("P4_V24_SIT_MANIFEST_MISMATCH")
        manifest = json.loads(raw)
        members = {
            entry["path"]: entry for entry in manifest["files"]
            if entry["path"].startswith(("runtime/python/", "vendor/"))
        }
        declared = "runtime/python/python.exe"
        runtime_entries = [entry for entry in source.infolist()
                           if entry.filename.startswith(("runtime/python/", "vendor/"))]
        archive_names = [entry.filename for entry in runtime_entries]
        if set(archive_names) != members.keys() or len(archive_names) != len(members) or declared not in members:
            raise ValueError("P4_V24_RUNTIME_MEMBER_MISMATCH")
        if any(entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16) for entry in runtime_entries):
            raise ValueError("P4_V24_RUNTIME_MEMBER_MISMATCH")
        for name, entry in members.items():
            raw_file = source.read(name)
            if len(raw_file) != entry["bytes"] or sha256(raw_file).hexdigest() != entry["sha256"]:
                raise ValueError("P4_V24_RUNTIME_DIGEST_MISMATCH")
            files[f"v24-runtime/{name}"] = raw_file
        files["v24-runtime/package-manifest.json"] = raw


def build(revision, output, v24_runtime_zip=None):
    if not re.fullmatch(r"[0-9a-f]{7,40}", revision):
        raise ValueError("P4_COMMITTED_SOURCE_SHA_REQUIRED")
    commit = git("rev-parse", "--verify", f"{revision}^{{commit}}").decode("ascii").strip()
    files = collect(commit)
    version = module_constant(files["p4/web_device_worker.py"], "VERSION")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("P4_RUNTIME_VERSION_INVALID")
    if v24_runtime_zip:
        add_v24_runtime(files, v24_runtime_zip)
    manifest = {
        "format_version": 1,
        "source_commit": commit,
        "runtime_version": version,
        "platform": "windows-x64",
        "embedded_runtime": bool(v24_runtime_zip),
        "components": ["p4.pilot_worker", "p4.portable_review", "p4.bape_sidecar"],
        "files": [
            {"path": path, "bytes": len(data), "sha256": sha256(data).hexdigest()}
            for path, data in sorted(files.items())
        ],
    }
    files["package-manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")
    output.mkdir(parents=True, exist_ok=False)
    variant = "-with-runtime" if v24_runtime_zip else ""
    destination = output / f"P4-Pilot-Desktop-{version}-{commit[:12]}{variant}.zip"
    with ZipFile(destination, "x") as archive:
        for path, data in sorted(files.items()):
            entry = ZipInfo(path)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            compression = ZIP_DEFLATED if path.startswith("v24-runtime/") else ZIP_STORED
            archive.writestr(entry, data, compress_type=compression, compresslevel=6)
    digest = sha256(destination.read_bytes()).hexdigest()
    (output / "SHA256SUMS").write_bytes(f"{digest}  {destination.name}\n".encode("ascii"))
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, help="Commit SHA")
    parser.add_argument("--output", type=Path, required=True, help="New output directory")
    parser.add_argument("--v24-runtime-zip", type=Path, help="Approved current-account or V24 SIT ZIP for embedded Python runtime")
    args = parser.parse_args()
    print(build(args.source, args.output, args.v24_runtime_zip))
