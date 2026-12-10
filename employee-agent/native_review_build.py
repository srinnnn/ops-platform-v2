"""Offline dual-runtime candidate using only verified existing local artifacts."""
import ast
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import sys
from zipfile import ZipFile

from review_payload import MANIFEST, DIRECTORY, payload_slot, verify_payload, reject_path
from source_candidate import BASE, CLIENT_SOURCE, _functions_closure, assert_review_functions_scope
from version import VERSION, DELIVERY_MODE
from packaging_limits import require_installer_size

ROOT = Path(__file__).resolve().parent
ANF_RELEASE = Path('D:/AI_DEV/artifacts/anf/releases/v9/build-7i9ptgkn/ANF-Review-0.2.0-v9-windows-x64')
ANF_MANIFEST = '657bcca4468956dcda054a5efd81d0cf38376316c0daf03b08424842475ff53e'
WHEEL_ROOT = Path('D:/AI_DEV/artifacts/ops-platform-v2/functions-first-daily-legacy-p4/delivery/p4/runtime')
MISSING_WHEELS = ('httpx-0.27.0-py3-none-any.whl', 'httpcore-1.0.9-py3-none-any.whl', 'certifi-2026.11.20-py3-none-any.whl', 'sniffio-1.3.1-py3-none-any.whl')
PARENT_FILES = ('app.py', 'review_adapter.py', 'review_link.py', 'review_payload.py', 'private_data.py', 'browser_control.py',
    'device_identity.py', 'native_buttons.py', 'pending_device_binding.py', 'sit_connection.py', 'sit_device_client.py', 'sit_window.py', 'version.py',
    'desktop_theme.py', 'assets/baozun-rsc.png','p4_components.py')
CHILD_FILES = ('review_child.py', 'review_link.py', 'private_data.py', 'browser_control.py', 'device_identity.py')


