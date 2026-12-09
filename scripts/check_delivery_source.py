"""Verify canonical application blobs and their fixed company build bindings offline."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[^\s@]+@sha256:[a-f0-9]{64}")
ADAPTATIONS = {"core": {"Jenkinsfile"}, "portal": {"Jenkinsfile", "tools/bee-publish-portal-46.sh"}}
RETIRED_CORE_PLANS = frozenset("backend/docs/" + name + ".md" for name in (
    "BRAND_MODEL_GAP_MATRIX", "DATABASE_PORTABILITY_GAP_MATRIX", "CONTRACT_GAP_REMEDIATION_V1"))
CANDIDATE_PATH = ROOT / 'governance/p4-three-brand-candidate.json'
COMPONENT_TARGETS = {'core': ('backend', 'ops-core', 'main'),
                     'portal': ('frontend', 'ops-portal', 'build/portal-bee-static-build'),
                     'functions': ('functions', 'ops-p1-data', 'master')}
HEX256 = re.compile(r'[a-f0-9]{64}')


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


def tree(ref: str) -> dict[str, tuple[str, str]]:
    result = {}
    for item in subprocess.check_output(["git", "-C", str(ROOT), "ls-tree", "-rz", ref]).split(b"\0"):
        if item:
            metadata, path = item.split(b"\t", 1)
            mode, kind, oid = metadata.decode().split()
            if kind != "blob":
                raise ValueError("Unexpected non-file source entry")
            result[path.decode()] = (mode, oid)
    return result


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
    return subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', '--verify',
                                    '--end-of-options', ref], text=True).strip()


def candidate_record(source_ref: str) -> dict:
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
    return {'schema_version': 1, 'kind': 'P4_THREE_BRAND_CANDIDATE', 'status': 'SOURCE_FIXED',
            'release_state': 'PENDING', 'source_ref': source_ref, 'source_commit': commit,
            'source_tree_id': git_object(commit + '^{tree}'), 'components': components, 'file_mapping': mapping}


def company_git(repo, *args, input_data=None):
    try:
        return subprocess.check_output(['git', '--no-replace-objects', '--no-optional-locks', '-C', str(repo), *args],
                                       input=input_data, stderr=subprocess.PIPE)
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
    import hashlib
    def evidence(path, expected_hash):
        if not isinstance(path, str) or not path.startswith('governance/evidence/') or '..' in Path(path).parts:
            raise ValueError('Release requires a fixed repository evidence path')
        full = ROOT / path
        if full.resolve() != full or not full.is_file():
            raise ValueError('Release evidence is missing or linked')
        raw = full.read_bytes()
        if not HEX256.fullmatch(expected_hash or '') or hashlib.sha256(raw).hexdigest() != expected_hash:
            raise ValueError('Release evidence hash mismatch')
        return json.loads(raw)
    for name, component in record['components'].items():
        build = component.get('BEE', {})
        if (record.get('release_state') != 'BUILT' or build.get('state') != 'SUCCESS'
                or build.get('source') != component['delivery_sha']
                or type(build.get('number')) is not int or build['number'] <= 0
                or type(build.get('id')) is not int or build['id'] <= 0
                or not DIGEST.fullmatch(component.get('image_digest_ref') or '')):
            raise ValueError('Release requires actual successful BEE builds and full image digests: ' + name)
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


def validate_candidate(record, current, source, source_tree_id, component_trees, *, release=False, company_repositories=None):
    if (record.get('schema_version') != 1 or record.get('kind') != 'P4_THREE_BRAND_CANDIDATE'
            or record.get('status') != 'SOURCE_FIXED'):
        raise ValueError('PENDING_SOURCE: commit the product source and prepare its fixed candidate first')
    if (not SHA.fullmatch(record.get('source_commit') or '') or
            not isinstance(record.get('source_ref'), str) or not record['source_ref'] or
            record.get('source_tree_id') != source_tree_id or set(record.get('components', {})) != set(COMPONENT_TARGETS)):
        raise ValueError('Invalid fixed candidate source')
    expected = {path: value for path, value in source.items()
                if any(path.startswith(prefix + '/') for prefix, _, _ in COMPONENT_TARGETS.values())}
    observed = {path: value for path, value in current.items()
                if any(path.startswith(prefix + '/') for prefix, _, _ in COMPONENT_TARGETS.values())}
    if observed != expected:
        raise ValueError('Candidate application source changed; commit and prepare a new mapping')
    mapped = {}
    for item in record.get('file_mapping', []):
        name, path = item.get('component'), item.get('path')
        if name not in COMPONENT_TARGETS or not isinstance(path, str):
            raise ValueError('Invalid candidate component mapping')
        prefix = COMPONENT_TARGETS[name][0]
        if (path != prefix + '/' + item.get('component_path', '') or '..' in Path(path).parts or
                path in mapped or item.get('mode') not in ('100644', '100755') or
                not SHA.fullmatch(item.get('git_object_id') or '')):
            raise ValueError('Invalid candidate path, mode or Git object')
        mapped[path] = (item['mode'], item['git_object_id'])
    if mapped != expected:
        raise ValueError('Candidate mapping must cover every component file, blob and mode exactly')
    for name, (prefix, repository, branch) in COMPONENT_TARGETS.items():
        component = record['components'][name]
        if ((component.get('source_prefix'), component.get('target_repository'), component.get('target_branch')) !=
                (prefix, repository, branch) or component.get('source_tree_id') != component_trees[name]):
            raise ValueError('Candidate component tree or delivery target mismatch: ' + name)
        for field in ('target_base_sha', 'delivery_sha', 'target_tree_id'):
            if component.get(field) is not None and not SHA.fullmatch(component[field]):
                raise ValueError('Invalid company candidate Git object: ' + name)
        build = component.get('BEE', {})
        if not release and (record.get('release_state') != 'PENDING' or build.get('state') != 'PENDING'
                or any(build.get(key) is not None for key in ('source', 'number', 'id', 'receipt_sha256'))
                or component.get('image_digest_ref') is not None):
            raise ValueError('Source-only candidate cannot claim a successful build or image')
    if release:
        validate_company_git_trees(record, company_repositories)
        validate_release_builds(record)
    return len(mapped)


def validate_foundation_history():
    manifest = json.loads((ROOT / 'governance/v2-base-delivery.json').read_text(encoding='utf-8'))
    refs = {item['local_sha'] for item in manifest['components'].values()}
    if len(refs) != 1:
        raise ValueError('Historical foundation source must remain fixed')
    return validate(manifest, tree(refs.pop()), tree(manifest['upstream_baseline']))


def candidate_main(*, prepare=False, source_ref='HEAD', release=False, company_repositories=None):
    foundation_count = validate_foundation_history()
    if release and (not company_repositories or set(company_repositories) != set(COMPONENT_TARGETS)):
        raise ValueError('RELEASE_PENDING: explicit local Git repositories for core, portal and functions are required')
    dirty = subprocess.check_output(['git', '--no-optional-locks', '-C', str(ROOT), 'status', '--porcelain', '--untracked-files=all',
                                     '--', 'backend', 'frontend', 'functions'], text=True)
    if dirty.strip():
        raise ValueError('Candidate source is uncommitted; no fixed-source or release verification is possible')
    if prepare:
        record = candidate_record(source_ref)
        if CANDIDATE_PATH.resolve() != CANDIDATE_PATH:
            raise ValueError('Candidate manifest must not be linked')
        if CANDIDATE_PATH.exists():
            previous = json.loads(CANDIDATE_PATH.read_text(encoding='utf-8'))
            if previous.get('kind') != 'P4_THREE_BRAND_CANDIDATE':
                raise ValueError('Refusing to replace an unrelated document')
        CANDIDATE_PATH.write_text(json.dumps(record, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print('PREPARED: committed three-component source mapping; company builds PENDING; NOT RELEASE VERIFIED')
        return
    record = json.loads(CANDIDATE_PATH.read_text(encoding='utf-8'))
    if record.get('status') != 'SOURCE_FIXED':
        raise ValueError('PENDING_SOURCE: commit the product source and prepare its fixed candidate first')
    commit = record['source_commit']
    count = validate_candidate(record, tree('HEAD'), tree(commit), git_object(commit + '^{tree}'),
        {name: git_object(commit + ':' + prefix) for name, (prefix, _, _) in COMPONENT_TARGETS.items()},
        release=release, company_repositories=company_repositories)
    if release:
        legacy = json.loads((ROOT / 'governance/v2-base-delivery.json').read_text(encoding='utf-8'))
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
    parser.add_argument('--company-repo', action='append', default=[], metavar='COMPONENT=PATH')
    args = parser.parse_args()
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
                       company_repositories=repositories)
        return
    manifest = json.loads((ROOT / "governance/v2-base-delivery.json").read_text(encoding="utf-8"))
    current = tree("HEAD")
    record = json.loads((ROOT / "governance/core-documentation-maintenance.json").read_text(encoding="utf-8"))
    changes = documentation_updates(record, tree(record["source_commit"]), current)
    count = validate(manifest, current, tree(manifest["upstream_baseline"]), changes)
    print(f"PASS: {count} original delivery entries with {len(changes)} exact approved documentation changes; application blobs/modes, builds and historical sources preserved")


if __name__ == "__main__":
    main()
