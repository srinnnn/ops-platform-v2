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


def verify_source(archive, assembly=None):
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
        if path.resolve() != path or not path.is_file():
            raise ValueError("Unexpected public plugin source: " + name)
        sources[name] = path.read_text(encoding="utf8").encode()
    manifest = json.loads(sources["manifest.json"])
    PACK["check_manifest"](manifest)
    namespaces = []
    if assembly:
        # The standalone build has only the pinned SDK digests. Assemble a marker
        # to recover the exact bridge insertion, then verify the original portal.js.
        marker = b"/* ASSEMBLED_BRIDGE_ARGUMENTS */"
        sources["sdk/portal.js"] = marker
        sources["sdk/bridge.mjs"] = archive.read("sdk/bridge.mjs")
        namespaces = PACK["assemble"](sources, manifest, assembly)
        insertion = sources.pop("sdk/portal.js")
        wechat = "https://store.weixin.qq.com/*"
        weisas = "https://weisas-admin.baozun.com/*"
        prefix = "modules/rituals-price-audit/"
        if (namespaces != ["rituals-price-audit"] or manifest["version"] != "0.4.0"
                or manifest.get("optional_host_permissions") != [wechat, weisas]
                or manifest["content_scripts"][1:] != [
                    {"matches": [weisas], "js": [prefix + "weisas-content.js"]},
                    {"matches": [wechat], "js": [prefix + "wechat-content.js"]}]):
            raise ValueError("Unexpected collector, content scripts or optional sites")
    for name, expected in sources.items():
        if name not in archive.namelist() or expected != archive.read(name):
            raise ValueError("Rebuild the plugin after changing " + name)
    for name, digest in pin["files"].items():
        content = archive.read("sdk/" + name)
        if assembly and name == "portal.js":
            if content.count(insertion) != 1:
                raise ValueError("Unexpected Portal bridge")
            content = content.replace(insertion, marker)
        if hashlib.sha256(content).hexdigest() != digest:
            raise ValueError("The bundled SDK does not match the pinned source: " + name)
    return set(sources) | {"sdk/" + name for name in PACK["SDK_FILES"]}, namespaces, manifest["version"]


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
    assembly = root.parent / "extensions/rituals/assembly.json"
    if not assembly.is_file():
        assembly = None
    with zipfile.ZipFile(package) as archive:
        required = PACK["FILES"] | {"sdk/" + name for name in PACK["SDK_FILES"]}
        if (not required.issubset(archive.namelist()) or
                any(item.file_size > 1024 * 1024 or item.external_attr >> 16 != 0o100644
                    for item in archive.infolist())):
            raise ValueError("Unexpected plugin files or file permissions")
        files, namespaces, manifest_version = verify_source(archive, assembly)
        if len(archive.infolist()) != len(files) + 1 or set(archive.namelist()) != files | {"build.json"}:
            raise ValueError("Unexpected plugin files")
        source = hashlib.sha256()
        for name in sorted(files):
            source.update(name.encode() + b"\0" + archive.read(name) + b"\0")
        build = json.loads(archive.read("build.json"))
        if (build != json.loads(release) or build["version"] != version or build.get("namespaces") != namespaces
                or manifest_version != version
                or build["source_sha256"] != source.hexdigest()):
            raise ValueError("Portal version, plugin manifest and package build must match")
    # Require a full byte-for-byte rebuild when checking the unified repository.
    if PACK["SDK"].exists() or (PACK["ROOT"].parent / "scripts/check_governance.py").exists():
        data, expected_build, expected_metadata = PACK["package"](modules_manifest=assembly)
        if data != package.read_bytes() or build != expected_build or expected_metadata != pin:
            raise ValueError("Rebuild the Portal archive from the current host and SDK")
    return url


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="store_true", help="verify the public directory before bundling")
    args = parser.parse_args()
    print(verify(ROOT, ROOT / "public" if args.source else None))
