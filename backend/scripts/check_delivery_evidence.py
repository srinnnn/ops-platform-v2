"""M8 read-only evidence binding checks; never runs integrations or grants release."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

BATCHES = [f"M{i}" for i in range(1, 8)]
EXTERNAL = ["UAC_LOGIN", "MYSQL", "POSTGRESQL", "REAL_TWO_NODE", "NAS", "ELK", "PORTAL_HTTPS", "DELEGATED_PERMISSION_APPROVAL"]
CHECKS = ["go_test", "go_vet", "go_mod_verify", "windows_build", "openapi", "frozen_envelope"]
SHA = re.compile(r"^[0-9a-f]{40}$")
HASH = re.compile(r"^[0-9a-f]{64}$")

class InvalidEvidence(Exception):
    pass

def no_links(path):
    for current in (path, *path.parents):
        if current.is_symlink() or getattr(current, "is_junction", lambda: False)():
            raise InvalidEvidence("EVIDENCE_LINK_FORBIDDEN")

def safe_file(root, relative):
    if not isinstance(relative, str) or not relative or Path(relative).is_absolute() or "\\" in relative:
        raise InvalidEvidence("EVIDENCE_PATH_INVALID")
    parts = Path(relative).parts
    if ".." in parts or ":" in relative:
        raise InvalidEvidence("EVIDENCE_PATH_INVALID")
    current = root
    for part in parts:
        current = current / part
        no_links(current)
    if not current.is_file() or current.stat().st_size == 0:
        raise InvalidEvidence("EVIDENCE_MISSING")
    return current

def read_json(path):
    if path.stat().st_size > 1024 * 1024:
        raise InvalidEvidence("REPORT_TOO_LARGE")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, UnicodeError):
        raise InvalidEvidence("REPORT_INVALID") from None

def file_hash(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()

def ancestor(repo, sha, head):
    # No fetch, checkout, merge, environment change or network access.
    result = subprocess.run(["git", "merge-base", "--is-ancestor", sha, head], cwd=repo, capture_output=True)
    if result.returncode not in (0, 1):
        raise InvalidEvidence("SOURCE_NOT_AVAILABLE_LOCALLY")
    return result.returncode == 0

def check(manifest, evidence_root, repo, expected_source, is_ancestor=ancestor):
    if not SHA.fullmatch(expected_source or "") or manifest.get("source_commit") != expected_source:
        raise InvalidEvidence("CANDIDATE_SOURCE_MISMATCH")
    if manifest.get("task_id") != "OPS_CORE_COMPLETE_DELIVERY_V1":
        raise InvalidEvidence("TASK_ID_INVALID")
    no_links(evidence_root.absolute())
    rows = manifest.get("batches")
    if not isinstance(rows, list) or len(rows) != len(BATCHES) or {x.get("batch") for x in rows if isinstance(x, dict)} != set(BATCHES):
        raise InvalidEvidence("BATCH_SET_INVALID")
    blockers, results = [], []
    for row in sorted(rows, key=lambda x: x["batch"]):
        batch, sha = row["batch"], row.get("source_commit", "")
        if not SHA.fullmatch(sha) or not HASH.fullmatch(row.get("report_sha256", "")):
            raise InvalidEvidence("BATCH_SOURCE_OR_HASH_INVALID")
        path = safe_file(evidence_root, row.get("report"))
        if path.stat().st_size > 1024 * 1024:
            raise InvalidEvidence("REPORT_TOO_LARGE")
        with path.open("rb") as stream:
            raw = stream.read((1024 * 1024) + 1)
        if len(raw) > 1024 * 1024:
            raise InvalidEvidence("REPORT_TOO_LARGE")
        if hashlib.sha256(raw).hexdigest() != row["report_sha256"]:
            raise InvalidEvidence("REPORT_HASH_MISMATCH")
        try:
            if len(raw) > 1024 * 1024: raise InvalidEvidence("REPORT_TOO_LARGE")
            report = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeError):
            raise InvalidEvidence("REPORT_INVALID") from None
        if not isinstance(report, dict) or report.get("source_commit") != sha:
            raise InvalidEvidence("REPORT_SOURCE_MISMATCH")
        passed = True
        for name in CHECKS:
            if report.get(name) not in ("PASS", "BYTE_IDENTICAL", "BYTE_IDENTICAL_NOT_REGENERATED", "STATIC_MATCH_NOT_REGENERATED"):
                blockers.append(batch + ":" + name + ":NOT_PASSED")
                passed = False
        commands = report.get("commands")
        if not isinstance(commands, list) or not commands or any(not isinstance(c, dict) or c.get("exit_code") != 0 or not c.get("command") for c in commands):
            blockers.append(batch + ":COMMAND_EVIDENCE_NOT_PASSED")
            passed = False
        # The caller must supply sealed raw evidence references, not just PASS.
        evidence = row.get("evidence")
        if not isinstance(evidence, list) or not evidence:
            raise InvalidEvidence("RAW_EVIDENCE_REQUIRED")
        for item in evidence:
            if not isinstance(item, dict) or not HASH.fullmatch(item.get("sha256", "")):
                raise InvalidEvidence("RAW_EVIDENCE_HASH_INVALID")
            ev = safe_file(evidence_root, item.get("path"))
            if file_hash(ev) != item["sha256"]:
                raise InvalidEvidence("RAW_EVIDENCE_HASH_MISMATCH")
        if row.get("merge_status") != "MERGED" or row.get("review_status") != "PASS":
            blockers.append(batch + ":REVIEW_OR_MERGE_PENDING")
        if not is_ancestor(repo, sha, expected_source):
            blockers.append(batch + ":NOT_IN_CANDIDATE_SOURCE")
        results.append({"batch": batch, "report_binding": "PASS", "local_checks": "PASS" if passed else "NOT_PASSED"})
    external = manifest.get("external")
    if not isinstance(external, dict) or set(external) != set(EXTERNAL):
        raise InvalidEvidence("EXTERNAL_SET_INVALID")
    for name in EXTERNAL:
        item = external[name]
        if not isinstance(item, dict) or item.get("status") not in ("PASS", "FAIL", "NOT_RUN", "BLOCKED"):
            raise InvalidEvidence("EXTERNAL_STATUS_INVALID")
        if item["status"] != "PASS":
            blockers.append(name + ":" + item["status"])
        else:
            # Passing external results also require bound local evidence; this
            # proves bytes only, never the truth of a claimed real integration.
            if item.get("environment") != "REAL_TARGET" or item.get("source_commit") != expected_source or not HASH.fullmatch(item.get("sha256", "")):
                raise InvalidEvidence("REAL_TARGET_EVIDENCE_REQUIRED")
            path = safe_file(evidence_root, item.get("path"))
            if file_hash(path) != item["sha256"]:
                raise InvalidEvidence("REAL_TARGET_EVIDENCE_HASH_MISMATCH")
    return {"task_id": "OPS_CORE_COMPLETE_DELIVERY_V1", "source_commit": expected_source,
            "record_validation": "PASS", "readiness": "BLOCKED" if blockers else "ELIGIBLE_FOR_INDEPENDENT_REVIEW",
            "batches": results, "blocked_items": blockers,
            "scope": "LOCAL_STRUCTURE_HASH_AND_ANCESTRY_BINDINGS_ONLY_NOT_EVIDENCE_TRUTH",
            "release": "NOT_AUTHORIZED", "production_deployment": "NOT_AUTHORIZED", "live": "NOT_RUN"}

def report_target(directory, output, manifest, evidence_root, repo):
    # Explicit local report directory; stable trusted parent directory required.
    paths = (directory, output, manifest, evidence_root, repo)
    if any('..' in p.parts for p in paths):
        raise InvalidEvidence('OUTPUT_PATH_INVALID')
    directory = directory.absolute()
    no_links(directory)
    if not directory.is_dir():
        raise InvalidEvidence('OUTPUT_DIRECTORY_REQUIRED')
    for protected in (evidence_root.absolute(), repo.absolute()):
        no_links(protected)
        if directory == protected or directory in protected.parents or protected in directory.parents:
            raise InvalidEvidence('OUTPUT_PROTECTED_DIRECTORY')
    manifest = manifest.absolute()
    no_links(manifest)
    if directory == manifest.parent or directory in manifest.parents:
        raise InvalidEvidence('OUTPUT_MANIFEST_DIRECTORY')
    if not output.is_absolute():
        if len(output.parts) != 1:
            raise InvalidEvidence('OUTPUT_PATH_INVALID')
        output = directory / output
    no_links(output)
    if output.parent != directory or output.suffix != '.json' or output.exists():
        raise InvalidEvidence('OUTPUT_NEW_JSON_REQUIRED')
    return output

def write_report(directory, output, manifest, evidence_root, repo, result):
    target = report_target(directory, output, manifest, evidence_root, repo)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='wb', dir=target.parent, prefix='.core-report-', suffix='.tmp', delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(json.dumps(result, indent=2).encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())
        # Publish complete bytes atomically without replacing a concurrently
        # created destination. Unsupported hard-link filesystems fail closed.
        report_target(directory, output, manifest, evidence_root, repo)
        os.link(temporary, target)
    finally:
        if temporary is not None:
            temporary.unlink()

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--evidence-root", type=Path, required=True)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--expected-source", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--report-dir", type=Path, required=True,
                        help="Existing dedicated report directory outside repository/evidence/manifest directories; no overwrite")
    args = parser.parse_args(argv)
    try:
        report_target(args.report_dir, args.output, args.manifest, args.evidence_root, args.repo)
        result = check(read_json(args.manifest), args.evidence_root, args.repo, args.expected_source)
        write_report(args.report_dir, args.output, args.manifest, args.evidence_root, args.repo, result)
        print(json.dumps({"record_validation": result["record_validation"], "readiness": result["readiness"]}))
        return 3 if result["blocked_items"] else 0
    except (InvalidEvidence, OSError, TypeError, AttributeError, KeyError):
        # No raw file contents, private paths, credentials or subprocess output.
        print(json.dumps({"record_validation": "FAIL", "code": "DELIVERY_EVIDENCE_INVALID"}))
        return 2

if __name__ == "__main__":
    sys.exit(main())
