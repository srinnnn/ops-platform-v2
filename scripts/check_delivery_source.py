"""Verify canonical application blobs and their fixed company build bindings offline."""
from __future__ import annotations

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
INCREMENT_RECORD = "governance/delivery-source-increment.json"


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


def application_source(path: str) -> bool:
    return path.startswith(("backend/cmd/", "backend/internal/", "backend/data/", "frontend/frontend/")) or path in ("backend/go.mod", "backend/go.sum")


def increment_object(value: object, nullable: bool = False) -> tuple[str, str] | None:
    if value is None and nullable:
        return None
    if (not isinstance(value, list) or len(value) != 2 or value[0] not in ("100644", "100755")
            or not isinstance(value[1], str) or not SHA.fullmatch(value[1])):
        raise ValueError("Increment requires exact blob and file mode")
    return tuple(value)


def increment_source(record: dict) -> dict:
    ref = record.get("canonical_source_commit", "") if isinstance(record, dict) else ""
    if not isinstance(ref, str) or not SHA.fullmatch(ref):
        raise ValueError("Invalid incremental canonical commit")
    if subprocess.check_output(["git", "-C", str(ROOT), "cat-file", "-t", ref]).strip() != b"commit":
        raise ValueError("Incremental canonical source must be a fixed commit")
    return tree(ref)


def validate_increment(manifest: dict, record: dict, current: dict, baseline: dict,
                       documentation_changes: dict, source: dict, manifest_oid: str) -> int:
    """Check a bounded delta against trusted company file/build readback receipts.

    Company object metadata is attested by the referenced delivery receipt, as in
    the original manifest; this offline check does not claim remote attestation
    or whole-company-source equality. Canonical objects come from fixed Git trees.
    The original manifest and its adaptation whitelist are never rewritten.
    """
    if (not isinstance(record, dict) or set(record) != {"schema_version", "base_manifest_git_object_id", "canonical_source_commit", "components", "changes"}
            or type(record["schema_version"]) is not int or record["schema_version"] != 1
            or not isinstance(record["canonical_source_commit"], str) or not SHA.fullmatch(record["canonical_source_commit"])
            or record["base_manifest_git_object_id"] != manifest_oid or not SHA.fullmatch(manifest_oid)
            or not isinstance(record["changes"], list) or not record["changes"]
            or not isinstance(record["components"], dict)):
        raise ValueError("Invalid incremental delivery provenance")
    original = {item["path"]: (item["mode"], item["git_object_id"]) for item in manifest["file_mapping"]}
    # A governance-only commit may follow the fixed source commit; application
    # files must still be exactly that source, including unchanged mapped files.
    for path in set(source) | set(current):
        if (path in original or application_source(path)) and source.get(path) != current.get(path):
            raise ValueError("Fixed canonical source differs from HEAD: " + path)
    restored = dict(current)
    seen, components = set(), set()
    fields = {"path", "before", "after", "company_path", "company_mode", "company_git_object_id", "correspondence", "reason", "evidence_ref"}
    for item in record["changes"]:
        if not isinstance(item, dict) or set(item) != fields:
            raise ValueError("Invalid incremental file mapping")
        path = item["path"]
        if (not isinstance(path, str) or path in seen or "\\" in path
                or any(part in ("", ".", "..") for part in path.split("/"))
                or not path.startswith(("backend/", "frontend/"))
                or path.startswith("backend/delivery/") or path == "backend/config/bee-sit.json"
                or path not in original and not application_source(path)):
            raise ValueError("Unexpected or duplicate incremental path: " + str(path))
        seen.add(path)
        prefix, relative = path.split("/", 1)
        component = "core" if prefix == "backend" else "portal"
        components.add(component)
        before = increment_object(item["before"], nullable=True)
        after = increment_object(item["after"])
        expected = original.get(path)
        maintenance = documentation_changes.get(path)
        if maintenance and maintenance[0] == expected:
            expected = maintenance[1]
        if before != expected or before == after or after != current.get(path) or after != source.get(path):
            raise ValueError("Increment before/after does not match fixed canonical objects: " + path)
        company = increment_object([item["company_mode"], item["company_git_object_id"]])
        if (item["company_path"] != relative or item["correspondence"] not in ("same", "different")
                or (item["correspondence"] == "same") != (company == after)
                or any(not isinstance(item[key], str) or not item[key].strip() for key in ("reason", "evidence_ref"))):
            raise ValueError("Increment company correspondence or receipt is invalid: " + path)
        if before is None:
            restored.pop(path, None)
        else:
            restored[path] = before
    if set(record["components"]) != components:
        raise ValueError("Increment has missing or unused component bindings")
    for name, app in record["components"].items():
        if not isinstance(app, dict) or set(app) != {"company_sha", "BEE", "image_digest_ref", "evidence_ref"}:
            raise ValueError("Invalid incremental component binding: " + name)
        build, sha = app["BEE"], app["company_sha"]
        if (not isinstance(sha, str) or not SHA.fullmatch(sha) or not isinstance(build, dict)
                or set(build) != {"number", "source", "result"} or build["source"] != sha or build["result"] != "SUCCESS"
                or type(build["number"]) is not int or build["number"] <= 0
                or not isinstance(app["image_digest_ref"], str) or not DIGEST.fullmatch(app["image_digest_ref"])
                or not isinstance(app["evidence_ref"], str) or not app["evidence_ref"].strip()):
            raise ValueError("Increment company source, build, digest or receipt does not match: " + name)
    # Any undeclared drift/new source remains in restored and fails the original
    # gate. Historical Functions, release assets, deletions and runtime profiles
    # retain exactly their original restrictions and adaptation list.
    validate(manifest, restored, baseline, documentation_changes)
    return len(seen)


def main() -> None:
    current = tree("HEAD")
    def committed_json(path: str) -> dict:
        return json.loads(subprocess.check_output(["git", "-C", str(ROOT), "show", "HEAD:" + path]))
    manifest = committed_json("governance/v2-base-delivery.json")
    record = committed_json("governance/core-documentation-maintenance.json")
    changes = documentation_updates(record, tree(record["source_commit"]), current)
    baseline = tree(manifest["upstream_baseline"])
    if INCREMENT_RECORD in current:
        # Read the committed record, never an uncommitted working-tree override.
        increment = committed_json(INCREMENT_RECORD)
        count = validate_increment(manifest, increment, current, baseline, changes, increment_source(increment),
                                   current["governance/v2-base-delivery.json"][1])
        print(f"PASS: {count} exact incremental file bindings; original delivery mapping and historical boundaries preserved; no whole-company equality claimed")
    else:
        count = validate(manifest, current, baseline, changes)
        print(f"PASS: {count} original delivery entries with {len(changes)} exact approved documentation changes; application blobs/modes, builds and historical sources preserved")


if __name__ == "__main__":
    main()
