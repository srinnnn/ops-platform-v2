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
ASSEMBLY = PACK["ROOT"] / "extensions/columbia/assembly.json"
NAMESPACE = "columbia-review"
SITE = "https://master.weimob.com/*"
MODULE_FILES = {"collector.mjs", "weimob-reader.mjs", "weimob-content.js"}
ARCHIVES = {".zip", ".7z", ".rar", ".tgz", ".tar", ".gz", ".xls", ".xlsx", ".xlsm", ".xltx",
            ".exe", ".msi", ".dmg", ".pkg", ".crx", ".xpi"}


def verify_assembly():
    PACK["check_path"](ASSEMBLY)
    config = json.loads(ASSEMBLY.read_bytes())
    if config.get("version") != "0.4.0" or len(config.get("modules", [])) != 1:
        raise ValueError("Unexpected assembly version or module count")
    module = config["modules"][0]
    if (module.get("namespace") != NAMESPACE or module.get("root") != "."
            or module.get("entry") != "collector.mjs" or set(module.get("files", [])) != MODULE_FILES
            or module.get("optional_host_permissions") != [SITE]
            or module.get("content_scripts") != [{"matches": [SITE], "js": ["weimob-content.js"]}]):
        raise ValueError("Unexpected collector, entry points or merchant permissions")


def verify_source(archive, assembled=False):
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
            raise ValueError("Unexpected public plugin path: " + name)
        sources[name] = path.read_text(encoding="utf8").encode()
    for name, digest in pin["files"].items():
        data = archive.read("sdk/" + name)
        if assembled and name == "portal.js":
            # Restore the SDK template for the pinned digest even without the SDK checkout.
            bridge = archive.read("sdk/bridge.mjs").replace(
                b"export function installPortalBridge(", b"function installPortalBridge(")
            args = b"\n" + bridge + b", " + json.dumps([NAMESPACE]).encode()
            if data.count(args) != 1:
                raise ValueError("Unexpected assembled portal bridge")
            data = data.replace(args, b"/* ASSEMBLED_BRIDGE_ARGUMENTS */")
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError("The bundled SDK does not match the pinned source: " + name)
        sources["sdk/" + name] = data
    manifest = json.loads(sources["manifest.json"])
    PACK["check_manifest"](manifest)
    if assembled:
        verify_assembly()
        PACK["assemble"](sources, manifest, ASSEMBLY)
    for name, content in sources.items():
        if archive.read(name) != content:
            raise ValueError("Rebuild the plugin after changing " + name)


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
    release = json.loads((dist / "review-extension.json").read_bytes())
    assembled = release.get("namespaces") == [NAMESPACE]
    if (root.resolve() == ROOT or (root.parent / "extensions/columbia/assembly.json").exists()) and not assembled:
        raise ValueError("Missing required Columbia module")
    with zipfile.ZipFile(package) as archive:
        files = PACK["FILES"] | {"sdk/" + name for name in PACK["SDK_FILES"]}
        if assembled:
            files.update(f"modules/{NAMESPACE}/{name}" for name in MODULE_FILES)
        if (len(archive.infolist()) != len(files) + 1 or set(archive.namelist()) != files | {"build.json"}
                or any(item.file_size > 1024 * 1024 or item.external_attr >> 16 != 0o100644
                       for item in archive.infolist())):
            raise ValueError("Unexpected plugin files or file permissions")
        verify_source(archive, assembled)
        source = hashlib.sha256()
        for name in sorted(files):
            source.update(name.encode() + b"\0" + archive.read(name) + b"\0")
        manifest = json.loads(archive.read("manifest.json"))
        build = json.loads(archive.read("build.json"))
        if (build != release or build["version"] != version
                or build.get("namespaces") != ([NAMESPACE] if assembled else [])
                or manifest["version"] != version
                or build["source_sha256"] != source.hexdigest()):
            raise ValueError("Portal version, plugin manifest and package build must match")
    # Require a full byte-for-byte rebuild when checking the unified repository.
    if PACK["SDK"].exists() or (PACK["ROOT"].parent / "scripts/check_governance.py").exists():
        data, expected_build, expected_metadata = PACK["package"](modules_manifest=ASSEMBLY if assembled else None)
        if data != package.read_bytes() or build != expected_build or expected_metadata != pin:
            raise ValueError("Rebuild the Portal archive from the current host and SDK")
    return url


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="store_true", help="verify the public directory before bundling")
    args = parser.parse_args()
    print(verify(ROOT, ROOT / "public" if args.source else None))
