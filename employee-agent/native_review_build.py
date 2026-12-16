"""Offline dual-runtime candidate using only verified existing local artifacts."""
import ast
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

from review_payload import MANIFEST, DIRECTORY, payload_slot, verify_payload, reject_path
from source_candidate import BASE, CLIENT_SOURCE, assert_preserved_review_payload, PRESERVED_AF_MANIFEST
from version import VERSION, DELIVERY_MODE
from packaging_limits import require_installer_size

ROOT = Path(__file__).resolve().parent
PARENT_FILES = ('app.py', 'review_window.py', 'review_adapter.py', 'review_configuration.py', 'review_link.py', 'review_payload.py', 'private_data.py', 'browser_control.py',
    'device_identity.py', 'native_buttons.py', 'pending_device_binding.py', 'sit_connection.py', 'sit_device_client.py', 'sit_window.py', 'version.py',
    'desktop_theme.py', 'assets/baozun-rsc.png','p4_components.py')

# Fixed original build artifact, never a user installation or a caller override.
PRESERVED_AF_ARTIFACT = Path('D:/AI_DEV/artifacts/ops-platform-v2/p4-preserved-af-speed-20261211')
PRESERVED_AF_PAYLOAD = PRESERVED_AF_ARTIFACT/'release/review-payloads/56d1bdf2299c0c7d'
PRESERVED_AF_PROOF = PRESERVED_AF_ARTIFACT/'source-proof.json'
PRESERVED_AF_PROOF_SHA256 = 'e810c226902949250cd529634f277f9266b96c82086cf59f3a5a8108376e163a'
PRESERVED_AF_SOURCE = '70066dce932fb2681bab5de6be462e587f9a2487'


PIONEER_PATH = 'functions/p4/tools/anf/anf/pioneer.py'
PIONEER_SHA256 = '79c2583a17a25d4b0945a2b3cfe9c8c9a786cbd67ef6e18fdc332c3ef37276ee'


def preserved_af_provenance():
    raw=reject_path(PRESERVED_AF_PROOF).read_bytes()
    if sha256(raw).hexdigest()!=PRESERVED_AF_PROOF_SHA256:
        raise ValueError('PRESERVED_AF_SOURCE_PROOF_CHANGED')
    proof=json.loads(raw)
    declaration=assert_preserved_review_payload(PRESERVED_AF_PAYLOAD)
    rows=proof.get('source_files', [])
    if (proof.get('source_fixed_commit')!=PRESERVED_AF_SOURCE
            or proof.get('payload_sha256')!=PRESERVED_AF_MANIFEST
            or proof.get('all_packaged_source_matches_fixed_commit') is not True
            or len(rows)!=52 or len({row['path'] for row in rows})!=48):
        raise ValueError('PRESERVED_AF_SOURCE_PROOF_CHANGED')
    code={entry['path'].removeprefix('code/'):entry['sha256']
          for entry in declaration['files'] if entry['path'].startswith('code/')}
    sources={row['path']:row for row in rows}
    if (len(code)!=36 or {row['path'] for row in rows[16:]}!=set(code)
            or len({row['path'] for row in rows[:16]})!=16
            or any(sources.get(name, {}).get('packaged_sha256')!=digest for name,digest in code.items())):
        raise ValueError('PRESERVED_AF_SOURCE_PROOF_CHANGED')
    # The fixed proof lists 16 parent snapshots then 36 child sources; four
    # client files occur in both roles and both physical copies are verified.
    for index,row in enumerate(rows):
        name=row['path']
        source=(PRESERVED_AF_PAYLOAD/'code'/name if index>=16 else
                PRESERVED_AF_ARTIFACT/'native-source'/name.removeprefix('employee-agent/'))
        packaged=reject_path(source).read_bytes()
        normalized=packaged if name.endswith('.png') else packaged.replace(b'\r\n',b'\n')
        if (sha256(packaged).hexdigest()!=row['packaged_sha256']
                or sha256(normalized).hexdigest()!=row['git_normalized_sha256']):
            raise ValueError('PRESERVED_AF_SOURCE_PROOF_CHANGED')
    return {'kind':'VERIFIED_AF700_ARTIFACT','payload_sha256':PRESERVED_AF_MANIFEST,
            'artifact':str(PRESERVED_AF_PAYLOAD),'source_proof_sha256':PRESERVED_AF_PROOF_SHA256,
            'source_fixed_commit':PRESERVED_AF_SOURCE,'source_file_count':52,'code_file_count':36}