def _hash(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def assemble_review_payload(output, *, fixture=None):
    """New output only; all inputs are read and checked, never installed/mutated."""
    output = reject_path(output)
    declaration = (ANF_RELEASE / 'manifest.json').read_bytes()
    if sha256(declaration).hexdigest() != ANF_MANIFEST:
        raise ValueError('ANF_RUNTIME_DECLARATION_CHANGED')
    original = json.loads(declaration)
    files = {}
    for name, digest in original['files'].items():
        if not name.startswith('runtime/'):
            continue
        path = reject_path(ANF_RELEASE / 'payload' / name)
        if _hash(path) != digest:
            raise ValueError('ANF_RUNTIME_CONTENT_CHANGED')
        files[name] = path
    # The existing ANF distribution omits HTTPX. Extract only approved local
    # wheels into a separate vendor; leave ANF's own AnyIO/Pydantic/Playwright.
    sums = {name:digest for digest,name in (line.split() for line in (ROOT.parent / 'functions/delivery/p4/runtime/SHA256SUMS').read_text().splitlines() if line.strip())}
    generated = {}
    for name in MISSING_WHEELS:
        raw = reject_path(WHEEL_ROOT / 'wheels' / name).read_bytes()
        if sha256(raw).hexdigest() != sums.get('wheels/' + name):
            raise ValueError('REVIEW_VENDOR_WHEEL_CHANGED')
        with ZipFile(BytesIO(raw)) as archive:
            for info in archive.infolist():
                member = PurePosixPath(info.filename)
                if info.is_dir():
                    continue
                if member.is_absolute() or '..' in member.parts or member.as_posix() != info.filename or ':' in info.filename or '\\' in info.filename or stat.S_ISLNK(info.external_attr >> 16):
                    raise ValueError('REVIEW_VENDOR_WHEEL_INVALID')
                path = 'vendor/' + info.filename
                if path in generated:
                    raise ValueError('REVIEW_VENDOR_WHEEL_DUPLICATE')
                generated[path] = archive.read(info)
    generated.update({'code/' + name: raw for name,raw in _functions_closure(ROOT.parent / 'functions').items()})
    assert_review_functions_scope(name.removeprefix('code/') for name in generated if name.startswith('code/functions/'))
    for name in CHILD_FILES:
        generated['code/employee-agent/' + name] = (ROOT / name).read_bytes()
    if fixture is not None:
        # Test-only immutable child launcher, never part of the release build.
        generated['code/employee-agent/review_child_original.py'] = generated['code/employee-agent/review_child.py']
        generated['code/employee-agent/review_child.py'] = Path(fixture).read_bytes()
    output.mkdir(parents=True, exist_ok=False)
    for name,path in files.items():
        destination = output / name; destination.parent.mkdir(parents=True, exist_ok=True); shutil.copyfile(path, destination)
    # CPython's embedded ._pth 'import site' overrides -S. The original release
    # remains unchanged; this derived package configuration explicitly disables
    # site hooks and parent-directory searching while retaining pinned libraries.
    path_config = output / 'runtime/python312._pth'
    original_path_config_sha256 = _hash(path_config)
    path_config.write_bytes(b'python312.zip\n.\nLib/site-packages\n')
    for name,raw in generated.items():
        destination = output / name; destination.parent.mkdir(parents=True, exist_ok=True); destination.write_bytes(raw)
    manifest = {'format_version': 1, 'mode': 'LOCAL_SYNTHETIC_TEST_ONLY' if fixture else 'NATIVE_REVIEW_CHILD_CANDIDATE',
        'base_commit': BASE, 'client_source_commit': CLIENT_SOURCE,
        'client_baseline_commit':'bc17e740ad16900f4fb2ab9d87d833ae1be43289','final_commit': None, 'gui_version': VERSION,
        'portal_origin': 'https://rscsiyu-sit.baozun.com', 'playwright': '1.63.0', 'worker_runtime_version': '1.0.0',
        'original_runtime_manifest_sha256': ANF_MANIFEST,
        'functions_delivery': 'AF_HCO_REVIEW_ONLY',
        'runtime_config_overlay': {'path':'runtime/python312._pth','original_sha256':original_path_config_sha256,
            'sha256':_hash(path_config),'reason':'disable site hooks and parent path in derived package only'},
        'functions_source_provenance':{'baseline':json.loads((ROOT/'functions-source-provenance.json').read_text('utf-8')),
            'current_files':{name:sha256(raw).hexdigest() for name,raw in _functions_closure(ROOT.parent/'functions').items()}}, 'files': []}
    for path in sorted(p for p in output.rglob('*') if p.is_file()):
        manifest['files'].append({'path': path.relative_to(output).as_posix(), 'bytes': path.stat().st_size, 'sha256': _hash(path)})
    raw = (json.dumps(manifest, sort_keys=True, indent=2) + '\n').encode('utf-8'); (output / MANIFEST).write_bytes(raw)
    digest = sha256(raw).hexdigest(); verify_payload(output, digest)
    return digest


def parent_source_files():
    """Retain all original app routes, including lazy demo/self-check modules."""
    files=set(PARENT_FILES);queue=list(PARENT_FILES)
    while queue:
        name=queue.pop()
        if not name.endswith('.py'):continue
        for node in ast.walk(ast.parse((ROOT/name).read_bytes())):
            imports=[item.name for item in node.names] if isinstance(node,ast.Import) else [node.module] if isinstance(node,ast.ImportFrom) and node.level==0 and node.module else []
            for module in imports:
                local=module.split('.')[0]+'.py'
                if (ROOT/local).is_file() and local not in files:files.add(local);queue.append(local)
    return sorted(files)


def build_native_review(output, *, fixture=None, installer=False):
    import build
    import lzma
    import zipfile
    if os.name != 'nt' or not Path(output).is_absolute():
        raise ValueError('WINDOWS_ABSOLUTE_OUTPUT_REQUIRED')
    dependencies=build.verify_locked_versions()
    if installer:
        raise ValueError('USE_EXISTING_COMPACT_INSTALLER_STEP')
    schema_hash=build.digest(build.SCHEMA)
    if schema_hash!='f8cf70d6ecf93c8ee5e4183afbe9775c5251e2a1c80e58f2ec3b4d0e353c7374':
        raise ValueError('CORE_SCHEMA_CHANGED')
    snapshot=build.source_snapshot()
    components=build.p4_assets()
    af_sources=_functions_closure(ROOT.parent/'functions')
    output=reject_path(output);output.mkdir(parents=True,exist_ok=False)
    staged_payload=output/'child-staging'
    payload_hash=assemble_review_payload(staged_payload,fixture=fixture)
    release=output/'release';release.mkdir()
    payload=release/DIRECTORY/payload_slot(payload_hash);payload.parent.mkdir();staged_payload.rename(payload)
    verify_payload(payload,payload_hash)
    staging=output/'native-source';staging.mkdir()
    snapshots={}
    for name in parent_source_files():
        raw=(ROOT/name).read_bytes();target=staging/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
        snapshots[name]=sha256(raw).hexdigest()
    (staging/'review_payload_metadata.py').write_text('MANIFEST_SHA256 = '+repr(payload_hash)+'\n',encoding='utf-8')
    component_dir=output/'p4-components'
    for name,raw in components.items():
        target=component_dir/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
    archive=build.prepare_parent_node(output)
    cache,temporary=output/'build-cache',output/'build-tmp';cache.mkdir();temporary.mkdir()
    env=dict(os.environ,PYINSTALLER_CONFIG_DIR=str(cache),TEMP=str(temporary),TMP=str(temporary),PYI_PLAYWRIGHT_NODE_XZ=str(archive))
    spec=build.parent_spec(output,staging,component_dir)
    subprocess.run([sys.executable,'-m','PyInstaller','--noconfirm','--distpath',str(output/'client'),
        '--workpath',str(output/'client-work'),str(spec)],check=True,cwd=staging,env=env)
    layout_root=output/'client/app'
    for path in layout_root.iterdir():
        if path.name not in ('agent.exe','_internal'):raise ValueError('UNEXPECTED_PARENT_LAYOUT')
        target=release/path.name
        shutil.copytree(path,target) if path.is_dir() else shutil.copyfile(path,target)
    sys.path.insert(0,str(ROOT/'packaging'))
    from client_layout import validate_layout,verify_layout
    record=build.installation_record(release);validate_layout(record);verify_layout(release,record)
    (release/'installation-files.json').write_text(json.dumps(record,sort_keys=True,indent=2)+'\n',encoding='utf-8')
    receipt={'format_version':1,'agent_sha256':_hash(release/'agent.exe'),'payload_sha256':payload_hash}
    (release/'review-release.json').write_text(json.dumps(receipt,sort_keys=True)+'\n',encoding='utf-8')
    def unchanged():
        if build.digest(build.SCHEMA)!=schema_hash or build.source_snapshot()!=snapshot or build.p4_assets()!=components or _functions_closure(ROOT.parent/'functions')!=af_sources:
            raise ValueError('CLIENT_SOURCE_CHANGED_DURING_BUILD')
    unchanged()
    source_zip=output/'source-snapshot.zip'
    with zipfile.ZipFile(source_zip,'x',compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr('backend/docs/execution-envelope.schema.json',build.SCHEMA.read_bytes())
        for name in snapshot:z.writestr('employee-agent/'+name,(ROOT/name).read_bytes())
        for name,raw in components.items():z.writestr('p4-components/'+name,raw)
        for name,raw in af_sources.items():z.writestr('af-child/'+name,raw)
    unchanged()
    base_bytes=sum(item['size'] for item in record['files'].values())
    optional_bytes=sum(item['size'] for item in record['optional_files'].values())
    manifest={'version':VERSION,'mode':'LOCAL_SYNTHETIC_TEST_ONLY' if fixture else DELIVERY_MODE,
        'signed':False,'source_base':BASE,'client_source_commit':CLIENT_SOURCE,'final_commit':None,
        'client_baseline_commit':'bc17e740ad16900f4fb2ab9d87d833ae1be43289',
        'p4_increment_base':'bc81addf1f9dc0117ff9186c77834be9848e5dfa',
        'parent_dependencies':dependencies,'parent_source_files':snapshots,'source_files':snapshot,'schema_sha256':schema_hash,
        'parent_playwright':'1.65.3','child_playwright':'1.63.0','worker_runtime_version':'1.0.0',
        'payload_sha256':payload_hash,'client_sha256':receipt['agent_sha256'],'installer_sha256':None,
        'installed_base_bytes':base_bytes,'installed_optional_bytes':optional_bytes,'installed_bytes':base_bytes+optional_bytes,
        'af_payload_bytes':sum(p.stat().st_size for p in payload.rglob('*') if p.is_file()),
        'source_archive_sha256':_hash(source_zip),'component_files':json.loads(components['component-manifest.json'])['files'],
        'sit_verified':False,'merchant_verified':False,'protocol_registered':False,'delivery_acceptance':False}
    (output/'build-manifest.json').write_text(json.dumps(manifest,sort_keys=True,indent=2)+'\n',encoding='utf-8')
    return manifest


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__); parser.add_argument('--output', type=Path, required=True)
    print(json.dumps(build_native_review(parser.parse_args().output), ensure_ascii=False))
