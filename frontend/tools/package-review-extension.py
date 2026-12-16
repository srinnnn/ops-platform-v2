"""Reproduce the single Chrome package and its same-origin download metadata."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "anf-extension" / "extension"
ASSETS = ROOT / "frontend" / "public"
METADATA = ROOT / "frontend" / "src" / "downloads" / "chromeRelease.json"
PUBLIC_RELEASE = ASSETS / "review-extension.json"
FILES = {
    "manifest.json", "jobs.js", "connection.mjs", "worker.mjs", "vault.mjs", "popup.html",
    "popup.js", "popup.css", "release.mjs", "weisas-price.mjs", "catalog-export.mjs", "catalog-submit.mjs", "merchant-context.mjs", "merchant-popup.mjs", "merchant-access.mjs", "columbia-list.mjs", "coupon-task.mjs", "rapido-coupon.mjs", "relay.js", "portal.js", "pioneer.js",
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if {p.name for p in SOURCE.iterdir()} != FILES:
        raise SystemExit("Check extension files and update the explicit release list.")
    version = json.loads((SOURCE / "manifest.json").read_text(encoding="utf8"))["version"]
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
    dest = ASSETS / url[1:]
    meta = {"version": version, "path": url, "sha256": sha}
    if args.check:
        if not PUBLIC_RELEASE.is_file() or json.loads(PUBLIC_RELEASE.read_bytes()) != build:
            raise SystemExit("Rebuild the extension update manifest with package-review-extension.py.")
        if not dest.is_file() or dest.read_bytes() != data or json.loads(METADATA.read_text(encoding="utf8")) != meta:
            raise SystemExit("Run frontend/tools/package-review-extension.py and verify the Portal download.")
    else:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        PUBLIC_RELEASE.write_bytes((json.dumps(build, indent=2) + "\n").encode())
        METADATA.write_bytes((json.dumps(meta, indent=2) + "\n").encode())
    print(sha, url)


if __name__ == "__main__":
    main()