def assemble_review_payload(output, *, fixture=None):
    if fixture is not None:
        return _assemble_fixture_review_payload(output,fixture=fixture)
    output=reject_path(output)
    if output.exists():raise FileExistsError(output)
    declaration=assert_preserved_review_payload(PRESERVED_AF_PAYLOAD)
    preserved_af_provenance()
    # Exact declared set only; no link following or merging into an old output.
    output.mkdir(parents=True,exist_ok=False)
    for name in [MANIFEST,*[entry['path'] for entry in declaration['files']]]:
        origin=reject_path(PRESERVED_AF_PAYLOAD/name)
        destination=output/name;destination.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(origin,destination)
    assert_preserved_review_payload(output)
    return PRESERVED_AF_MANIFEST


def approval_sources():
    """Preserve the AF700 two-profile locks, synthetic protocol and isolated runtime."""
    raw_patch = (ROOT / 'review_approval_patch.json').read_bytes()
    if sha256(raw_patch).hexdigest() != '52d18e301baa2185561a61c96fd30229e518bf183e940beaa072fc4aba1ab50c':
        raise ValueError('INVALID_APPROVAL_PATCH_DIGEST')
    patch = json.loads(raw_patch)
    if set(patch) != {'code/employee-agent/private_data.py', 'code/employee-agent/review_child.py', 'code/functions/p4/portable_review.py',
                      'code/functions/p4/review_employee.py', 'code/functions/p4/pilot_worker.py',
                      'code/functions/p4/tools/anf/anf/records.py'}:
        raise ValueError('INVALID_APPROVAL_SOURCE_SET')
    for name, changes in patch.items():
        raw = reject_path(PRESERVED_AF_PAYLOAD / name).read_bytes().replace(b'\r\n', b'\n')
        if sha256(raw).hexdigest() != changes['base_sha256']:
            raise ValueError('INVALID_APPROVAL_BASE')
        lines = raw.decode().splitlines(True)
        for change in reversed(changes['changes']):
            start = change['line'] - 1
            end = start + len(change['before'])
            if lines[start:end] != change['before']:
                raise ValueError('INVALID_APPROVAL_PATCH')
            lines[start:end] = change['after']
        updated = ''.join(lines).encode()
        compile(updated, name, 'exec')
        yield name, updated

    # Only this reviewed collector replaces its AF700 counterpart. Keep all other
    # Python sources, runtime and browser dependencies under the original pins.
    name = 'code/' + PIONEER_PATH
    base = reject_path(PRESERVED_AF_PAYLOAD / name).read_bytes()
    if sha256(base).hexdigest() != 'ef47f1e4b85b51343a7cf335a9c5503a9a4b2bf7289940959f51b9e57c036c26':
        raise ValueError('INVALID_PIONEER_BASE')
    updated = reject_path(ROOT.parent / PIONEER_PATH).read_bytes()
    if sha256(updated).hexdigest() != PIONEER_SHA256:
        raise ValueError('INVALID_PIONEER_SOURCE')
    compile(updated, name, 'exec')
    yield name, updated


def approval_manifest(declaration, replacements):
    manifest = dict(declaration, preserved_af_manifest_sha256=PRESERVED_AF_MANIFEST)
    manifest['files'] = [dict(row, bytes=len(replacements[row['path']]),
                              sha256=sha256(replacements[row['path']]).hexdigest())
                         if row['path'] in replacements else row for row in declaration['files']]
    return (json.dumps(manifest, sort_keys=True, indent=2) + '\n').encode()


def apply_approval(output):
    declaration = assert_preserved_review_payload(output)
    replacements = dict(approval_sources())
    for name, raw in replacements.items():
        reject_path(output / name).write_bytes(raw)
    manifest = approval_manifest(declaration, replacements)
    (output / MANIFEST).write_bytes(manifest)
    return sha256(manifest).hexdigest()


def verify_approved_payload(payload):
    declaration = assert_preserved_review_payload(PRESERVED_AF_PAYLOAD)
    manifest = approval_manifest(declaration, dict(approval_sources()))
    return verify_payload(payload, sha256(manifest).hexdigest())


def _hash(path):
    return sha256(Path(path).read_bytes()).hexdigest()


