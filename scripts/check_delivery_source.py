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
        if current.get(path) != after:
            raise ValueError("Documentation maintenance differs from current source: " + path)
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
        if maintenance and maintenance[0] != expected:
            raise ValueError("Documentation maintenance does not match original delivery object: " + path)
        if current.get(path) != (maintenance[1] if maintenance else expected):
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


def main() -> None:
    manifest = json.loads((ROOT / "governance/v2-base-delivery.json").read_text(encoding="utf-8"))
    current = tree("HEAD")
    record = json.loads((ROOT / "governance/core-documentation-maintenance.json").read_text(encoding="utf-8"))
    changes = documentation_updates(record, tree(record["source_commit"]), current)
    count = validate(manifest, current, tree(manifest["upstream_baseline"]), changes)
    print(f"PASS: {count} original delivery entries with {len(changes)} exact approved documentation changes; application blobs/modes, builds and historical sources preserved")


if __name__ == "__main__":
    main()
