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
    for name in PACK["FILES"]:
        path = host / name
        generated = assembled and name in {"manifest.json", "modules.mjs"}
        if path.resolve() != path or (not generated and path.read_text(encoding="utf8").encode() != archive.read(name)):
            raise ValueError("Rebuild the plugin after changing " + name)
    for name, digest in pin["files"].items():
        if assembled and name == "portal.js":
            continue
        if hashlib.sha256(archive.read("sdk/" + name)).hexdigest() != digest:
            raise ValueError("The bundled SDK does not match the pinned source: " + name)


def verify_assembly(archive, config, build):
    """Reproduce generated entries even in a standalone Portal checkout without sdk/."""
    PACK["check_path"](config)
    manifest = json.loads((PACK["SOURCE"] / "manifest.json").read_bytes())
    PACK["check_manifest"](manifest)
    # Use the assembler itself to recover the exact replacement for the SDK marker.
    marker = b"/* ASSEMBLED_BRIDGE_ARGUMENTS */"
    sources = {"sdk/portal.js": marker, "sdk/bridge.mjs": archive.read("sdk/bridge.mjs")}
    namespaces = PACK["assemble"](sources, manifest, config)
    pioneer = "https://pioneer.baozun.com/*"
    if (namespaces != ["af-hco-review"] or namespaces != build["namespaces"]
            or manifest["version"] != build["version"]
            or manifest.get("optional_host_permissions") != [pioneer, "https://unexapi.baozun.com/*"]
            or manifest["content_scripts"][1:] != [
                {"matches": [pioneer], "js": ["modules/af-hco-review/pioneer-content.js"]}]):
        raise ValueError("Unexpected plugin modules, version or site access")
    inline = sources.pop("sdk/portal.js")
    portal = archive.read("sdk/portal.js")
    pin = json.loads(SDK_SOURCE.read_bytes())["files"]["portal.js"]
    if portal.count(inline) != 1 or hashlib.sha256(portal.replace(inline, marker)).hexdigest() != pin:
        raise ValueError("The assembled Portal bridge does not match the pinned SDK")
    for name, expected in sources.items():
        if name not in archive.namelist() or archive.read(name) != expected:
            raise ValueError("Rebuild the assembled plugin after changing " + name)
    return set(sources)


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
    with zipfile.ZipFile(package) as archive:
        files = PACK["FILES"] | {"sdk/" + name for name in PACK["SDK_FILES"]}
        if ("build.json" not in archive.namelist() or
                any(item.file_size > 1024 * 1024 or item.external_attr >> 16 != 0o100644
                    for item in archive.infolist())):
            raise ValueError("Unexpected plugin files or file permissions")
        build = json.loads(archive.read("build.json"))
        assembly_path = None
        if build.get("namespaces"):
            assembly_path = PACK["ROOT"] / "extensions/af-hco/assembly.json"
            if not files.issubset(archive.namelist()):
                raise ValueError("Missing plugin host or SDK files")
            files |= verify_assembly(archive, assembly_path, build)
        if len(archive.infolist()) != len(files) + 1 or set(archive.namelist()) != files | {"build.json"}:
            raise ValueError("Unexpected plugin files or file permissions")
        verify_source(archive, assembled=assembly_path is not None)
        source = hashlib.sha256()
        for name in sorted(files):
            source.update(name.encode() + b"\0" + archive.read(name) + b"\0")
        manifest = json.loads(archive.read("manifest.json"))
        if (build != json.loads(release) or build["version"] != version
                or (assembly_path is None and (build.get("namespaces") != []
                                               or PACK["check_manifest"](manifest) != version))
                or build["source_sha256"] != source.hexdigest()):
            raise ValueError("Portal version, plugin manifest and package build must match")
    # Require a full byte-for-byte rebuild when checking the unified repository.
    if PACK["SDK"].exists() or (PACK["ROOT"].parent / "scripts/check_governance.py").exists():
        data, expected_build, expected_metadata = (PACK["package"]() if assembly_path is None else
                                                  PACK["package"](modules_manifest=assembly_path))
        if data != package.read_bytes() or build != expected_build or expected_metadata != pin:
            raise ValueError("Rebuild the Portal archive from the current host and SDK")
    return url


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="store_true", help="verify the public directory before bundling")
    args = parser.parse_args()
    print(verify(ROOT, ROOT / "public" if args.source else None))
