"""Verify canonical application blobs and their fixed company build bindings offline."""
from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import os
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[^\s@]+@sha256:[a-f0-9]{64}")
ADAPTATIONS = {"core": {"Jenkinsfile"}, "portal": {"Jenkinsfile", "tools/bee-publish-portal-46.sh"}}
RETIRED_CORE_PLANS = frozenset("backend/docs/" + name + ".md" for name in (
    "BRAND_MODEL_GAP_MATRIX", "DATABASE_PORTABILITY_GAP_MATRIX", "CONTRACT_GAP_REMEDIATION_V1"))
CANDIDATE_PATH = ROOT / 'governance/p4-three-brand-candidate.json'
DICTIONARY_CANDIDATE_PATH = ROOT / 'governance/tencent-platform-dictionary-candidate.json'
P4_CANDIDATE_KIND = 'P4_THREE_BRAND_CANDIDATE'
DICTIONARY_CANDIDATE_KIND = 'TENCENT_PLATFORM_DICTIONARY_CANDIDATE'
COMPONENT_TARGETS = {'core': ('backend', 'ops-core', 'main'),
                     'portal': ('frontend', 'ops-portal', 'build/portal-bee-static-build'),
                     'functions': ('functions', 'ops-p1-data', 'master')}
HEX256 = re.compile(r'[a-f0-9]{64}')
PUBLIC_PATH = 'governance/public-platform-candidate.json'
PUBLIC_HISTORY = '7306631645d973796cc2326f08043a47438cc8da'


def documentation_updates(record: dict, archived: dict, current: dict) -> dict:
    """Bind this approved documentation cleanup without rebinding old images."""
    if record.get("schema_version") != 1 or not SHA.fullmatch(record.get("source_commit", "")):
        raise ValueError("Invalid documentation maintenance provenance")
    changes = {}
    for item in record["changes"]:
        path = item["path"]
        before = tuple(item["before"])
        after = tuple(item["after"]) if item["after"] is not None else None
        if (path in changes or before != archived.get(path) or before[0] != "100644"
                or not SHA.fullmatch(before[1]) or before == after):
            raise ValueError("Documentation maintenance must match original Git object and actual change")
        if (after is None and path not in RETIRED_CORE_PLANS
                or after is not None and (path != "backend/README.md" or after[0] != "100644" or not SHA.fullmatch(after[1]))):
            raise ValueError("Documentation maintenance cannot change application code or protected contracts")
        changes[path] = (before, after)
    return changes


