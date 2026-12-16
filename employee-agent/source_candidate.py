"""Source-candidate packaging only; no executable installation or OS registration."""
import ast
from hashlib import sha256
import json
from io import BytesIO
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess
import sys
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'packaging'))
from installer import checked, reject_links

BASE = '91f867f25271914fd5d7c8ece62ef8c933aa2d54'
CLIENT_SOURCE = '2b6e0a6d2cefe6e386aef852f8ca2a5cd59617b4'
CLIENT_FILES = ('app.py', 'review_window.py', 'review_adapter.py', 'review_configuration.py', 'source_candidate.py', 'build_review_source.py', 'build.py',
    'p4_components.py','p4-integration-provenance.json','packaging/client_layout.py','packaging/hooks/hook-playwright.sync_api.py',
    'review_child.py', 'review_approval_patch.json', 'review_link.py', 'review_payload.py', 'review_startup.py', 'review_payload_metadata.py', 'native_review_build.py',
    'functions-source-provenance.json',
    'browser_control.py', 'private_data.py', 'native_buttons.py', 'device_identity.py', 'pending_device_binding.py',
    'sit_connection.py', 'sit_device_client.py', 'sit_window.py', 'version.py', 'packaging/installer.py',
    'requirements.txt', 'requirements-lock.txt', 'requirements-build.txt', 'source-provenance.json', 'README.md',
    'desktop_theme.py', 'assets/baozun-rsc.png', 'assets/baozun-rsc.ico', 'packaging_limits.py',
    'packaging/build_compact_installer.py', 'packaging/native_setup_entry.py',
    'packaging/build_slim_installer.py', 'packaging/slim_setup_entry.py',
    'packaging/slim_transport.py', 'packaging/make_slim_transport.py')
MAX_BYTES = 8 * 1024 * 1024

# This is an AF/HCO employee review package, not the entire P4 service. Keep
# shared archive/identity/lease helpers even where their source is mixed.
AF_HCO_FILES = frozenset({
    'p4/__init__.py', 'p4/adapters.py', 'p4/agent.py', 'p4/anf_archive.py',
    'p4/archive_sources.py', 'p4/collection_schema.py', 'p4/core_files.py',
    'p4/file_archive.py', 'p4/pilot_worker.py', 'p4/platform.py',
    'p4/portable_review.py', 'p4/review_employee.py', 'p4/review_result_schema.py',
    'p4/web_authority.py', 'p4/web_device_worker.py', 'p4/web_employee.py',
    'p4/tools/anf/anf/__init__.py', 'p4/tools/anf/anf/app.py',
    'p4/tools/anf/anf/archive_api.py', 'p4/tools/anf/anf/domain.py',
    'p4/tools/anf/anf/pioneer.py', 'p4/tools/anf/anf/records.py',
    'p4/tools/anf/anf/service.py', 'p4/tools/anf/anf/stop_receipts.py',
    'p4/tools/anf/anf/workbooks.py', 'p4/tools/anf/anf/prepared_input.py', 'p4/tools/anf/anf/static/app.js',
    'p4/tools/anf/anf/static/filters.js', 'p4/tools/anf/anf/static/style.css',
    'p4/tools/anf/anf/static/tokens.css',
})
# These imports are inside paths that the fixed AF/HCO entry never selects:
# pilot_worker: tool == 'anf' returns before BAPE; platform: optional Biore
# coordinator flags; app: include_daily=True only; pioneer: daily method only.
EXCLUDED_LEGACY_FILES = frozenset({
    'p4/bape_employee.py', 'p4/bape_pilot.py', 'p4/aape_scope.py',
    # Exact branches unused by the unchanged AF/HCO child; packaged separately
    # in the parent's four-brand collector closure.
    'p4/brand_capture_bridge.py','p4/collector_stop_receipts.py','p4/rituals_device.py','p4/nespresso_device.py','p4/runtime.py',
    'p4/bape_client_runtime.py','p4/bape_stop_receipts.py',
    'p4/collector_transport.py','p4/bape_stop_protocol.py',
    'p4/biore_archive_worker.py', 'p4/biore_handoff.py', 'p4/biore_device.py',
    *('p4/tools/anf/anf/daily_' + name + '.py' for name in (
        'api', 'inputs', 'models', 'pioneer', 'prices', 'records', 'report', 'service', 'trade')),
})


def assert_review_functions_scope(names):
    if set(names) != {'functions/' + name for name in AF_HCO_FILES}:
        raise ValueError('UNAPPROVED_REVIEW_DEPENDENCY')


PRESERVED_AF_MANIFEST = '56d1bdf2299c0c7d952fa0d09806cc224e6919029eb4a1b24e157ca4a97fa2de'


