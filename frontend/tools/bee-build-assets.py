"""Check the plugin actually served by the Portal before building its image."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import zipfile


ROOT = Path(__file__).resolve().parents[1] / "frontend"
PACK = runpy.run_path(str(Path(__file__).with_name("package-review-extension.py")))
SDK_SOURCE = PACK["SOURCE"].parent / "sdk-source.json"
ARCHIVES = {".zip", ".7z", ".rar", ".tgz", ".tar", ".gz", ".xls", ".xlsx", ".xlsm", ".xltx",
            ".exe", ".msi", ".dmg", ".pkg", ".crx", ".xpi"}


def verify_source(archive, config=None):
    """Also support the standalone Portal build, which only receives frontend/."""
    pin = json.loads(SDK_SOURCE.read_bytes())
    if (pin.get("sdk_version") != "0.2.0"
            or set(pin["files"]) != PACK["SDK_FILES"]):
        raise ValueError("Unexpected SDK source reference")
    if PACK["SDK"].exists() and json.loads((PACK["SDK"] / "package.json").read_bytes())["version"] != pin["sdk_version"]:
        raise ValueError("SDK version differs from pinned source")
    host = PACK["SOURCE"]
    if {p.name for p in host.iterdir()} != PACK["FILES"]:
        raise ValueError("The public plugin file list has changed")
    sources = {}
    for name in PACK["FILES"]:
        path = host / name
        if path.resolve() != path:
            raise ValueError("Unexpected plugin source link: " + name)
        sources[name] = path.read_text(encoding="utf8").encode()
    manifest = json.loads(sources["manifest.json"])
    PACK["check_manifest"](manifest)
    namespaces = []
    portal = archive.read("sdk/portal.js")
    if config is not None:
        # Generate the exact inline bridge using the packager itself. Restore the
        # marker before checking the original SDK pin in frontend-only builds.
        marker = b"/* ASSEMBLED_BRIDGE_ARGUMENTS */"
        sources["sdk/portal.js"] = marker
        sources["sdk/bridge.mjs"] = archive.read("sdk/bridge.mjs")
        namespaces = PACK["assemble"](sources, manifest, config)
        inline = sources.pop("sdk/portal.js")
        sources.pop("sdk/bridge.mjs")
        if portal.count(inline) != 1:
            raise ValueError("Unexpected assembled portal bridge")
        portal = portal.replace(inline, marker)
    for name, content in sources.items():
        if name not in archive.namelist() or archive.read(name) != content:
            raise ValueError("Rebuild the plugin after changing " + name)
    for name, digest in pin["files"].items():
        data = portal if name == "portal.js" else archive.read("sdk/" + name)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("The bundled SDK does not match the pinned source: " + name)
    return set(sources) | {"sdk/" + name for name in PACK["SDK_FILES"]}, manifest["version"], namespaces


def verify(root, dist=None):
    dist = root / "dist" if dist is None else dist
    pin = json.loads((root / "src/downloads/chromeRelease.json").read_bytes())
    version, digest = pin["version"], pin["sha256"]
    if (not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or tuple(map(int, version.split("."))) < (0, 3, 0)
            or not re.fullmatch(r"[a-f0-9]{64}", digest)):
        raise ValueError("Unapproved public plugin version or digest")
    url = f"/assets/review-extension/Review-SIT-{version}-{digest[:12]}.zip"
    package = dist / url[1:]
    if pin["path"] != url or not package.is_file() or package.resolve() != package:
        raise ValueError("Missing or redirected Portal plugin download")
    for path in dist.rglob("*"):
        if (path.is_symlink() or (path.suffix.lower() in ARCHIVES and path != package)
                or (path.parent == package.parent and path != package)):
            raise ValueError(f"Unexpected Portal archive, workbook or link: {path.relative_to(dist)}")
    if hashlib.sha256(package.read_bytes()).hexdigest() != digest:
        raise ValueError("Built plugin digest differs from download metadata")
    release = (dist / "review-extension.json").read_bytes()
    config = root.parent / "extensions/biore/assembly.json"
    if not config.is_file():
        config = None
    with zipfile.ZipFile(package) as archive:
        if any(item.file_size > 1024 * 1024 or item.external_attr >> 16 != 0o100644
               for item in archive.infolist()):
            raise ValueError("Unexpected plugin file size or permissions")
        files, expected_version, namespaces = verify_source(archive, config)
        if len(archive.infolist()) != len(files) + 1 or set(archive.namelist()) != files | {"build.json"}:
            raise ValueError("Unexpected plugin files or file permissions")
        source = hashlib.sha256()
        for name in sorted(files):
            source.update(name.encode() + b"\0" + archive.read(name) + b"\0")
        build = json.loads(archive.read("build.json"))
        if (build != json.loads(release) or build["version"] != version or build.get("namespaces") != namespaces
                or expected_version != version
                or build["source_sha256"] != source.hexdigest()):
            raise ValueError("Portal version, plugin manifest and package build must match")
    # Require a full byte-for-byte rebuild when checking the unified repository.
    if PACK["SDK"].exists() or (PACK["ROOT"].parent / "scripts/check_governance.py").exists():
        data, expected_build, expected_metadata = PACK["package"](modules_manifest=config)
        if data != package.read_bytes() or build != expected_build or expected_metadata != pin:
            raise ValueError("Rebuild the Portal archive from the current host and SDK")
    return url


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="store_true", help="verify the public directory before bundling")
    args = parser.parse_args()
    print(verify(ROOT, ROOT / "public" if args.source else None))