def source_git(*args, input_data=None):
    try:
        return subprocess.check_output(
            ['git', '--no-replace-objects', '--no-optional-locks', '-C', str(ROOT), *args],
            input=input_data, stderr=subprocess.PIPE,
            env={**os.environ, 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'})
    except (OSError, subprocess.CalledProcessError):
        raise ValueError('Source Git object or required ancestry is unavailable') from None


def tree(ref: str) -> dict[str, tuple[str, str]]:
    result = {}
    for item in source_git('ls-tree', '-rz', ref).split(b"\0"):
        if item:
            metadata, path = item.split(b"\t", 1)
            mode, kind, oid = metadata.decode().split()
            if kind != "blob":
                raise ValueError("Unexpected non-file source entry")
            result[path.decode()] = (mode, oid)
    return result



def _manifest_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def archived_delivery_files():
    """Read only fixed Git objects. Historical receipts cannot satisfy fixed_evidence()."""
    files = {name: entry for name, entry in tree(PUBLIC_HISTORY).items()
             if (name.startswith('governance/evidence/joint-')
                 or name.startswith('governance/evidence/p4-company-')
                 or name.startswith('governance/evidence/tencent-youshu-sit-acceptance-')
                 or name == 'governance/v2-base-delivery.json'
                 or re.fullmatch(r'governance/[^/]+-candidate\.json', name))}
    if len(files) != 33 or _manifest_digest(files) != 'ede2f01d4649c549b6290e49f541e15e975ffe34d659085f2280f0f6c6f016ad':
        raise ValueError('Original delivery inventory changed')
    return files


def _read_archived(files):
    ids = ''.join(oid + '\n' for _, oid in files.values())
    stream = io.BytesIO(source_git('cat-file', '--batch', input_data=ids.encode()))
    records = {}
    for path, (mode, oid) in files.items():
        fields = stream.readline(128).split()
        if (mode != '100644' or len(fields) != 3 or fields[:2] != [oid.encode(), b'blob'] or
                not fields[2].isdigit()):
            raise ValueError('Missing historical delivery record')
        raw = stream.read(int(fields[2]))
        if (len(raw) != int(fields[2]) or stream.read(1) != b'\n' or
                hashlib.sha1(b'blob ' + fields[2] + b'\0' + raw, usedforsecurity=False).hexdigest() != oid):
            raise ValueError('Corrupt historical delivery record')
        records[path] = raw
    if stream.read(1):
        raise ValueError('Unexpected historical delivery object')
    return records


def _project_policy():
    # The approved project names, exact delivery branch and three reviewed
    # exclusions belong to the historical delivery, never to a new registration.
    built = 'governance/evidence/joint-three-component-built-source-8c03188.json'
    original = _read_archived({p: entry for p, entry in archived_delivery_files().items()
                               if p.endswith('-candidate.json') or p == built})
    record = json.loads(original.pop(built))
    kinds = {name: json.loads(raw)['kind'] for name, raw in original.items()}
    branch = record['components']['functions']['target_branch']
    excluded = {}
    for item in record['file_mapping']:
        path = item['component_path']
        if (item['component'] == 'functions' and item['role'] == 'source_only' and
                (re.fullmatch('p4/tools/[^/]+/manifest[.]json', path) or path == 'p2-image/backend/requirements.txt')):
            excluded[path] = item['source_only_kind']
    if _manifest_digest([kinds, branch, excluded]) != 'cec02acb2b9586a12c8dfefa7191696ea3a019601ed67f53f42ec4d2746049c2':
        raise ValueError('Unexpected historical candidate, branch or exception')
    return {kind: ROOT / name for name, kind in kinds.items()
            if kind not in (P4_CANDIDATE_KIND, DICTIONARY_CANDIDATE_KIND)}, branch, excluded


PROJECT_PATHS, APPROVED_FUNCTIONS_BRANCH, FUNCTIONS_BRANCH_EXCLUSIONS = _project_policy()
CANDIDATE_KINDS = (P4_CANDIDATE_KIND, DICTIONARY_CANDIDATE_KIND, *PROJECT_PATHS)


def verify_archived_receipts(records):
    # Validate historic links against Git bytes only. Old workstation paths
    # recorded as provenance are never opened.
    referenced = set()
    for suffix in ('', '-a5ebfe9', '-8c03188'):
        prefix = 'governance/evidence/joint-three-component-'
        built = prefix + 'built-source' + suffix + '.json'
        check = prefix + 'release-validation' + suffix + '.json'
        release = json.loads(records[built])
        result = json.loads(records[check])
        if (result.get('exit_code') != 0 or result.get('status') != 'PASS' or result.get('error')
                or result.get('source_only_candidate_restored_byte_exact') is not True
                or result['source_commit'] != release['source_commit']
                or result['built_record_sha256'] != hashlib.sha256(records[built]).hexdigest()
                or release['release_state'] != 'BUILT' or set(release['components']) != set(COMPONENT_TARGETS)):
            raise ValueError('Historical joint validation mismatch')
        referenced.update((built, check))
        for component in release['components'].values():
            for record, key in ((component, 'preservation_receipt'), (component['BEE'], 'receipt')):
                path = record[key + '_path']
                if (path not in records or path in referenced
                        or hashlib.sha256(records[path]).hexdigest() != record[key + '_sha256']):
                    raise ValueError('Historical receipt mismatch')
                referenced.add(path)
    if referenced != {p for p in records if p.startswith('governance/evidence/joint-')}:
        raise ValueError('Incomplete joint receipt set')


def _historical_proofs():
    # Keep these facts independent of the workspace supplying new release
    # evidence. File names and JSON formatting are not receipt identities.
    archive = _read_archived(archived_delivery_files())
    verify_archived_receipts(archive)
    identities, digests = set(), set()
    for name, raw in archive.items():
        if name.startswith('governance/evidence/'):
            digests.update((hashlib.sha256(raw).hexdigest(), _manifest_digest(json.loads(raw))))
        if 'joint-three-component-built-source' in name or name == 'governance/v2-base-delivery.json':
            for component, info in json.loads(raw)['components'].items():
                job = info['BEE']
                identities.update({
                    ('delivery', info.get('delivery_sha') or info['company_sha']),
                    ('image', info['image_digest_ref'].rsplit('@', 1)[-1].lower()),
                    ('build', job['id']),
                    ('job', component, info.get('target_branch') or info['company_branch'], job['number']),
                })
    return frozenset(identities), frozenset(digests)


PRIOR_BUILDS, PRIOR_RECEIPTS = _historical_proofs()


def _require_current_build(name, component):
    job = component['BEE']
    if (('delivery', component['delivery_sha']) in PRIOR_BUILDS
            or ('image', component['image_digest_ref'].rsplit('@', 1)[-1].lower()) in PRIOR_BUILDS
            or ('build', job['id']) in PRIOR_BUILDS
            or ('job', name, component['target_branch'], job['number']) in PRIOR_BUILDS
            or job.get('receipt_sha256') in PRIOR_RECEIPTS
            or component.get('preservation_receipt_sha256') in PRIOR_RECEIPTS):
        raise ValueError('Historical delivery or build cannot certify this release: ' + name)


def check_archived_delivery():
    files = archived_delivery_files()
    current = tree('HEAD')
    for path in files:
        target = ROOT / path
        if path in current or target.exists() or target.is_symlink() or target.resolve() != target:
            raise ValueError('Historical delivery record must stay outside the public tree')
    if source_git('ls-files', '-z', '--stage', '--', *sorted(files)):
        raise ValueError('Historical delivery record must stay outside the index')
    verify_archived_receipts(_read_archived(files))


def validate(manifest: dict, current: dict[str, tuple[str, str]], baseline: dict[str, tuple[str, str]], documentation_changes: dict | None = None) -> int:
    documentation_changes = documentation_changes or {}
    if manifest.get("schema_version") != 1 or not SHA.fullmatch(manifest.get("upstream_baseline", "")):
        raise ValueError("Invalid delivery source manifest")
    seen = set()
    counts = {"backend": 0, "frontend": 0}
    for item in manifest["file_mapping"]:
        prefix, path = item["component"], item["path"]
        if prefix not in counts or path != prefix + "/" + item["component_path"] or ".." in Path(path).parts:
            raise ValueError("Invalid component mapping: " + path)
        if path in seen or item["mode"] not in ("100644", "100755") or not SHA.fullmatch(item["git_object_id"]):
            raise ValueError("Duplicate path or invalid Git object: " + path)
        seen.add(path)
        expected = (item["mode"], item["git_object_id"])
        maintenance = documentation_changes.get(path)
        # A future delivery can bind a newer README normally; an old maintenance
        # exception must not freeze that file forever or bypass a new mismatch.
        observed = current.get(path)
        if observed != expected and not (maintenance and maintenance[0] == expected and observed == maintenance[1]):
            raise ValueError("Source content or file mode changed; rebuild and rebind the delivery: " + path)
        if type(item["company_exact_match"]) is not bool:
            raise ValueError("Company correspondence must be explicit: " + path)
        counts[prefix] += 1
    for path in current:
        if path.startswith(("backend/cmd/", "backend/internal/", "backend/data/", "frontend/frontend/")) or path in ("backend/go.mod", "backend/go.sum"):
            if path not in seen:
                raise ValueError("Unmapped application source: " + path)
    for name, prefix in (("core", "backend"), ("portal", "frontend")):
        app = manifest["components"][name]
        sha, build = app["company_sha"], app["BEE"]
        if not SHA.fullmatch(sha) or not SHA.fullmatch(app["local_sha"]) or build["source"] != sha or build["result"] != "SUCCESS":
            raise ValueError("Company source and successful BEE build do not match: " + name)
        if type(build["number"]) is not int or build["number"] <= 0 or not DIGEST.fullmatch(app["image_digest_ref"]):
            raise ValueError("Fixed build number and image digest required: " + name)
        adaptations = app["controlled_delivery_adaptations"]
        if {v["path"] for v in adaptations} != ADAPTATIONS[name]:
            raise ValueError("Unexpected company delivery adaptation: " + name)
        different = {v["component_path"] for v in manifest["file_mapping"] if v["component"] == prefix and not v["company_exact_match"]}
        if different != ADAPTATIONS[name] or app["company_exact_files"] + len(different) != counts[prefix]:
            raise ValueError("Company correspondence count or adaptation list differs: " + name)
    if "backend/config/bee-sit.json" in current:
        raise ValueError("Company runtime profile must stay in the controlled repository")
    for prefix in ("functions/", "backend/delivery/"):
        before = {p: v for p, v in baseline.items() if p.startswith(prefix)}
        after = {p: v for p, v in current.items() if p.startswith(prefix)}
        if before != after:
            raise ValueError("Historical source or controlled release assets changed: " + prefix)
    if any(path not in current and documentation_changes.get(path, (None, True))[1] is not None for path in baseline):
        raise ValueError("Source synchronization must not delete existing files")
    return len(seen)


def git_object(ref: str) -> str:
    return source_git('rev-parse', '--verify', '--end-of-options', ref).decode().strip()


def candidate_record(source_ref: str, candidate_kind=P4_CANDIDATE_KIND) -> dict:
    candidate_path(candidate_kind)
    commit = git_object(source_ref + '^{commit}')
    source = tree(commit)
    components = {}
    mapping = []
    for name, (prefix, repository, branch) in COMPONENT_TARGETS.items():
        components[name] = {'source_prefix': prefix, 'source_tree_id': git_object(commit + ':' + prefix),
            'target_repository': repository, 'target_branch': branch, 'target_base_sha': None,
            'delivery_sha': None, 'target_tree_id': None, 'preservation_receipt_sha256': None,
            'preservation_receipt_path': None,
            'preserved_company_files': [], 'controlled_delivery_adaptations': [],
            'BEE': {'state': 'PENDING', 'source': None, 'number': None, 'id': None, 'receipt_sha256': None, 'receipt_path': None},
            'image_digest_ref': None}
        for path, (mode, oid) in sorted(source.items()):
            if path.startswith(prefix + '/'):
                mapping.append({'component': name, 'path': path, 'component_path': path[len(prefix) + 1:],
                    'mode': mode, 'git_object_id': oid, 'company_mode': None, 'company_git_object_id': None})
    return {'schema_version': 1, 'kind': candidate_kind, 'status': 'SOURCE_FIXED',
            'release_state': 'PENDING', 'source_ref': source_ref, 'source_commit': commit,
            'source_tree_id': git_object(commit + '^{tree}'), 'components': components, 'file_mapping': mapping}


def company_git(repo, *args, input_data=None):
    try:
        return subprocess.check_output(['git', '--no-replace-objects', '--no-optional-locks', '-C', str(repo), *args],
                                       input=input_data, stderr=subprocess.PIPE,
                                       env={**os.environ, 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'})
    except (OSError, subprocess.CalledProcessError):
        raise ValueError('Controlled company Git object or ancestry is unavailable') from None


def company_tree(repo, commit):
    result = {}
    for entry in company_git(repo, 'ls-tree', '-rz', commit).split(b'\0'):
        if not entry:
            continue
        metadata, path = entry.split(b'\t', 1)
        mode, kind, oid = metadata.decode().split()
        if kind != 'blob':
            raise ValueError('Company delivery contains an unsupported non-file entry')
        result[path.decode()] = (mode, oid)
    return result


def delivery_path(value):
    if (not isinstance(value, str) or not value or '\\' in value or ':' in value
            or any(c in value for c in '\r\n\0') or any(c in value for c in '*?[')
            or PurePosixPath(value).is_absolute() or PurePosixPath(value).as_posix() != value
            or any(p in ('', '.', '..') for p in value.split('/'))):
        raise ValueError('Invalid explicit delivery path')
    return value


def fixed_evidence(path, expected_hash):
    import hashlib
    delivery_path(path)
    if not path.startswith('governance/evidence/'):
        raise ValueError('Release requires a fixed repository evidence path')
    full = ROOT / path
    if full.resolve() != full or not full.is_file():
        raise ValueError('Release evidence is missing or linked')
    raw = full.read_bytes()
    if b'\r' in raw:
        raise ValueError('Fixed evidence must use LF line endings so Git preserves its hash')
    if not HEX256.fullmatch(expected_hash or '') or hashlib.sha256(raw).hexdigest() != expected_hash:
        raise ValueError('Release evidence hash mismatch')
    receipt = json.loads(raw)
    if expected_hash in PRIOR_RECEIPTS or _manifest_digest(receipt) in PRIOR_RECEIPTS:
        raise ValueError('Historical receipt cannot certify this release')
    return receipt


def replaced_portal_client_artifacts(repo, name, component, before, after):
    """Only the owned 0.3 installer may be retired, with its current manifest."""
    import hashlib
    rows = component.get('replaced_client_artifacts', [])
    if not isinstance(rows, list) or len(rows) > 1:
        raise ValueError('Invalid replaced client artifact list')
    if not rows:
        return set()
    folder = 'frontend/public/assets/employee-client/0.3.0/'
    pattern = re.compile(re.escape(folder) + r'OpsEmployeeAgentSetup-0\.3\.0-[a-f0-9]{12}\.exe')
    item = rows[0]
    fields = {'role', 'path', 'mode', 'git_object_id', 'replacement_path', 'replacement_mode',
              'replacement_git_object_id', 'manifest_git_object_id', 'reason'}
    if (name != 'portal' or not isinstance(item, dict) or set(item) != fields
            or item['role'] != 'same_version_client_replacement'
            or not isinstance(item['reason'], str) or not item['reason'].strip()):
        raise ValueError('Unapproved replaced client artifact')
    old, new = delivery_path(item['path']), delivery_path(item['replacement_path'])
    if (not pattern.fullmatch(old) or not pattern.fullmatch(new) or old == new or old in after or new in before
            or item['mode'] != '100644' or item['replacement_mode'] != '100644'
            or any(not isinstance(item[k], str) or not SHA.fullmatch(item[k])
                   for k in ('git_object_id', 'replacement_git_object_id', 'manifest_git_object_id'))
            or before.get(old) != ('100644', item['git_object_id'])
            or after.get(new) != ('100644', item['replacement_git_object_id'])
            or after.get(folder + 'manifest.json') != ('100644', item['manifest_git_object_id'])
            or before.get(folder + 'manifest.json', (None, None))[0] != '100644'
            or {p for p in before if p.startswith(folder)} != {folder + 'manifest.json', old}
            or {p for p in after if p.startswith(folder)} != {folder + 'manifest.json', new}):
        raise ValueError('Replaced client artifact tuple or directory differs')
    size = int(company_git(repo, 'cat-file', '-s', item['replacement_git_object_id']))
    manifest_size = int(company_git(repo, 'cat-file', '-s', item['manifest_git_object_id']))
    if not 0 < size < 60_000_000 or not 0 < manifest_size <= 4096:
        raise ValueError('Replacement client artifact size exceeds contract')
    manifest = json.loads(company_git(repo, 'cat-file', 'blob', item['manifest_git_object_id']))
    keys = {'version', 'platform', 'mode', 'signed', 'source_commit', 'installer_path', 'installer_sha256', 'installer_bytes'}
    if (not isinstance(manifest, dict) or set(manifest) != keys or manifest['version'] != '0.3.0'
            or manifest['platform'] != 'windows-x64' or manifest['mode'] != 'NATIVE_REVIEW_DUAL_RUNTIME_CANDIDATE'
            or manifest['signed'] is not False or not isinstance(manifest['source_commit'], str)
            or not SHA.fullmatch(manifest['source_commit']) or not isinstance(manifest['installer_sha256'], str)
            or not HEX256.fullmatch(manifest['installer_sha256']) or type(manifest['installer_bytes']) is not int
            or manifest['installer_bytes'] != size
            or manifest['installer_path'] != '/assets/employee-client/0.3.0/' + PurePosixPath(new).name
            or PurePosixPath(new).name != 'OpsEmployeeAgentSetup-0.3.0-' + manifest['installer_sha256'][:12] + '.exe'):
        raise ValueError('Replacement client manifest differs from contract')
    raw = company_git(repo, 'cat-file', 'blob', item['replacement_git_object_id'])
    if len(raw) != size or hashlib.sha256(raw).hexdigest() != manifest['installer_sha256']:
        raise ValueError('Replacement client bytes differ from manifest')
    return {old}


def explicit_company_mapping(record, name, component, before, after, repo):
    """Bind reviewed per-file dispositions; absence is never its own approval."""
    items = [v for v in record['file_mapping'] if v['component'] == name]
    receipt = fixed_evidence(component.get('preservation_receipt_path'), component.get('preservation_receipt_sha256'))
    expected = {key: component[key] for key in ('target_base_sha', 'delivery_sha', 'target_tree_id', 'source_tree_id')}
    expected.update(source_commit=record['source_commit'], file_mapping=items,
                    company_additions=component.get('company_additions', []))
    if 'replaced_client_artifacts' in component:
        expected['replaced_client_artifacts'] = component['replaced_client_artifacts']
    if any(receipt.get(k) != v for k, v in expected.items()):
        raise ValueError('Explicit mapping differs from fixed preservation evidence: ' + name)
    retired = replaced_portal_client_artifacts(repo, name, component, before, after)
    if set(before) - set(after) != retired:
        raise ValueError('Company base file was deleted: ' + name)
    mapped, sources = set(), set()
    def target(item):
        path = delivery_path(item.get('company_path'))
        pair = item.get('company_mode'), item.get('company_git_object_id')
        if (path in mapped or pair[0] not in ('100644', '100755') or not SHA.fullmatch(pair[1] or '')
                or after.get(path) != pair):
            raise ValueError('Duplicate target or target blob/mode differs: ' + name + '/' + path)
        if (item.get('base_mode'), item.get('base_git_object_id')) != before.get(path, (None, None)):
            raise ValueError('Explicit company base tuple differs: ' + name + '/' + path)
        if not isinstance(item.get('reason'), str) or not item['reason'].strip():
            raise ValueError('Explicit company mapping requires a reason')
        mapped.add(path)
        return path, pair
    for item in items:
        if not {'company_path', 'company_mode', 'company_git_object_id', 'base_mode', 'base_git_object_id', 'role', 'reason'} <= item.keys():
            raise ValueError('Explicit mapping requires every target tuple field and role')
        path = delivery_path(item.get('component_path'))
        if item.get('path') != component['source_prefix'] + '/' + path or path in sources:
            raise ValueError('Invalid or duplicate explicit source path')
        sources.add(path)
        source = item.get('mode'), item.get('git_object_id')
        if source[0] not in ('100644', '100755') or not SHA.fullmatch(source[1] or ''):
            raise ValueError('Invalid explicit source tuple')
        role = item.get('role')
        if role in ('source_only', 'equivalent_replacement'):
            if (item.get('company_path') is not None or item.get('company_mode') is not None
                    or item.get('company_git_object_id') is not None
                    or item.get('base_mode') is not None or item.get('base_git_object_id') is not None
                    or not isinstance(item.get('reason'), str) or not item['reason'].strip()):
                raise ValueError('Source-only disposition requires evidence and no target tuple')
            replacements = item.get('replacements', [])
            if role == 'equivalent_replacement' and not replacements:
                raise ValueError('Equivalent replacement requires fixed target objects')
            if role == 'source_only' and item.get('source_only_kind') not in ('local_validation', 'employee_client', 'outside_component_scope'):
                raise ValueError('Source-only disposition requires an explicit delivery role')
            if (role == 'source_only' and name == 'functions'
                    and component.get('target_branch') == APPROVED_FUNCTIONS_BRANCH and path in FUNCTIONS_BRANCH_EXCLUSIONS):
                if item.get('source_only_kind') != FUNCTIONS_BRANCH_EXCLUSIONS[path] or path in before or path in after:
                    raise ValueError('Approved Functions exclusion requires its reviewed role and absence from both company trees: ' + path)
            if role == 'source_only' and replacements:
                raise ValueError('Source-only cannot claim a replacement')
            seen = set()
            for replacement in replacements:
                rp = delivery_path(replacement.get('path'))
                pair = replacement.get('mode'), replacement.get('git_object_id')
                if rp in seen or pair[0] not in ('100644', '100755') or not SHA.fullmatch(pair[1] or '') or after.get(rp) != pair:
                    raise ValueError('Equivalent replacement object differs')
                seen.add(rp)
            continue
        cp, actual = target(item)
        if (role == 'source_exact' and (cp != path or actual != source)
                or role == 'renamed_exact' and (cp == path or actual != source)
                or role == 'company_preserved' and before.get(cp) != actual
                or role == 'reviewed_adaptation' and actual == source
                or role not in ('source_exact', 'renamed_exact', 'company_preserved', 'reviewed_adaptation')):
            raise ValueError('Explicit company mapping role does not match actual objects')
    for item in component.get('company_additions', []):
        if not {'company_path', 'company_mode', 'company_git_object_id', 'base_mode', 'base_git_object_id', 'role', 'reason'} <= item.keys():
            raise ValueError('Target addition requires every fixed tuple field')
        path, actual = target(item)
        if (item.get('role') == 'target_added' and path in before
                or item.get('role') == 'reviewed_adaptation' and (path not in before or actual == before[path])
                or item.get('role') not in ('target_added', 'reviewed_adaptation')):
            raise ValueError('Invalid explicit target addition role')
    preserved = [{'path': p, 'mode': m, 'git_object_id': oid}
                 for p, (m, oid) in sorted(before.items()) if p not in mapped and p not in retired]
    if any(after.get(v['path']) != (v['mode'], v['git_object_id']) for v in preserved):
        raise ValueError('Company-only base file was deleted or changed: ' + name)
    if set(after) != mapped | {v['path'] for v in preserved}:
        raise ValueError('Company delivery includes an unmapped addition: ' + name)
    if component.get('preserved_company_files') != preserved or receipt.get('preserved_company_files') != preserved:
        raise ValueError('Explicit preservation list differs from actual company base')


def validate_company_git_trees(record, repositories):
    if not repositories or set(repositories) != set(COMPONENT_TARGETS):
        raise ValueError('RELEASE_PENDING: explicit local Git repositories for core, portal and functions are required')
    for name, component in record['components'].items():
        repo = Path(repositories[name])
        grafts = Path(company_git(repo, 'rev-parse', '--git-path', 'info/grafts').decode().strip())
        if not grafts.is_absolute():
            grafts = repo / grafts
        if grafts.exists():
            raise ValueError('Company Git grafts cannot establish delivery ancestry')
        base, delivered = component.get('target_base_sha'), component.get('delivery_sha')
        if any(not SHA.fullmatch(value or '') for value in (base, delivered)):
            raise ValueError('Release company base/delivery commit is missing: ' + name)
        for commit in (base, delivered):
            if company_git(repo, 'cat-file', '-t', commit).strip() != b'commit':
                raise ValueError('Company source must identify an actual commit')
        company_git(repo, 'merge-base', '--is-ancestor', base, delivered)
        actual_tree = company_git(repo, 'rev-parse', delivered + '^{tree}').decode().strip()
        if actual_tree != component.get('target_tree_id'):
            raise ValueError('Company delivery commit/tree mismatch: ' + name)
        before, after = company_tree(repo, base), company_tree(repo, delivered)
        # ls-tree proves the references and modes, but does not read the blobs.
        # Check both trees in one batch: a dangling reference is not file evidence.
        objects = sorted({oid for _, oid in (*before.values(), *after.values())})
        observed = company_git(repo, 'cat-file', '--batch-check=%(objectname) %(objecttype)',
                               input_data=''.join(oid + '\n' for oid in objects).encode())
        if observed.splitlines() != [(oid + ' blob').encode() for oid in objects]:
            raise ValueError('Actual company blob is missing or has the wrong object type: ' + name)
        if 'replaced_client_artifacts' in component or any('role' in v or 'company_path' in v for v in record['file_mapping'] if v['component'] == name):
            explicit_company_mapping(record, name, component, before, after, repo)
            continue
        mapped = set()
        differences = set()
        for item in record['file_mapping']:
            if item['component'] != name:
                continue
            path = item['component_path']
            mapped.add(path)
            actual = after.get(path)
            if (actual is None or actual != (item.get('company_mode'), item.get('company_git_object_id'))):
                raise ValueError('Actual company file is missing or differs from recorded blob/mode: ' + name + '/' + path)
            if actual != (item['mode'], item['git_object_id']):
                differences.add(path)
        adaptations = component.get('controlled_delivery_adaptations', [])
        allowed = ADAPTATIONS.get(name, {'Jenkinsfile', 'Dockerfile', '.dockerignore'})
        adapted = set()
        for item in adaptations:
            if item.get('path') not in allowed or item['path'] in adapted or not item.get('reason'):
                raise ValueError('Unapproved company delivery adaptation: ' + name)
            adapted.add(item['path'])
        if differences != adapted:
            raise ValueError('Actual company differences must equal reviewed adaptations: ' + name)
        preserved = [{'path': path, 'mode': mode, 'git_object_id': oid}
                     for path, (mode, oid) in sorted(before.items()) if path not in mapped]
        if any(after.get(item['path']) != (item['mode'], item['git_object_id']) for item in preserved):
            raise ValueError('Company-only base file was deleted or changed: ' + name)
        if set(after) != mapped | {item['path'] for item in preserved}:
            raise ValueError('Company delivery includes an unmapped addition: ' + name)
        if component.get('preserved_company_files') != preserved:
            raise ValueError('Company preservation list must equal the actual complete base-tree difference: ' + name)


def validate_release_builds(record):
    evidence = fixed_evidence
    for name, component in record['components'].items():
        build = component.get('BEE', {})
        if (record.get('release_state') != 'BUILT' or build.get('state') != 'SUCCESS'
                or build.get('source') != component['delivery_sha']
                or type(build.get('number')) is not int or build['number'] <= 0
                or type(build.get('id')) is not int or build['id'] <= 0
                or not DIGEST.fullmatch(component.get('image_digest_ref') or '')):
            raise ValueError('Release requires actual successful BEE builds and full image digests: ' + name)
        _require_current_build(name, component)
        receipt = evidence(build.get('receipt_path'), build.get('receipt_sha256'))
        expected = {'repository': component['target_repository'], 'delivery_sha': component['delivery_sha'],
                    'target_tree_id': component['target_tree_id'], 'source_commit': record['source_commit'],
                    'build_number': build['number'], 'build_id': build['id'], 'result': 'SUCCESS',
                    'image_digest_ref': component['image_digest_ref']}
        if any(receipt.get(key) != value for key, value in expected.items()):
            raise ValueError('Actual build receipt does not match this delivery: ' + name)
        receipt = evidence(component.get('preservation_receipt_path'), component.get('preservation_receipt_sha256'))
        expected = {key: component[key] for key in ('target_base_sha', 'delivery_sha', 'target_tree_id', 'preserved_company_files')}
        expected.update(source_commit=record['source_commit'], source_tree_id=component['source_tree_id'])
        if any(receipt.get(key) != value for key, value in expected.items()):
            raise ValueError('Preservation receipt does not match actual Git proof: ' + name)


def candidate_path(kind):
    if kind == P4_CANDIDATE_KIND:
        return CANDIDATE_PATH
    if kind == DICTIONARY_CANDIDATE_KIND:
        return DICTIONARY_CANDIDATE_PATH
    if kind in PROJECT_PATHS:
        return PROJECT_PATHS[kind]
    raise ValueError('Unsupported fixed candidate kind')


def application_entries(entries):
    return {path: value for path, value in entries.items()
            if any(path.startswith(prefix + '/') for prefix, _, _ in COMPONENT_TARGETS.values())}


def select_candidate(current, candidate_kind=None):
    """Select only by exact three-component Git blobs/modes, never by recency."""
    kinds = CANDIDATE_KINDS if candidate_kind is None else (candidate_kind,)
    matches = []
    for kind in kinds:
        path = candidate_path(kind)
        if path.resolve() != path:
            raise ValueError('Candidate manifest must not be linked')
        if not path.exists():
            if candidate_kind is not None:
                raise ValueError('Selected fixed task candidate is missing')
            continue
        record = json.loads(path.read_text(encoding='utf-8'))
        if record.get('kind') != kind:
            raise ValueError('Fixed candidate path/kind mismatch: ' + path.name)
        if record.get('status') != 'SOURCE_FIXED':
            raise ValueError('PENDING_SOURCE: commit the product source and prepare its fixed candidate first')
        if not SHA.fullmatch(record.get('source_commit') or ''):
            raise ValueError('Invalid fixed candidate source')
        source = tree(record['source_commit'])
        if application_entries(current) == application_entries(source):
            matches.append((record, source))
    if not matches:
        raise ValueError('Candidate application source changed; no fixed task candidate matches current blobs/modes')
    if len(matches) != 1:
        raise ValueError('Multiple fixed task candidates match current blobs/modes; use --candidate-kind explicitly')
    return matches[0]


def validate_candidate(record, current, source, source_tree_id, component_trees, *, release=False, company_repositories=None):
    if (record.get('schema_version') != 1 or record.get('kind') not in CANDIDATE_KINDS
            or record.get('status') != 'SOURCE_FIXED'):
        raise ValueError('PENDING_SOURCE: commit the product source and prepare its fixed candidate first')
    if (not SHA.fullmatch(record.get('source_commit') or '') or
            not isinstance(record.get('source_ref'), str) or not record['source_ref'] or
            record.get('source_tree_id') != source_tree_id or set(record.get('components', {})) != set(COMPONENT_TARGETS)):
        raise ValueError('Invalid fixed candidate source')
    expected = application_entries(source)
    observed = application_entries(current)
    if observed != expected:
        raise ValueError('Candidate application source changed; commit and prepare a new mapping')
    mapped = {}
    for item in record.get('file_mapping', []):
        name, path = item.get('component'), item.get('path')
        if name not in COMPONENT_TARGETS or not isinstance(path, str):
            raise ValueError('Invalid candidate component mapping')
        prefix = COMPONENT_TARGETS[name][0]
        delivery_path(path)
        delivery_path(item.get('component_path'))
        if (path != prefix + '/' + item.get('component_path', '') or '..' in Path(path).parts or
                path in mapped or item.get('mode') not in ('100644', '100755') or
                not SHA.fullmatch(item.get('git_object_id') or '')):
            raise ValueError('Invalid candidate path, mode or Git object')
        mapped[path] = (item['mode'], item['git_object_id'])
    if mapped != expected:
        raise ValueError('Candidate mapping must cover every component file, blob and mode exactly')
    for name, (prefix, repository, branch) in COMPONENT_TARGETS.items():
        component = record['components'][name]
        branch_matches = component.get('target_branch') == branch or (
            name == 'functions' and component.get('target_branch') == APPROVED_FUNCTIONS_BRANCH)
        if ((component.get('source_prefix'), component.get('target_repository')) !=
                (prefix, repository) or not branch_matches or component.get('source_tree_id') != component_trees[name]):
            raise ValueError('Candidate component tree or delivery target mismatch: ' + name)
        for field in ('target_base_sha', 'delivery_sha', 'target_tree_id'):
            if component.get(field) is not None and not SHA.fullmatch(component[field]):
                raise ValueError('Invalid company candidate Git object: ' + name)
        build = component.get('BEE', {})
        if not release and (record.get('release_state') != 'PENDING' or build.get('state') != 'PENDING'
                or any(build.get(key) is not None for key in ('source', 'number', 'id', 'receipt_sha256'))
                or component.get('image_digest_ref') is not None):
            raise ValueError('Source-only candidate cannot claim a successful build or image')
        if not release and any(component.get(key) is not None for key in
                               ('preservation_receipt_path','preservation_receipt_sha256')):
            fixed_evidence(component.get('preservation_receipt_path'),component.get('preservation_receipt_sha256'))
    if release:
        validate_company_git_trees(record, company_repositories)
        validate_release_builds(record)
    return len(mapped)


def historical_record(path):
    """History is read at the approved commit, even after a manifest leaves the current tree."""
    raw = source_git('cat-file', 'blob', PUBLIC_HISTORY + ':' + path)
    active = ROOT / path
    tracked = source_git('ls-tree', '-z', 'HEAD', '--', path)
    if (active.resolve() != active or active.is_file() != bool(tracked)
            or tracked and (not tracked.startswith(b'100644 blob ') or active.read_bytes() != raw
                            or source_git('cat-file', 'blob', 'HEAD:' + path) != raw)):
        raise ValueError('A historical source manifest was replaced or linked')
    return json.loads(raw)


def validate_foundation_history():
    manifest = historical_record('governance/v2-base-delivery.json')
    refs = {item['local_sha'] for item in manifest['components'].values()}
    if len(refs) != 1:
        raise ValueError('Historical foundation source must remain fixed')
    source, baseline = tree(refs.pop()), tree(manifest['upstream_baseline'])
    check_source_blobs({oid for files in (source, baseline) for _, oid in files.values()})
    return validate(manifest, source, baseline)


def verify_source_blob(stream, oid):
    header = stream.readline(128).split()
    if (len(header) != 3 or header[:2] != [oid.encode(), b'blob'] or not header[2].isdigit()):
        raise ValueError('A fixed source blob is missing or has the wrong type')
    remaining = int(header[2])
    # Git SHA-1 repositories identify the raw object including its type and decimal length.
    digest = hashlib.sha1(b'blob %d\0' % remaining, usedforsecurity=False)
    while remaining:
        chunk = stream.read(min(remaining, 1024 * 1024))
        if not chunk:
            raise ValueError('Truncated fixed source blob')
        digest.update(chunk)
        remaining -= len(chunk)
    if stream.read(1) != b'\n' or digest.hexdigest() != oid:
        raise ValueError('Fixed source content differs from its Git object')


def check_source_blobs(objects):
    # A readable header alone cannot establish that a test or migration can be recovered.
    with subprocess.Popen(
        ['git', '--no-replace-objects', '--no-optional-locks', '-C', str(ROOT), 'cat-file', '--batch'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={**os.environ, 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'},
    ) as git:
        try:
            for oid in sorted(set(objects)):
                if not SHA.fullmatch(oid):
                    raise ValueError('Invalid fixed source object')
                git.stdin.write(oid.encode() + b'\n')
                git.stdin.flush()
                verify_source_blob(git.stdout, oid)
            git.stdin.close()
            if git.stdout.read(1) or git.wait():
                raise ValueError('Incomplete source verification')
        except BaseException:
            git.kill()
            raise


def check_public_history():
    # Include the original migrations and tests, not just the current application directories.
    original = tree(PUBLIC_HISTORY)
    objects = {oid for _, oid in original.values()}
    for kind in CANDIDATE_KINDS:
        path = candidate_path(kind).relative_to(ROOT).as_posix()
        record = historical_record(path)
        commit = record.get('source_commit')
        if record.get('kind') != kind or not SHA.fullmatch(commit or ''):
            raise ValueError('Historical task source is not fixed')
        source = tree(commit)
        validate_candidate(record, source, source, git_object(commit + '^{tree}'),
                           {name: git_object(commit + ':' + prefix)
                            for name, (prefix, _, _) in COMPONENT_TARGETS.items()})
        objects.update(oid for _, oid in source.values())
    check_source_blobs(objects)
    check_archived_delivery()
    return len(original)


def public_entries(files):
    return application_entries(files) | {p: pair for p, pair in files.items() if p.startswith('sdk/')}


def public_candidate_record(source_commit):
    """Produce a source-only record. No company build or release can be claimed here."""
    if not isinstance(source_commit, str) or not SHA.fullmatch(source_commit):
        raise ValueError('A full public source commit is required')
    grafts = Path(source_git('rev-parse', '--git-path', 'info/grafts').decode().strip())
    if (ROOT / grafts).exists() or source_git('rev-parse', '--is-shallow-repository').strip() != b'false':
        raise ValueError('Public verification requires complete, unmodified Git ancestry')
    if source_git('cat-file', '-t', source_commit).strip() != b'commit':
        raise ValueError('Public source must be a commit')
    source_git('merge-base', '--is-ancestor', PUBLIC_HISTORY, source_commit)
    source_git('merge-base', '--is-ancestor', source_commit, 'HEAD')
    files = public_entries(tree(source_commit))
    check_source_blobs({oid for _, oid in files.values()})

    def snapshot(prefix):
        rows = [(delivery_path(path), mode, oid) for path, (mode, oid) in sorted(files.items())
                if path.startswith(prefix + '/')]
        if not rows or any(mode not in ('100644', '100755') or not SHA.fullmatch(oid)
                           for _, mode, oid in rows):
            raise ValueError('Empty or unsupported public source component')
        encoded = json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        return {'source_prefix': prefix, 'source_tree_id': git_object(source_commit + ':' + prefix),
                'file_count': len(rows), 'files_sha256': hashlib.sha256(encoded).hexdigest()}

    return {'schema_version': 1, 'kind': 'PUBLIC_PLATFORM_CANDIDATE', 'status': 'SOURCE_FIXED',
            'release_state': 'PENDING', 'history_commit': PUBLIC_HISTORY, 'source_commit': source_commit,
            'source_tree_id': git_object(source_commit + '^{tree}'), 'file_count': len(files),
            'components': {name: snapshot(prefix) for name, (prefix, _, _) in COMPONENT_TARGETS.items()},
            'sdk': snapshot('sdk')}


def validate_public_candidate(current):
    path = ROOT / PUBLIC_PATH
    if (path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1
            or current.get(PUBLIC_PATH, (None,))[0] != '100644'):
        raise ValueError('A committed, unlinked public source manifest is required')
    raw = source_git('cat-file', 'blob', current[PUBLIC_PATH][1])
    if path.read_bytes() != raw:
        raise ValueError('Public source manifest differs from its committed version')
    record = json.loads(raw)
    if not isinstance(record, dict):
        raise ValueError('Invalid public source manifest')
    expected = public_candidate_record(record.get('source_commit'))
    # Byte equality rejects duplicate keys, extra release claims and JSON boolean/count aliases.
    if raw != (json.dumps(expected, ensure_ascii=False, indent=2) + '\n').encode('utf-8'):
        raise ValueError('Public manifest must match the fixed source only, with release PENDING')
    if public_entries(current) != public_entries(tree(expected['source_commit'])):
        raise ValueError('Public application or SDK paths, modes or blobs changed')
    return expected['file_count'], check_public_history()


def candidate_main(*, prepare=False, source_ref='HEAD', release=False, company_repositories=None, candidate_kind=None):
    foundation_count = validate_foundation_history()
    if release and (not company_repositories or set(company_repositories) != set(COMPONENT_TARGETS)):
        raise ValueError('RELEASE_PENDING: explicit local Git repositories for core, portal and functions are required')
    public = not (prepare or release or candidate_kind)
    paths = ['backend', 'frontend', 'functions'] + (['sdk', PUBLIC_PATH] if public else [])
    dirty = subprocess.check_output(['git', '--no-optional-locks', '-C', str(ROOT), 'status', '--porcelain', '--untracked-files=all',
                                     '--', *paths], text=True)
    if dirty.strip():
        raise ValueError('Candidate source is uncommitted; no fixed-source or release verification is possible')
    if not public and PUBLIC_PATH in tree('HEAD'):
        raise ValueError('Project preparation and release require a separate project checkout')
    if prepare:
        kind = candidate_kind or P4_CANDIDATE_KIND
        path = candidate_path(kind)
        record = candidate_record(source_ref) if kind == P4_CANDIDATE_KIND else candidate_record(source_ref, kind)
        if path.resolve() != path:
            raise ValueError('Candidate manifest must not be linked')
        if path.exists():
            previous = json.loads(path.read_text(encoding='utf-8'))
            if previous.get('kind') != kind:
                raise ValueError('Refusing to replace an unrelated document')
        path.write_text(json.dumps(record, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print('PREPARED: committed three-component source mapping; company builds PENDING; NOT RELEASE VERIFIED')
        return
    if public:
        count, prior = validate_public_candidate(tree('HEAD'))
        print(f'PUBLIC CANDIDATE SOURCE VERIFIED: {count} files, {prior} original paths, '
              f'{foundation_count} historical foundation entries; company builds PENDING; NOT RELEASE VERIFIED')
        return
    # Release retains the original P4 default; another task must be explicit.
    selected_kind = (candidate_kind or P4_CANDIDATE_KIND) if release else candidate_kind
    current = tree('HEAD')
    record, source = select_candidate(current, selected_kind)
    commit = record['source_commit']
    count = validate_candidate(record, current, source, git_object(commit + '^{tree}'),
        {name: git_object(commit + ':' + prefix) for name, (prefix, _, _) in COMPONENT_TARGETS.items()},
        release=release, company_repositories=company_repositories)
    if release:
        legacy = historical_record('governance/v2-base-delivery.json')
        if any(component['image_digest_ref'] in {value['image_digest_ref'] for value in legacy['components'].values()}
               or component['delivery_sha'] in {value['company_sha'] for value in legacy['components'].values()}
               for component in record['components'].values()):
            raise ValueError('Historical foundation builds cannot certify this new product release')
        print(f'RELEASE SOURCE/BUILD VERIFIED: {count} mappings; actual company Git trees and fixed build receipts verified; deployment NOT_VERIFIED')
    else:
        print(f'CANDIDATE SOURCE VERIFIED: {count} mappings and {foundation_count} historical foundation entries; company builds PENDING; NOT RELEASE VERIFIED')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--candidate', action='store_true', help='Verify committed candidate source only, never release evidence')
    mode.add_argument('--prepare-candidate', action='store_true', help='Write only the task candidate manifest from a committed ref')
    mode.add_argument('--release', action='store_true', help='Verify actual local company Git objects and fixed successful build receipts')
    parser.add_argument('--source-ref', default='HEAD')
    parser.add_argument('--candidate-kind', choices=CANDIDATE_KINDS, help='Choose a fixed task candidate; prepare/release default to P4')
    parser.add_argument('--company-repo', action='append', default=[], metavar='COMPONENT=PATH')
    args = parser.parse_args()
    if args.candidate_kind and not (args.candidate or args.prepare_candidate or args.release):
        parser.error('--candidate-kind requires a candidate/prepare/release mode')
    if args.candidate or args.prepare_candidate or args.release:
        repositories = {}
        for item in args.company_repo:
            name, separator, path = item.partition('=')
            if not separator or name in repositories or name not in COMPONENT_TARGETS or not path:
                parser.error('Expected each company repository exactly once as COMPONENT=PATH')
            repositories[name] = path
        if repositories and not args.release:
            parser.error('--company-repo is valid only with --release')
        candidate_main(prepare=args.prepare_candidate, source_ref=args.source_ref, release=args.release,
                       company_repositories=repositories, candidate_kind=args.candidate_kind)
        return
    manifest = historical_record('governance/v2-base-delivery.json')
    current = tree("HEAD")
    record = json.loads((ROOT / "governance/core-documentation-maintenance.json").read_text(encoding="utf-8"))
    changes = documentation_updates(record, tree(record["source_commit"]), current)
    count = validate(manifest, current, tree(manifest["upstream_baseline"]), changes)
    print(f"PASS: {count} original delivery entries with {len(changes)} exact approved documentation changes; application blobs/modes, builds and historical sources preserved")


if __name__ == "__main__":
    main()
