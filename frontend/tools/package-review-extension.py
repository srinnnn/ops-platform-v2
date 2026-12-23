"""Reproduce the single Chrome package and its same-origin download metadata."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "anf-extension" / "extension"
ASSETS = ROOT / "frontend" / "public"
METADATA = ROOT / "frontend" / "src" / "downloads" / "chromeRelease.json"
PUBLIC_RELEASE = ASSETS / "review-extension.json"
FILES = {
    "manifest.json", "worker.mjs", "connection.mjs", "vault.mjs", "release.mjs",
    "popup.html", "popup.js", "popup.css", "options.html", "options.css", "device-popup.js",
    "desk.js", "background.js", "pioneer-api.js", "activity-scope.js", "activity-list.js",
    "product-query.js", "async-verify.js", "review.js", "source.js",
    "merchant-context.mjs", "merchant-popup.mjs", "merchant-access.mjs", "merchant-visible.mjs",
    "weisas-price.mjs", "columbia-list.mjs", "coupon-task.mjs", "rapido-coupon.mjs", "rapido-promotion.mjs",
    "bape-setup.mjs", "bape-page.mjs", "bape-task.mjs", "catalog-receipt.mjs", "catalog-history.mjs", "catalog-archive.mjs",
    "clearance-plan.mjs", "clearance-session.mjs", "clearance-runner.mjs", "clearance-journal.mjs", "clearance-task.mjs", "clearance-source.mjs", "clearance-source-reader.mjs",
}
# Keep historical and synthetic tests reproducible without shipping a second
# activity runner or the old click-based export fixture.
TEST_ONLY = {"jobs.js", "pioneer.js", "portal.js", "relay.js", "catalog-export.mjs", "catalog-submit.mjs"}


def package():
    if {p.name for p in SOURCE.iterdir()} != FILES | TEST_ONLY or FILES & TEST_ONLY:
        raise SystemExit("Check extension files and update the explicit release list.")
    if any((SOURCE / name).resolve() != SOURCE / name for name in FILES):
        raise SystemExit("Extension sources must be ordinary files in the extension directory.")
    manifest = json.loads((SOURCE / "manifest.json").read_text(encoding="utf8"))
    version = manifest["version"]
    if not re.fullmatch(r"\d{1,5}(?:\.\d{1,5}){2}", version):
        raise SystemExit("Invalid extension version.")
    declared = {manifest["background"]["service_worker"], manifest["action"]["default_popup"],
                manifest["options_ui"]["page"]}
    for content in manifest["content_scripts"]:
        declared.update(content["js"])
    if not declared.issubset(FILES):
        raise SystemExit("Unexpected entry in Chrome manifest.")
    sources = {name: (SOURCE / name).read_text(encoding="utf8").encode() for name in sorted(FILES)}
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
