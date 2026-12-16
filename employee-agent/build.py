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
from p4_components import COLLECTOR_MODULES, COLLECTOR_TOOL_FILES, PARENT_FORBIDDEN

ROOT = Path(__file__).resolve().parent
SCHEMA = ROOT.parent / "backend" / "docs" / "execution-envelope.schema.json"
_NODE_BYTES = 99_791_176
# Windows Tcl resolves this workstation's local zone through Chongqing to
# Shanghai. Keep both original UTC/GMT aliases and their Etc/* dependencies.
# Only parent Tcl data is trimmed; Tk and the isolated AF payload are untouched.
_PARENT_TCL_ZONES = ('Asia/Chongqing', 'Asia/Shanghai', 'UTC', 'GMT', 'Etc/UTC', 'Etc/GMT')


def biore_reads(functions):
    # Reuse the isolated read functions from the checked-in extension without shipping its local review engine.
    source = functions / 'p4/tools/biore/app/extension/src'
    seller = (source / 'worker.ts').read_text(encoding='utf-8')
    reads = {'sellerAccessCheck': seller[seller.index('export async function sellerAccessCheck('):
                                          seller.index('export async function couponAccessCheck(')],
             'prices': (source / 'prices.ts').read_text(encoding='utf-8'),
             'oms': (source / 'oms.ts').read_text(encoding='utf-8')}
    compiler = """import {stripTypeScriptTypes} from 'node:module';
import {readFileSync} from 'node:fs';
const sources=JSON.parse(readFileSync(0,'utf8'));
for(const k in sources) sources[k]=stripTypeScriptTypes(sources[k]).replaceAll('export async function','async function');
process.stdout.write(JSON.stringify(sources));"""
    return subprocess.run(
        ['node', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', compiler],
        input=json.dumps(reads).encode(), check=True, stdout=subprocess.PIPE).stdout


def p4_assets(*,functions=None):
    functions = Path(functions) if functions is not None else ROOT.parent / 'functions'
    assembler = runpy.run_path(str(functions / 'delivery/p4/package-brand-collector.py'))
    files = assembler['internal_assets'](lambda path: (functions / path).read_bytes())
    rituals = functions / 'p4/tools/rituals/extension/device'
    assets = {name: (rituals / name).read_bytes() for name in
              ('manifest.json', 'collector.html', 'collector.mjs', 'merchant.mjs', 'transport.mjs')}
    identity = assembler['extension_id'](json.loads(assets['manifest.json'])['key'])
    assets['collector-manifest.json'] = (json.dumps({
        'mode': 'COLLECTOR_ONLY_V1', 'tool': 'rituals', 'extension_id': identity,
        'launch_url': f'chrome-extension://{identity}/collector.html',
        'files': [{'path': p, 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
                  for p, raw in sorted(assets.items())]}, indent=2) + '\n').encode()
    files.update({'collectors/rituals/' + name: raw for name, raw in assets.items()})
    # Loaded for an approved Nespresso assignment only. No native host grant.
    directory = functions / 'p4/tools/nespresso/device'
    for name in ('manifest.json', 'collector.mjs', 'automation.mjs',
                 'browser-bridge.js', 'browser-ui.mjs', 'date-filter.mjs', 'date-range.mjs',
                 'detail-metadata.mjs', 'dom-reader.mjs', 'fields.mjs', 'list-scope.mjs',
                 'network-reader.mjs', 'read-guard.mjs', 'taobao-adapter.mjs'):
        files['collectors/nespresso/' + name] = (directory / name).read_bytes()
    files['biore-reads.json'] = biore_reads(functions)
    modules = set(COLLECTOR_MODULES)
    legacy = {
        'pilot_worker': {'run_af_hco_review_assignment': {'anf_archive','collection_schema','review_result_schema','tools.anf.anf.prepared_input'},
                         'serve_pilot_device': {'anf_employee_host'}},
        'native_host': {'handle': {'external_archive','rituals_archive'}, 'main': {'agent','platform'}},
        'web_device_worker': {'run_web_assignment': {'web_employee'}},
        'portable_review': {'main': {'anf_employee_host'}},
    }
    def imports(node, function=''):
        if isinstance(node, (ast.FunctionDef,ast.AsyncFunctionDef)) and not function:function=node.name
        if isinstance(node, ast.ImportFrom) and node.level == 1 and node.module:
            yield function,node.module
        for child in ast.iter_child_nodes(node):yield from imports(child,function)
    for name in COLLECTOR_MODULES:
        raw=(functions/'p4'/(name+'.py')).read_bytes()
        files['p4/'+name+'.py']=raw
        for node in ast.walk(ast.parse(raw)):
            names=([item.name for item in node.names] if isinstance(node,ast.Import) else [node.module] if isinstance(node,ast.ImportFrom) and node.level==0 and node.module else [])
            if any(value==denied or value.startswith(denied+'.') for value in names for denied in PARENT_FORBIDDEN):
                raise RuntimeError('员工采集父闭包含服务端依赖: '+name)
        for function,dependency in imports(ast.parse(raw)):
            head=dependency.split('.')[0]
            if head in modules:continue
            if head=='tools' and dependency.startswith('tools.bape.client_collector.'):continue
            if dependency=='tools.anf.anf.prepared_input' and dependency in legacy.get(name,{}).get(function,set()):continue
            if head in legacy.get(name,{}).get(function,set()):continue
            raise RuntimeError('员工采集父闭包含非采集依赖: '+name+':'+dependency)
    files['p4/__init__.py']=(functions/'p4/__init__.py').read_bytes()
    for name in COLLECTOR_TOOL_FILES:
        path='p4/tools/bape/client_collector/'+name
        files[path]=(functions/path).read_bytes()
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
a=Analysis([{str(staging/"app.py")!r}],pathex={[str(staging),str(ROOT/"packaging"),str(component_dir)]!r},
    binaries=extra[1],datas=extra[0]+{[(str(component_dir),"p4-components"),(str(staging/"assets"),"assets"),(str(SCHEMA),"backend/docs")]!r},
    hiddenimports=extra[2]+["installer","client_layout"]+{["p4."+name for name in COLLECTOR_MODULES]!r},
    hookspath={[str(ROOT/"packaging/hooks")]!r},excludes={["setuptools",*PARENT_FORBIDDEN]!r},noarchive=False,optimize=0)
for name,source,kind in a.pure:
    if name.startswith('p4.') and name not in {["p4."+name for name in COLLECTOR_MODULES]+["p4.tools","p4.tools.bape","p4.tools.bape.client_collector"]+["p4.tools.bape.client_collector."+name[:-3] for name in COLLECTOR_TOOL_FILES if name.endswith(".py") and name!="__init__.py"]!r}:
        raise RuntimeError('parent contains non-collector P4 module: '+name)
    if any(name==prefix or name.startswith(prefix+'.') for prefix in {list(PARENT_FORBIDDEN)!r}):
        raise RuntimeError('parent contains forbidden dependency: '+name)
for name,source,kind in [*a.binaries,*a.datas]:
    normalized=name.replace(chr(92),'/').replace('/','.')
    if any(normalized==prefix or normalized.startswith(prefix+'.') or normalized.startswith(prefix+'-') for prefix in {list(PARENT_FORBIDDEN)!r}):
        raise RuntimeError('parent contains forbidden runtime file: '+name)
    if kind not in ("BINARY","DATA","EXTENSION"):raise RuntimeError("安装运行文件必须是普通文件")
a.datas=[row for row in a.datas if not row[0].replace(chr(92),'/').startswith('_tcl_data/tzdata/')
    or row[0].replace(chr(92),'/').removeprefix('_tcl_data/tzdata/') in {_PARENT_TCL_ZONES!r}]
pyz=PYZ(a.pure)
thin=EXE(pyz,a.scripts,[],exclude_binaries=True,name="agent",debug=False,
    icon={str(ROOT/"assets"/"baozun-rsc.ico")!r},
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