def assert_preserved_review_payload(root):
    """Only the complete already-reviewed AF700 artifact is a production AF input."""
    from review_payload import verify_payload
    value=verify_payload(root,PRESERVED_AF_MANIFEST)
    names={entry['path'].removeprefix('code/') for entry in value['files'] if entry['path'].startswith('code/functions/')}
    if (value['mode']!='NATIVE_REVIEW_CHILD_CANDIDATE' or len(value['files'])!=1159
            or names!={'functions/'+name for name in AF_HCO_FILES}|{'functions/p4/review_acceptance.py'}):
        raise ValueError('UNAPPROVED_PRESERVED_AF_PAYLOAD')
    return value


def _name(value):
    if not isinstance(value, str) or not value or '\\' in value or ':' in value:
        raise ValueError('INVALID_SOURCE_MEMBER')
    p = PurePosixPath(value)
    if p.is_absolute() or p.as_posix() != value or any(part in ('', '.', '..') for part in p.parts):
        raise ValueError('INVALID_SOURCE_MEMBER')
    return value


def _read(root, relative):
    path = root / _name(relative)
    for part in (path, *path.parents):
        reject_links(part)
    if not path.is_file():
        raise ValueError('SOURCE_FILE_REQUIRED')
    return path.read_bytes()


def _functions_closure(root):
    """Include actual Python import dependencies without another copied Functions tree."""
    pending, seen, result = ['p4.review_employee'], set(), {}
    while pending:
        module = pending.pop()
        if module in seen:
            continue
        relative = module.replace('.', '/')
        path = root / (relative + '.py')
        if not path.is_file():
            path = root / relative / '__init__.py'
        if not path.is_file():
            continue  # Third-party modules remain an explicitly external prerequisite.
        seen.add(module)
        relative = path.relative_to(root).as_posix()
        if relative in EXCLUDED_LEGACY_FILES:
            continue
        if relative not in AF_HCO_FILES:
            raise ValueError('UNAPPROVED_REVIEW_DEPENDENCY')
        raw = _read(root, relative)
        result['functions/' + relative] = raw
        for parent in path.relative_to(root).parents:
            init = parent / '__init__.py'
            if parent.parts and (root / init).is_file():
                result['functions/' + init.as_posix()] = _read(root, init.as_posix())
        package = module.split('.') if path.name == '__init__.py' else module.split('.')[:-1]
        for node in ast.walk(ast.parse(raw)):
            if isinstance(node, ast.Import):
                pending.extend(item.name for item in node.names)
            elif isinstance(node, ast.ImportFrom):
                prefix = package[:len(package) - node.level + 1] if node.level else []
                target = '.'.join(prefix + (node.module.split('.') if node.module else []))
                pending.append(target)
                pending.extend(target + '.' + item.name for item in node.names)
    # create_review_app exposes only this existing P4 asset allowlist.
    for name in ('tokens.css', 'style.css', 'filters.js', 'app.js'):
        rel = 'p4/tools/anf/anf/static/' + name
        result['functions/' + rel] = _read(root, rel)
    assert_review_functions_scope(result)
    return result


