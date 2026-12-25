"""Reproduce the single Chrome package and its same-origin download metadata."""
from __future__ import annotations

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
FILES = {"manifest.json", "worker.mjs", "modules.mjs", "popup.html", "popup.mjs", "popup.css",
         "options.html", "options.mjs", "options.css"}
SDK_FILES = {"index.mjs", "worker.mjs", "connection.mjs", "vault.mjs", "release.mjs", "portal.js",
             "bridge.mjs", "site-access.mjs"}
MODULE_FIELDS = {"namespace", "root", "entry", "files", "optional_host_permissions", "content_scripts"}
HOST_LABEL = r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?"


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
    return check_version(manifest["version"])


def check_version(version):
    if (not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}", version, re.ASCII)
            or max(map(int, version.split("."))) > 65535 or version == "0.0.0"):
        raise SystemExit("Invalid extension version.")
    return version


def origins(values):
    if not isinstance(values, list):
        raise ValueError("Expected a list of HTTPS sites")
    for value in values:
        if (not isinstance(value, str) or len(value) > 263
                or not re.fullmatch(rf"https://{HOST_LABEL}(?:\.{HOST_LABEL})*/\*", value)):
            raise ValueError("Expected an exact https://<host>/* site")
    return values


def check_path(path):
    # Inspect each ancestor before resolving: a link back inside the root is also forbidden.
    for part in [path, *path.parents]:
        if part.is_symlink() or (hasattr(part, "is_junction") and part.is_junction()):
            raise ValueError("Module paths cannot contain links")


def module_files(base, module):
    directory, files = module.get("root"), module.get("files")
    if not isinstance(directory, str) or not directory or not isinstance(files, list):
        raise ValueError("Expected a module root and file list")
    root = base / directory
    if ".." in root.parts or not root.is_dir():
        raise ValueError("Invalid module root")
    check_path(root)
    contents = {}
    seen = set()
    for name in files:
        if (not isinstance(name, str) or name.casefold() in seen or any(
                not re.fullmatch(r"[\w. @+-]+", part) or part.endswith((".", " "))
                for part in name.split("/"))):
            raise ValueError("Invalid or duplicate module path")
        seen.add(name.casefold())
        path = root / name
        check_path(path)
        if not path.resolve().is_relative_to(root.resolve()) or not path.is_file() or path.stat().st_size > 1024**2:
            raise ValueError("Expected a regular module file of at most 1 MiB")
        contents[name] = path.read_bytes()
    entry = module.get("entry")
    if not isinstance(entry, str) or entry not in contents or not entry.endswith((".mjs", ".js")):
        raise ValueError("Expected a declared JavaScript entry")
    return contents