def _assemble_fixture_review_payload(output, *, fixture):
    """Derive a visibly test-only launcher from the same fixed production bytes."""
    assemble_review_payload(output)
    child=Path(output)/'code/employee-agent/review_child.py'
    shutil.copyfile(child,child.with_name('review_child_original.py'))
    child.write_bytes(reject_path(fixture).read_bytes())
    manifest=json.loads((Path(output)/MANIFEST).read_bytes())
    manifest['mode']='LOCAL_SYNTHETIC_TEST_ONLY'
    manifest['preserved_af_manifest_sha256']=PRESERVED_AF_MANIFEST
    manifest['files']=[{'path':p.relative_to(output).as_posix(),'bytes':p.stat().st_size,'sha256':_hash(p)}
                       for p in sorted(Path(output).rglob('*')) if p.is_file() and p.name!=MANIFEST]
    raw=(json.dumps(manifest,sort_keys=True,indent=2)+'\n').encode()
    (Path(output)/MANIFEST).write_bytes(raw)
    digest=sha256(raw).hexdigest();verify_payload(output,digest)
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
    output=reject_path(output);output.mkdir(parents=True,exist_ok=False)
    staged_payload=output/'child-staging'
    payload_hash=assemble_review_payload(staged_payload,fixture=fixture)
    if not fixture:
        payload_hash = apply_approval(staged_payload)
    release=output/'release';release.mkdir()
    payload=release/DIRECTORY/payload_slot(payload_hash);payload.parent.mkdir();staged_payload.rename(payload)
    declaration=verify_payload(payload,payload_hash) if fixture else verify_approved_payload(payload)
    af_sources={entry['path'].removeprefix('code/'):(payload/entry['path']).read_bytes()
                for entry in declaration['files'] if entry['path'].startswith('code/')}
    af_provenance={'kind':'LOCAL_SYNTHETIC_TEST_ONLY'} if fixture else preserved_af_provenance()
    staging=output/'native-source';staging.mkdir()
    snapshots={}
    for name in parent_source_files():
        raw=(ROOT/name).read_bytes();target=staging/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
        snapshots[name]=sha256(raw).hexdigest()
    (staging/'review_payload_metadata.py').write_text('MANIFEST_SHA256 = '+repr(payload_hash)+'\n',encoding='utf-8')
    component_dir=output/'p4-components'
    for name,raw in components.items():
        target=component_dir/name;target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
    node=build.prepare_parent_node()
    cache,temporary=output/'build-cache',output/'build-tmp';cache.mkdir();temporary.mkdir()
    env=dict(os.environ,PYINSTALLER_CONFIG_DIR=str(cache),TEMP=str(temporary),TMP=str(temporary),PYI_PLAYWRIGHT_NODE=str(node))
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
        if not fixture:
            verify_approved_payload(payload)
            if preserved_af_provenance()!=af_provenance:raise ValueError('PRESERVED_AF_SOURCE_PROOF_CHANGED')
        if build.digest(build.SCHEMA)!=schema_hash or build.source_snapshot()!=snapshot or build.p4_assets()!=components:
            raise ValueError('CLIENT_SOURCE_CHANGED_DURING_BUILD')
    unchanged()
    source_zip=output/'source-snapshot.zip'
    with zipfile.ZipFile(source_zip,'x',compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr('backend/docs/execution-envelope.schema.json',build.SCHEMA.read_bytes())
        for name in snapshot:z.writestr('employee-agent/'+name,(ROOT/name).read_bytes())
        for name,raw in components.items():z.writestr('p4-components/'+name,raw)
        for name,raw in af_sources.items():z.writestr('af-child/'+name,raw)
        z.writestr('af-child/'+MANIFEST,(payload/MANIFEST).read_bytes())
        if not fixture:
            z.writestr('af-child-source-proof.json',PRESERVED_AF_PROOF.read_bytes())
    unchanged()
    base_bytes=sum(item['size'] for item in record['files'].values())
    optional_bytes=sum(item['size'] for item in record['optional_files'].values())
    manifest={'version':VERSION,'mode':'LOCAL_SYNTHETIC_TEST_ONLY' if fixture else DELIVERY_MODE,
        'signed':False,'source_base':BASE,'client_source_commit':CLIENT_SOURCE,'final_commit':None,
        'client_baseline_commit':'bc17e740ad16900f4fb2ab9d87d833ae1be43289',
        'p4_increment_base':'bc81addf1f9dc0117ff9186c77834be9848e5dfa',
        'parent_dependencies':dependencies,'parent_source_files':snapshots,'source_files':snapshot,'schema_sha256':schema_hash,
        'parent_playwright':'1.65.3','child_playwright':'1.65.3','worker_runtime_version':'1.0.0',
        'af_payload_source':af_provenance,
        'af_pioneer_sha256':None if fixture else PIONEER_SHA256,
        'af_approval_patch_sha256':None if fixture else _hash(ROOT / 'review_approval_patch.json'),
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