def build_source_candidate(output, *, root=ROOT):
    root, output = Path(root), checked(output)
    files = {'employee-agent/' + name: _read(root, name) for name in CLIENT_FILES}
    files.update(_functions_closure(root.parent / 'functions'))
    provenance = json.loads(files['employee-agent/source-provenance.json'])
    if provenance['base_commit'] != BASE or provenance['client_source_commit'] != CLIENT_SOURCE:
        raise ValueError('CLIENT_SOURCE_PROVENANCE_MISMATCH')
    manifest = {'format_version': 1, 'mode': 'SOURCE_REVIEW_ADAPTER_CANDIDATE', 'base_commit': BASE,
        'client_source_commit': CLIENT_SOURCE,'client_baseline_commit':'bc17e740ad16900f4fb2ab9d87d833ae1be43289',
        'final_commit': None, 'signed': False, 'runtime_included': False,
        'os_protocol_registered': False, 'sit_verified': False, 'supported_execution_contracts': ['af-hco-review-v1'],
        'portal_origin': 'https://rscsiyu-sit.baozun.com',
        'functions_delivery': 'AF_HCO_REVIEW_ONLY',
        'files': [{'path': name, 'bytes': len(raw), 'sha256': sha256(raw).hexdigest()} for name, raw in sorted(files.items())]}
    encoded = (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    if sum(len(raw) for raw in files.values()) > MAX_BYTES:
        raise ValueError('SOURCE_CANDIDATE_TOO_LARGE')
    output.mkdir(parents=True, exist_ok=False)
    destination = output / ('OpsEmployeeAgent-AFHCO-source-' + BASE[:12] + '.zip')
    with ZipFile(destination, 'x', compression=ZIP_DEFLATED) as archive:
        for name, raw in sorted({**files, 'package-manifest.json': encoded}.items()):
            entry = ZipInfo(name, (1980, 1, 1, 0, 0, 0)); entry.compress_type = ZIP_DEFLATED
            entry.create_system = 3; entry.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(entry, raw)
    digest = sha256(destination.read_bytes()).hexdigest()
    (output / 'SHA256SUMS').write_text(digest + '  ' + destination.name + '\n', encoding='ascii')
    return destination


def _manifest(raw):
    value = json.loads(raw)
    if (value.get('format_version') != 1 or value.get('mode') != 'SOURCE_REVIEW_ADAPTER_CANDIDATE'
            or value.get('base_commit') != BASE or value.get('client_source_commit') != CLIENT_SOURCE
            or value.get('runtime_included') is not False or value.get('os_protocol_registered') is not False
            or value.get('sit_verified') is not False or not isinstance(value.get('files'), list)):
        raise ValueError('INVALID_SOURCE_CANDIDATE')
    seen, total = set(), 0
    for entry in value['files']:
        name = _name(entry['path'])
        if name in seen or type(entry['bytes']) is not int or not 0 <= entry['bytes'] <= MAX_BYTES or not re.fullmatch('[a-f0-9]{64}', entry['sha256']):
            raise ValueError('INVALID_SOURCE_CANDIDATE')
        if not name.startswith(('employee-agent/', 'functions/p4/')):
            raise ValueError('INVALID_SOURCE_MEMBER')
        seen.add(name); total += entry['bytes']
    if total > MAX_BYTES or not {'employee-agent/app.py', 'employee-agent/review_adapter.py', 'functions/p4/review_employee.py'} <= seen:
        raise ValueError('INVALID_SOURCE_CANDIDATE')
    return value


def install_source_candidate(package, destination, expected_sha256):
    """Extract only to a new caller-selected directory; never register or launch."""
    destination = checked(destination)
    raw = Path(package).read_bytes()
    if not isinstance(expected_sha256, str) or sha256(raw).hexdigest() != expected_sha256:
        raise ValueError('SOURCE_PACKAGE_DIGEST_MISMATCH')
    with ZipFile(BytesIO(raw)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError('DUPLICATE_SOURCE_MEMBER')
        for entry in archive.infolist():
            _name(entry.filename)
            if entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16) or entry.file_size > MAX_BYTES:
                raise ValueError('INVALID_SOURCE_MEMBER')
        manifest_raw = archive.read('package-manifest.json')
        manifest = _manifest(manifest_raw)
        expected = {item['path']: item for item in manifest['files']}
        if set(names) != set(expected) | {'package-manifest.json'}:
            raise ValueError('UNEXPECTED_SOURCE_MEMBER')
        contents = {}
        for name, entry in expected.items():
            data = archive.read(name)
            if len(data) != entry['bytes'] or sha256(data).hexdigest() != entry['sha256']:
                raise ValueError('SOURCE_MEMBER_DIGEST_MISMATCH')
            contents[name] = data
    # No writes occur until every archive member has passed validation.
    destination.mkdir(parents=True, exist_ok=False)
    for name, data in {**contents, 'package-manifest.json': manifest_raw}.items():
        path = destination / name; path.parent.mkdir(parents=True, exist_ok=True)
        with path.open('xb') as target:
            target.write(data)
    return verify_source_candidate(destination)


def verify_source_candidate(root):
    root = checked(root)
    manifest = _manifest(_read(root, 'package-manifest.json'))
    wanted = {entry['path'] for entry in manifest['files']} | {'package-manifest.json'}
    actual = set()
    for path in root.rglob('*'):
        reject_links(path)
        if path.is_file():
            actual.add(path.relative_to(root).as_posix())
    if actual != wanted:
        raise ValueError('SOURCE_INSTALLATION_CONTENT_CHANGED')
    for entry in manifest['files']:
        raw = _read(root, entry['path'])
        if len(raw) != entry['bytes'] or sha256(raw).hexdigest() != entry['sha256']:
            raise ValueError('SOURCE_INSTALLATION_CONTENT_CHANGED')
    return manifest


def protocol_plan(installation, runtime):
    installation, runtime = checked(installation), Path(runtime)
    verify_source_candidate(installation)
    if not runtime.is_absolute() or not runtime.is_file() or runtime.suffix.lower() != '.exe':
        raise ValueError('APPROVED_EXTERNAL_PYTHON_REQUIRED')
    reject_links(runtime)
    argv = [str(runtime), '-I', '-B', str(installation / 'employee-agent/app.py'), '--review-url', '%1']
    return {'status': 'NOT_REGISTERED', 'scheme': 'ops-p4-review',
        'registry_path': r'HKCU\Software\Classes\ops-p4-review\shell\open\command',
        'argv': argv, 'command': subprocess.list2cmdline(argv[:-1]) + ' "%1"', 'portal_origin': 'https://rscsiyu-sit.baozun.com'}
