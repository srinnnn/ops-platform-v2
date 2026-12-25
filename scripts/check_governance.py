"""Check the migration's paired governance documents and source register."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
LANGUAGES = ("zh-CN", "en-US")
SOURCES = frozenset(("ops-platform-docs", "ops-portal", "ops-core", "ops-p1-data",
                     "ops-p2-image", "ops-p3-config", "ops-p4-review"))
ANCHOR = re.compile(r'<a id="([a-z][a-z0-9-]+)"></a>')
LINK = re.compile(r"\]\(([^\s)]+)\)")
SHA = re.compile(r"[a-f0-9]{40}")
REQUIRED_SECTIONS = frozenset(("architecture", "source-provenance", "delivery"))


DEMO = "docs/design/approved-workspace-admin.html"
SOURCE_HISTORY = "governance/source-history.json"
ARCHIVE_DIGESTS = {
    DEMO: "e607c5d2afe851867420e23ba07694bd1122917962d881965ab8f6e1b5e07dc2",
    SOURCE_HISTORY: "7cffa575b74f649125cec0910c807cb5c37db3c86d28a430ee1fd011ec53f0d8",
}


def archived_reference(root: Path, name: str) -> bytes:
    """Read the approved Git object, never a replacement in the proposed tree."""
    from public_tree import REFERENCE
    if name not in ARCHIVE_DIGESTS:
        raise ValueError("Unknown historical reference")
    target = root / name
    if target.exists() or target.is_symlink() or target.resolve() != root.resolve() / name:
        raise ValueError("Approved demo differs or historical register was restored in the working tree")
    git = ["git", "--no-replace-objects", "-C", str(ROOT)]
    try:
        if subprocess.check_output([*git, "ls-tree", "-z", "HEAD", "--", name]) or subprocess.check_output(
                [*git, "ls-files", "--stage", "-z", "--", name]):
            raise ValueError("A historical reference was restored in HEAD or the index")
        entry = subprocess.check_output([*git, "ls-tree", "-z", REFERENCE, "--", name])
        if not re.fullmatch(rb"100644 blob [a-f0-9]{40}\t" + re.escape(name.encode()) + rb"\x00", entry):
            raise ValueError("Missing original reference or unexpected file mode")
        raw = subprocess.check_output([*git, "cat-file", "blob", REFERENCE + ":" + name])
    except (OSError, subprocess.CalledProcessError) as exc:
        raise ValueError("Unable to read the approved Git reference") from exc
    if hashlib.sha256(raw).hexdigest() != ARCHIVE_DIGESTS[name]:
        raise ValueError("Approved Git reference has changed")
    return raw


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
    if (demo["path"] != DEMO
            or hashlib.sha256(archived_reference(root, DEMO)).hexdigest() != demo["sha256"]):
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
    history = json.loads(archived_reference(ROOT, SOURCE_HISTORY))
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
    # Resolve sibling modules even when the local runner uses Python -I.
    sys.path.insert(0, str(ROOT / "scripts"))
    from core_governance import CLEANUP_BRANCH, REFERENCE, check_delta, check_records, validate_catalog

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="PR base commit for paired-change checks")
    parser.add_argument("--context", type=Path, help="Independent smoke run manifest outside Git")
    parser.add_argument("--receipts", type=Path, help="Index of original records outside Git")
    args = parser.parse_args()
    if bool(args.context) != bool(args.receipts):
        parser.error("请同时提供仓外验收基准和回执索引")
    from public_tree import is_public_target, require_public_tree
    problems = []
    cleanup = args.base == REFERENCE and subprocess.check_output(
        ["git", "-C", str(ROOT), "branch", "--show-current"], text=True).strip() == CLEANUP_BRANCH
    if cleanup or is_public_target(os.environ, args.context):
        try:
            require_public_tree(ROOT)
        except ValueError as exc:
            problems.append(str(exc))
    try:
        branch = check_delta(ROOT, args.base)
    except ValueError as exc:
        problems.append(str(exc))
    try:
        scopes = validate_catalog(ROOT)
    except ValueError as exc:
        problems.append(str(exc))
    if problems:
        raise ValueError("\n".join(problems))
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
    for path in ("README.md", "AGENTS.md", "RULES-INDEX.md", "docs/CHANGELOG.md",
                 "docs/CORE-GOVERNANCE.md", "docs/SDK-INVENTORY.md",
                 "docs/PLATFORM.md", "docs/SDK-GOVERNANCE-PLAN.md"):
        source = ROOT / path
        content = source.read_text(encoding="utf-8")
        check_links(source, content)
        if path == "README.md":
            for required in ("AGENTS.md#core-owner", ".srin/MEMORY.md", "docs/CORE-GOVERNANCE.md",
                             "docs/SDK-INVENTORY.md", "governance/core-catalog.json",
                             ".srin/tasks/core-governance/TASK_STATE.md"):
                if required not in LINK.findall(content):
                    raise ValueError(f"请恢复首页治理入口 {required}")
    check_sources()
    check_foundation_baseline()
    if args.context:
        if not args.base:
            parser.error("核对候选回执时请提供 --base 指向可信基准提交")
        check_records(ROOT, args.context, args.receipts, scopes)
        print("回执内容与所给基准一致。来源真实性与业务结果仍需独立核验。")
    else:
        print("仅检查源码与目录，未核验本轮冒烟回执，不构成交付或发布许可。")
    print(f"Branch: {branch or 'detached'}; minimum scope: {', '.join(sorted(scopes))}")
    print(f"PASS: {len(docs[0])} bilingual pair(s), links, and seven source identities")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f"治理检查未通过：{exc}") from exc
