"""Reproduce the single Chrome package and its same-origin download metadata."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "public-extension" / "extension"
SDK = ROOT.parent / "sdk" / "plugin"
ORIGIN = "https://rscsiyu-sit.baozun.com"
ASSETS = ROOT / "frontend" / "public"
METADATA = ROOT / "frontend" / "src" / "downloads" / "chromeRelease.json"
PUBLIC_RELEASE = ASSETS / "review-extension.json"
FILES = {"manifest.json", "worker.mjs", "popup.html", "popup.mjs", "popup.css",
         "options.html", "options.mjs", "options.css"}
SDK_FILES = {"index.mjs", "worker.mjs", "connection.mjs", "vault.mjs", "release.mjs", "portal.js"}


def check_manifest(manifest):
    # An additional host, content script or optional permission is not a packaging change.
    required = {
        "manifest_version": 3, "minimum_chrome_version": "120", "permissions": ["alarms"],
        "host_permissions": [ORIGIN + "/*"],
        "action": {"default_title": "员工数字工作站", "default_popup": "popup.html"},
        "options_ui": {"page": "options.html", "open_in_tab": True},
        "background": {"service_worker": "worker.mjs", "type": "module"},
        "content_scripts": [{"matches": [ORIGIN + "/*"], "js": ["sdk/portal.js"]}],
        "content_security_policy": {
            "extension_pages": "default-src 'self'; script-src 'self'; object-src 'none'; "
                               f"connect-src 'self' {ORIGIN}; base-uri 'none'; frame-ancestors 'none'"
        },
    }
    if (set(manifest) != set(required) | {"name", "description", "version"}
            or any(manifest.get(key) != value for key, value in required.items())):
        raise SystemExit("Check public extension entry points, permissions and content policy.")
    version = manifest["version"]
    if (not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}", version)
            or max(map(int, version.split("."))) > 65535 or version == "0.0.0"):
        raise SystemExit("Invalid extension version.")
    return version


def package():
    if {p.name for p in SOURCE.iterdir()} != FILES:
        raise SystemExit("Check extension files and update the explicit release list.")
    paths = {name: SOURCE / name for name in FILES}
    paths.update({"sdk/" + name: SDK / name for name in SDK_FILES})
    if any(path.resolve() != path or not path.is_file() for path in paths.values()):
        raise SystemExit("Extension and SDK sources must be ordinary files in the approved directories.")
    sources = {name: path.read_text(encoding="utf8").encode() for name, path in sorted(paths.items())}
    version = check_manifest(json.loads(sources["manifest.json"]))
    source_hash = hashlib.sha256()
    for name, content in sources.items():
        source_hash.update(name.encode() + b"\0" + content + b"\0")
    build = {"version": version, "source_sha256": source_hash.hexdigest()}
    sources["build.json"] = json.dumps(build, sort_keys=True).encode()
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        for filename, content in sources.items():
            info = zipfile.ZipInfo(filename)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content)
    data = stream.getvalue()
    sha = hashlib.sha256(data).hexdigest()
    url = f"/assets/review-extension/Review-SIT-{version}-{sha[:12]}.zip"
    meta = {"version": version, "path": url, "sha256": sha}
    return data, build, meta


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    data, build, meta = package()
    url, sha = meta["path"], meta["sha256"]
    dest = ASSETS / url[1:]
    if args.check:
        if set(dest.parent.iterdir()) != {dest} or dest.resolve() != dest:
            raise SystemExit("Keep only the current public extension archive at the download location.")
        if not PUBLIC_RELEASE.is_file() or json.loads(PUBLIC_RELEASE.read_bytes()) != build:
            raise SystemExit("Rebuild the extension update manifest with package-review-extension.py.")
        portal = METADATA.with_name("EmployeeClientDownload.tsx").read_text(encoding="utf8")
        release = re.search(r"""import\s+(\w+)\s+from\s+['"]\./chromeRelease\.json['"]""", portal)
        if not release or not all(f"{release[1]}.{field}" in portal for field in meta):
            raise SystemExit("Use the same Chrome release version, path and digest on the download page.")
        if (not dest.is_file() or dest.read_bytes() != data
                or not METADATA.is_file() or json.loads(METADATA.read_bytes()) != meta):
            raise SystemExit("Run frontend/tools/package-review-extension.py and verify the Portal download.")
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            if dest.read_bytes() != data:
                raise SystemExit("Package name collision. Refusing to overwrite a different archive.")
        else:
            with dest.open("xb") as out:
                out.write(data)
        PUBLIC_RELEASE.write_bytes((json.dumps(build, indent=2) + "\n").encode())
        METADATA.write_bytes((json.dumps(meta, indent=2) + "\n").encode())
    print(sha, url)


if __name__ == "__main__":
    main()
