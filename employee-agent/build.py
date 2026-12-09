"""Build an unsigned SIT connection candidate in a new output directory."""
import argparse
import ast
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
import runpy
import lzma
from version import VERSION, DELIVERY_MODE

ROOT = Path(__file__).resolve().parent
SCHEMA = ROOT.parent / "backend" / "docs" / "execution-envelope.schema.json"
MAX_EXECUTABLE_BYTES = 60_000_000


def p4_assets():
    functions = ROOT.parent / 'functions'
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


def digest(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def source_snapshot():
    files = sorted(path for path in ROOT.rglob("*") if path.is_file() and "__pycache__" not in path.parts
                   and (path.suffix in (".py", ".md") or path.name.startswith("requirements") or path.parent==ROOT/"assets"))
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


def shared_runtime_spec(output, component_dir, node_metadata):
    """Use standard PyInstaller targets sharing one Analysis and PYZ."""
    script = f'''
from PyInstaller.utils.hooks import collect_all
from pathlib import Path
import hashlib
import json
datas={[(str(component_dir),'p4-components'),(str(ROOT/'assets'),'assets'),(str(SCHEMA),'backend/docs')]!r}
binaries=[]
hiddenimports=['installer','p4.runtime','p4.native_host','p4.portable_review']
extra=collect_all('jsonschema')
datas+=extra[0];binaries+=extra[1];hiddenimports+=extra[2]
a=Analysis([{str(ROOT/'app.py')!r}],pathex={[str(ROOT/'packaging'),str(ROOT.parent/'functions')]!r},
    binaries=binaries,datas=datas,hiddenimports=hiddenimports,
    hookspath={[str(ROOT/'packaging/hooks')]!r},hooksconfig={{}},runtime_hooks=[],excludes=[],noarchive=False,optimize=0)
pyz=PYZ(a.pure)
thin=EXE(pyz,a.scripts,[],exclude_binaries=True,name='agent',debug=False,
    bootloader_ignore_signals=False,strip=False,upx=True,console=False,disable_windowed_traceback=False)
def metadata(path):
    path=Path(path)
    with path.open('rb') as stream:
        fingerprint=hashlib.file_digest(stream,'sha256').hexdigest()
    return {{'sha256':fingerprint,'size':path.stat().st_size}}
files={{'agent.exe':metadata(thin.name)}}
for name,source,kind in [*a.binaries,*a.datas]:
    if kind not in ('BINARY','DATA','EXTENSION'):raise RuntimeError('安装运行文件必须是普通文件')
    name='_internal/'+name.replace('\\\\','/')
    item=metadata(source)
    if name in files and files[name]!=item:raise RuntimeError('重复安装运行文件不一致')
    files[name]=item
record={{'name':'agent.exe','sha256':files['agent.exe']['sha256'],'files':files,
    'optional_files':{{'_internal/playwright/driver/node.exe':{node_metadata!r}}}}}
manifest=Path({str(output/'installation-files.json')!r})
manifest.write_text(json.dumps(record,sort_keys=True,indent=2)+'\\n',encoding='utf-8')
installer=EXE(pyz,a.scripts,a.binaries,a.datas,
    [('payload/agent.exe',thin.name,'DATA'),('payload/installation-files.json',str(manifest),'DATA')],
    name='OpsEmployeeAgentSetup',debug=False,bootloader_ignore_signals=False,strip=False,
    upx=True,console=False,disable_windowed_traceback=False)
layout=COLLECT(thin,a.binaries,a.datas,strip=False,upx=True,name='app')
'''
    spec=output/'OpsEmployeeAgent.spec'
    spec.write_text(script,encoding='utf-8')
    return spec


def build(output):
    output = Path(output)
    if os.name != "nt" or not output.is_absolute():
        raise ValueError("Windows build requires an absolute output directory")
    output.mkdir(parents=True, exist_ok=False)
    snapshot = source_snapshot()
    components = p4_assets()
    component_dir = output / 'p4-components'
    for path, raw in components.items():
        destination = component_dir / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(raw)
    schema_before = digest(SCHEMA)
    if schema_before != "f8cf70d6ecf93c8ee5e4183afbe9775c5251e2a1c80e58f2ec3b4d0e353c7374":
        raise RuntimeError("Core schema differs from the recorded frozen structure")
    dependencies = verify_locked_versions()
    subprocess.run([sys.executable, "-m", "pip", "check"], check=True)
    import playwright
    from browser_control import _NODE_SHA256
    node = Path(playwright.__file__).parent / 'driver/node.exe'
    if digest(node) != _NODE_SHA256:
        raise RuntimeError('浏览器控制组件完整性校验失败')
    node_archive = output / 'node.exe.xz'
    with node.open('rb') as source, lzma.open(node_archive, 'xb', preset=6) as target:
        shutil.copyfileobj(source, target)
    client_dir = output / "client"
    spec = shared_runtime_spec(output,component_dir,{'sha256':_NODE_SHA256,'size':node.stat().st_size})
    subprocess.run([sys.executable,"-m","PyInstaller","--distpath",str(client_dir),
                   "--workpath",str(output/'client-work'),str(spec)], check=True, cwd=ROOT,
                   env=dict(os.environ, PYI_PLAYWRIGHT_NODE_XZ=str(node_archive)))
    client = client_dir / "app" / "agent.exe"
    if client.stat().st_size >= MAX_EXECUTABLE_BYTES:
        raise RuntimeError('员工客户端包体必须小于60,000,000字节')
    subprocess.run([str(client), '--p4-check'], check=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
    setup_dir = output / "installer"
    setup_dir.mkdir()
    setup = setup_dir / 'OpsEmployeeAgentSetup.exe'
    shutil.move(client_dir/'OpsEmployeeAgentSetup.exe',setup)
    layout=json.loads((output/'installation-files.json').read_text(encoding='utf-8'))
    sys.path.insert(0,str(ROOT/'packaging'))
    from installer import validate_layout, verify_layout
    validate_layout(layout)
    verify_layout(client_dir/'app',layout)
    if source_snapshot() != snapshot or p4_assets() != components or digest(SCHEMA) != schema_before:
        raise RuntimeError("source changed during build; artifacts are not eligible for delivery")
    if setup.stat().st_size >= MAX_EXECUTABLE_BYTES:
        raise RuntimeError('员工客户端安装包必须小于60,000,000字节')
    archive = output / "source-snapshot.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as target:
        for name in snapshot:
            entry = zipfile.ZipInfo("employee-agent/" + name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(entry, (ROOT / name).read_bytes())
        entry = zipfile.ZipInfo("backend/docs/execution-envelope.schema.json", (1980, 1, 1, 0, 0, 0))
        entry.compress_type = zipfile.ZIP_DEFLATED
        target.writestr(entry, SCHEMA.read_bytes())
        for name, data in sorted(components.items()):
            entry = zipfile.ZipInfo('p4-components/' + name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(entry, data)
    if source_snapshot() != snapshot or p4_assets() != components or digest(SCHEMA) != schema_before:
        raise RuntimeError("source changed while archiving; artifacts are not eligible for delivery")
    manifest = {"version": VERSION, "mode": DELIVERY_MODE, "signed": False,
                "source_files": snapshot, "dependencies": dependencies, "schema_sha256": digest(SCHEMA),
                "p4_component_files": {path: hashlib.sha256(raw).hexdigest() for path,raw in sorted(components.items())},
                "p4_component_bytes": sum(map(len, components.values())), "max_executable_bytes_exclusive": MAX_EXECUTABLE_BYTES,
                "client_bytes": client.stat().st_size, "installer_bytes": setup.stat().st_size,
                "unified_executable": False, "shared_runtime": True,
                "installation_files": layout['files'],
                "installation_optional_files": layout['optional_files'],
                "installation_manifest_sha256": digest(output/'installation-files.json'),
                "installed_base_bytes": sum(item['size'] for item in layout['files'].values()),
                "installed_optional_bytes": sum(item['size'] for item in layout['optional_files'].values()),
                "installed_bytes": sum(item['size'] for item in [*layout['files'].values(),*layout['optional_files'].values()]),
                "source_archive_sha256": digest(archive), "client_sha256": digest(client), "installer_sha256": digest(setup)}
    (output / "build-manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build a new unsigned SIT device connection candidate")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    build(args.output)