def assemble(sources, manifest, config):
    assembly = json.loads(config.read_bytes())
    if (not isinstance(assembly, dict) or set(assembly) != {"version", "modules"}
            or not isinstance(assembly["modules"], list) or not assembly["modules"]):
        raise ValueError("Expected a version and modules")
    manifest["version"] = check_version(assembly["version"])
    namespaces, imports, identifiers = [], [], []
    permissions = set()
    for index, module in enumerate(assembly["modules"]):
        if not isinstance(module, dict) or set(module) - MODULE_FIELDS:
            raise ValueError("Unsupported module fields")
        namespace = module.get("namespace")
        if (not isinstance(namespace, str) or not re.fullmatch("[a-z][a-z0-9_-]{1,31}", namespace)
                or namespace in namespaces):
            raise ValueError("Invalid or duplicate module namespace")
        namespaces.append(namespace)
        files = module_files(config.parent, module)
        prefix = f"modules/{namespace}/"
        sources.update({prefix + name: content for name, content in files.items()})
        identifier = f"collector{index}"
        identifiers.append(identifier)
        imports.append(f"import {identifier} from './{prefix}{module['entry']}';")
        permissions.update(origins(module.get("optional_host_permissions", [])))
        scripts = module.get("content_scripts", [])
        if not isinstance(scripts, list):
            raise ValueError("Expected a list of content scripts")
        for script in scripts:
            if not isinstance(script, dict) or set(script) != {"matches", "js"}:
                raise ValueError("Unsupported content script fields")
            matches, js = origins(script["matches"]), script["js"]
            if (not matches or not isinstance(js, list) or not js
                    or any(not isinstance(name, str) or name not in files for name in js)):
                raise ValueError("Expected exact sites and declared content scripts")
            manifest["content_scripts"].append({"matches": matches, "js": [prefix + name for name in js]})
    if permissions:
        manifest["optional_host_permissions"] = sorted(permissions)
    sources["manifest.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
    for identifier, namespace in zip(identifiers, namespaces):
        imports.append(f"if ({identifier}?.namespace !== '{namespace}') throw Error('INVALID_OR_DUPLICATE_COLLECTOR_MODULE');")
    imports.append("export const modules = Object.freeze([" + ", ".join(identifiers) + "]);")
    sources["modules.mjs"] = ("\n".join(imports) + "\n").encode()

    # MV3 content scripts are classic scripts. Inline the same local SDK implementation
    # without exposing extension resources to the page or loading remote code.
    portal = sources["sdk/portal.js"]
    marker = b"/* ASSEMBLED_BRIDGE_ARGUMENTS */"
    bridge = sources["sdk/bridge.mjs"]
    if portal.count(marker) != 1 or bridge.count(b"export function installPortalBridge(") != 1:
        raise ValueError("Check the SDK content script entry")
    bridge = bridge.replace(b"export function installPortalBridge(", b"function installPortalBridge(")
    sources["sdk/portal.js"] = portal.replace(marker, b"\n" + bridge + b", " + json.dumps(namespaces).encode())
    return namespaces


def package(*, modules_manifest: Path | str | None = None) -> tuple[bytes, dict, dict]:
    if {p.name for p in SOURCE.iterdir()} != FILES:
        raise SystemExit("Check extension files and update the explicit release list.")
    paths = {name: SOURCE / name for name in FILES}
    paths.update({"sdk/" + name: SDK / name for name in SDK_FILES})
    if any(path.resolve() != path or not path.is_file() for path in paths.values()):
        raise SystemExit("Extension and SDK sources must be ordinary files in the approved directories.")
    sources = {name: path.read_text(encoding="utf8").encode() for name, path in paths.items()}
    manifest = json.loads(sources["manifest.json"])
    check_manifest(manifest)
    namespaces = [] if modules_manifest is None else assemble(sources, manifest, Path(modules_manifest).absolute())
    version = manifest["version"]
    sources = dict(sorted(sources.items()))
    source_hash = hashlib.sha256()
    for name, content in sources.items():
        source_hash.update(name.encode() + b"\0" + content + b"\0")
    build = {"version": version, "source_sha256": source_hash.hexdigest(), "namespaces": namespaces}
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
    parser.add_argument("--modules", type=Path, help="assemble modules from a local JSON manifest")
    args = parser.parse_args()
    try:
        data, build, meta = package(modules_manifest=args.modules)
    except (OSError, ValueError) as error:
        parser.error(str(error))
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
        if dest.resolve() != dest:
            raise SystemExit("Refusing to write through a redirected download path.")
        # Replace only the previously published, digest-verified archive.
        previous = None
        for item in dest.parent.iterdir():
            if item == dest and item.resolve() == item:
                continue
            pin = json.loads(METADATA.read_bytes())
            if (item.resolve() != item or not item.is_file()
                    or not re.fullmatch(r"Review-SIT-[0-9]+\.[0-9]+\.[0-9]+-[a-f0-9]{12}\.zip", item.name)
                    or pin["path"] != url.rsplit("/", 1)[0] + "/" + item.name
                    or hashlib.sha256(item.read_bytes()).hexdigest() != pin["sha256"]):
                raise SystemExit("Unexpected file in public extension directory. Check before rebuilding.")
            previous = item
        if dest.exists():
            if dest.read_bytes() != data:
                raise SystemExit("Package name collision. Refusing to overwrite a different archive.")
        else:
            with dest.open("xb") as out:
                out.write(data)
        PUBLIC_RELEASE.write_bytes((json.dumps(build, indent=2) + "\n").encode())
        METADATA.write_bytes((json.dumps(meta, indent=2) + "\n").encode())
        if previous is not None:
            previous.unlink()
    print(sha, url)


if __name__ == "__main__":
    main()
