"""Check the migration's paired governance documents and source register."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
from ops_archive import archive_due
from ops_governance import check
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
LANGUAGES = ("zh-CN", "en-US")
SOURCES = frozenset(("ops-platform-docs", "ops-portal", "ops-core", "ops-p1-data",
                     "ops-p2-image", "ops-p3-config", "ops-p4-review"))
ANCHOR = re.compile(r'<a id="([a-z][a-z0-9-]+)"></a>')
LINK = re.compile(r"\]\(([^\s)]+)\)")
SHA = re.compile(r"[a-f0-9]{40}")
REQUIRED_SECTIONS = frozenset(("architecture", "source-provenance", "delivery"))


def check_approved_rules(root: Path = ROOT) -> None:
    """Owner-approved entry and retained workflow. Never refresh these pins from a checkout."""
    approved = {
        "AGENTS.md": "f413ea3b0025a351e59422a744fdc29384481f93334cbb0354439454d603264b",
        "docs/PROJECT_RULES.md": "8567abcd5c85bae1e1a60947c3edf38b340099563578c5314d572e82e45b713b",
    }
    for name, expected in approved.items():
        if hashlib.sha256((root / name).read_bytes()).hexdigest() != expected:
            raise ValueError(f"{name} 与核准规则不一致，请先核对负责人决定和变更范围，禁止用工作区旧版覆盖")


def check_foundation_baseline(root: Path = ROOT) -> None:
    """Keep the accepted foundation distinct from business/production release."""
    data = json.loads((root / "governance/foundation-baseline.json").read_text(encoding="utf-8"))
    if (data.get("milestone") != "V2_FOUNDATION_STAGE_1"
            or data.get("snapshot_not_live_status") is not True
            or data.get("default_delivery_targets") != ["frontend", "backend"]
            or data.get("historical_functions_default") != "OFFLINE_NOT_RELEASED"
            or set(data.get("client_capabilities", [])) != {"device.status", "device.heartbeat"}):
        raise ValueError("foundation boundary: preserve base-only delivery, historical OFFLINE and device-only scope; business release needs its own approved record")
    if data.get("progress") != {"verified": 24, "denominator": 24, "percent": 100}:
        raise ValueError("foundation snapshot: preserve the accepted A1-A24 denominator; track future modules separately")
    # Use the immutable milestone provenance, not a later module's delivery manifest.
    delivery = json.loads((root / "governance/foundation-build-provenance.json").read_text(encoding="utf-8"))
    for component in ("core", "portal"):
        accepted = data["running_at_acceptance"][component]
        built = delivery["components"][component]
        if (accepted["company_sha"] != built["company_sha"]
                or accepted["bee_build"] != built["BEE"]["number"]
                or not built["image_digest_ref"].endswith("@" + accepted["digest"])):
            raise ValueError(f"foundation snapshot: {component} commit/build/digest must match its recorded delivery provenance")
    ui = data["approved_ui"]["rules"]
    if ui["path"] != "UI.md" or hashlib.sha256((root / "UI.md").read_bytes()).hexdigest() != ui["sha256"]:
        raise ValueError("UI.md differs from its approved reference; restore it or record an explicitly approved UI baseline change")
    demo = data["approved_ui"]["demo"]
    if (demo["path"] != "docs/design/approved-workspace-admin.html"
            or hashlib.sha256((root / demo["path"]).read_bytes()).hexdigest() != demo["sha256"]):
        raise ValueError("Approved demo differs from its pinned original; preserve the confirmed design or record owner approval for a new version")
    for item in data["evidence"].get("receipt"), data["evidence"].get("independent_review"):
        if not item or not re.fullmatch(r"[a-f0-9]{64}", item.get("sha256", "")):
            raise ValueError("foundation snapshot: receipt and independent review require SHA256 bindings")


def metadata(text: str, path: Path) -> dict[str, str]:
    parts = text.split("---\n", 2)
    if len(parts) != 3 or parts[0]:
        raise ValueError(f"{path}: expected front matter")
    fields = dict(line.split(": ", 1) for line in parts[1].splitlines())
    return {key: fields[key] for key in ("document_id", "version")}


def check_links(source: Path, text: str) -> None:
    for link in LINK.findall(text):
        parsed = urlsplit(link)
        if parsed.scheme in ("https", "http") or parsed.netloc:
            continue
        if parsed.scheme:
            raise ValueError(f"{source}: unsupported URL {link}")
        target = (source.parent / unquote(parsed.path)).resolve() if parsed.path else source
        if not target.is_relative_to(ROOT) or not target.exists():
            raise ValueError(f"{source}: invalid relative link {link}")
        if parsed.fragment and target.is_file():
            if unquote(parsed.fragment) not in ANCHOR.findall(target.read_text(encoding="utf-8")):
                raise ValueError(f"{source}: missing explicit anchor {link}")


def check_sources() -> None:
    source_register = json.loads((ROOT / "governance/source-refs.json").read_text(encoding="utf-8"))
    history = json.loads((ROOT / "governance/source-history.json").read_text(encoding="utf-8"))
    if set(history) != SOURCES:
        raise ValueError("history register must cover all seven repositories")
    if set(source_register) != SOURCES:
        raise ValueError("source register must contain exactly the seven sources")
    for name, item in source_register.items():
        original = history[name]
        if original["upstream_refs"].get("refs/heads/main") != item["main"]:
            raise ValueError(f"{name}: inconsistent main history")
        refs = {**original["upstream_refs"], **original["local_heads_at_other_revisions"]}
        if not all(ref.startswith(("refs/heads/", "refs/tags/")) and SHA.fullmatch(sha)
                   for ref, sha in refs.items()):
            raise ValueError(f"{name}: invalid original Git ref")
        for number, (state, sha) in original["pull_requests"].items():
            if not number.isdecimal() or state not in ("merged", "open", "closed") or not SHA.fullmatch(sha):
                raise ValueError(f"{name}: invalid historical PR")
        if item["repository"] != f"srinnnn/{name}":
            raise ValueError(f"{name}: inconsistent repository identity")
        revisions = [item["main"], *item["candidates"].values(),
                     *(value["source"] for value in item["open_prs"].values())]
        if not all(SHA.fullmatch(sha) for sha in revisions):
            raise ValueError(f"{name}: missing or invalid source SHA")


def changed_files(base: str | None) -> set[str]:
    if base is None:
        return set()
    result = subprocess.check_output(
        ["git", "-C", str(ROOT), "diff", "--name-only", "-z", f"{base}...HEAD"])
    return set(result.decode("utf-8").split("\0"))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="PR base commit for paired-change checks")
    args = parser.parse_args()
    changed = changed_files(args.base)
    roots = [ROOT / "governance" / language for language in LANGUAGES]
    docs = [{path.relative_to(root) for path in root.rglob("*.md")} for root in roots]
    if not docs[0] or docs[0] != docs[1]:
        raise ValueError("Chinese and English governance documents must have the same set of paths")
    for path in sorted(docs[0]):
        variants = [root / path for root in roots]
        texts = [variant.read_text(encoding="utf-8") for variant in variants]
        ids = [metadata(text, variant) for text, variant in zip(texts, variants, strict=True)]
        sections = [ANCHOR.findall(text) for text in texts]
        if ids[0] != ids[1] or sections[0] != sections[1] or len(set(sections[0])) != len(sections[0]):
            raise ValueError(f"{path}: mismatched document metadata or section identifiers")
        if path.as_posix() == "migration.md" and not REQUIRED_SECTIONS <= set(sections[0]):
            raise ValueError(f"{path}: required sections are missing")
        touched = [variant.relative_to(ROOT).as_posix() in changed for variant in variants]
        if touched[0] != touched[1]:
            raise ValueError(f"{path}: update both language versions in the same PR")
        for variant, text in zip(variants, texts, strict=True):
            check_links(variant, text)
    for path in ("README.md", "AGENTS.md", "RULES-INDEX.md", "docs/PROJECT_RULES.md", "docs/CHANGELOG.md"):
        source = ROOT / path
        check_links(source, source.read_text(encoding="utf-8"))
    check_approved_rules()
    for warning in check(ROOT):
        print("WARNING:", warning)
    check_sources()
    check_foundation_baseline()
    archive_due(ROOT)
    print(f"PASS: {len(docs[0])} bilingual pair(s), links, and seven source identities")


if __name__ == "__main__":
    main()
