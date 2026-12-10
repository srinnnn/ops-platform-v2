"""Build an unsigned SIT connection candidate in a new output directory."""
import argparse
import ast
import runpy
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
from packaging_limits import require_installer_size

ROOT = Path(__file__).resolve().parent
SCHEMA = ROOT.parent / "backend" / "docs" / "execution-envelope.schema.json"
_NODE_BYTES = 99_791_176


def p4_assets(*,functions=None):
    functions = Path(functions) if functions is not None else ROOT.parent / 'functions'
    assembler = runpy.run_path(str(functions / 'delivery/p4/package-brand-collector.py'))
    files = assembler['internal_assets'](lambda path: (functions / path).read_bytes())
    modules = {'pilot_worker', 'native_host', 'portable_review'}
    queue = list(modules)
    while queue:
        name = queue.pop()
        path = functions / 'p4' / (name + '.py')
        raw = path.read_bytes()
        files['p4/' + name + '.py'] = raw
        for node in ast.walk(ast.parse(raw)):
            if isinstance(node, ast.ImportFrom) and node.level == 1 and node.module:
                dependency = node.module.split('.')[0]
                # Original optional AF host is not a tracked artifact; its existing
                # guarded AF branch runs only in the separate original child.
                if dependency=='anf_employee_host' and not (functions/'p4/anf_employee_host.py').is_file():continue
                if dependency == 'tools':
                    if not node.module.startswith('tools.bape.client_collector.'):
                        raise RuntimeError('员工机工具依赖不在采集白名单')
                    continue
                if dependency not in modules:
                    modules.add(dependency)
                    queue.append(dependency)
    files['p4/__init__.py'] = (functions / 'p4/__init__.py').read_bytes()
    if 'bape_client_runtime' in modules:
        for name in ('__init__.py', 'catalog_export_browser.py', 'catalog_exports.py', 'domain.py', 'browser_session.py', 'price_browser.py', 'source-sha256.json'):
            path = 'p4/tools/bape/client_collector/' + name
            files[path] = (functions / path).read_bytes()
    if any('engine' in path or '/original/' in path or path.endswith('.zip') for path in files):
        raise RuntimeError('员工采集包不得包含本机业务计算或原发行包')
    manifest = {path: hashlib.sha256(raw).hexdigest() for path, raw in sorted(files.items())}
    files['component-manifest.json'] = (json.dumps({'files': manifest}, indent=2) + '\n').encode()
    return files


def parent_spec(output, staging, component_dir):
    """Standard onedir parent; AF/HCO remains in its original isolated payload."""
    script=f'''
from PyInstaller.utils.hooks import collect_all
extra=collect_all('jsonschema')
a=Analysis([{str(staging/"app.py")!r}],pathex={[str(staging),str(ROOT/"packaging"),str(ROOT.parent/"functions")]!r},
    binaries=extra[1],datas=extra[0]+{[(str(component_dir),"p4-components"),(str(staging/"assets"),"assets"),(str(SCHEMA),"backend/docs")]!r},
    hiddenimports=extra[2]+["installer","client_layout","p4.runtime","p4.native_host","p4.portable_review"],
    hookspath={[str(ROOT/"packaging/hooks")]!r},excludes=["setuptools","pydantic.v1"],noarchive=False,optimize=0)
for name,source,kind in [*a.binaries,*a.datas]:
    if kind not in ("BINARY","DATA","EXTENSION"):raise RuntimeError("安装运行文件必须是普通文件")
pyz=PYZ(a.pure)
thin=EXE(pyz,a.scripts,[],exclude_binaries=True,name="agent",debug=False,
    bootloader_ignore_signals=False,strip=False,upx=True,console=False,disable_windowed_traceback=False)
layout=COLLECT(thin,a.binaries,a.datas,strip=False,upx=True,name="app")
'''
    spec=output/"OpsEmployeeAgent.spec";spec.write_text(script,encoding="utf-8");return spec


def installation_record(release):
    from browser_control import _NODE_SHA256
    files={path.relative_to(release).as_posix():{"sha256":digest(path),"size":path.stat().st_size}
           for path in sorted((release/"_internal").rglob("*")) if path.is_file()}
    files["agent.exe"]={"sha256":digest(release/"agent.exe"),"size":(release/"agent.exe").stat().st_size}
    if files.get('_internal/playwright/driver/node.exe') != {'sha256':_NODE_SHA256,'size':_NODE_BYTES}:
        raise ValueError('PARENT_BROWSER_RUNTIME_CHANGED')
    return {"name":"agent.exe","sha256":files["agent.exe"]["sha256"],"files":files,
        "optional_files":{}}


def prepare_parent_node():
    import playwright
    from browser_control import _NODE_SHA256
    node=Path(playwright.__file__).parent/'driver/node.exe'
    if (not node.is_file() or node.is_symlink() or getattr(node.lstat(),'st_file_attributes',0)&0x400
            or node.stat().st_nlink!=1 or node.stat().st_size!=_NODE_BYTES or digest(node)!=_NODE_SHA256):
        raise ValueError('PARENT_BROWSER_RUNTIME_CHANGED')
    return node


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def source_snapshot():
    files = sorted(path for path in ROOT.rglob("*") if path.is_file() and "__pycache__" not in path.parts
                   and (path.suffix in (".py", ".md", ".json") or path.name.startswith("requirements") or path.parent==ROOT/"assets"))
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
    from native_review_build import build_native_review
    return build_native_review(Path(output),installer=False)


def _previous_native_build(output):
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
    require_installer_size(setup)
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
