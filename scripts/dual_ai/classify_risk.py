"""Gate 2 (`classify-risk`): Classify PR as `high` or `normal` using governance/risk-paths.yml.

Outputs structured JSON consumed by `ci-gate` summary artifact, Gemini review, and Phase 4b
incremental mutation testing (`changed_high_risk_files`).
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
from pathlib import PurePosixPath
import subprocess
import sys
from typing import Any
import yaml


def normalize_path(path: str) -> str:
    return path.replace("\\", "/").lstrip("./")


def match_glob(path: str, pattern: str) -> bool:
    norm_path = normalize_path(path)
    norm_pat = normalize_path(pattern)
    if norm_pat.endswith("/**"):
        prefix = norm_pat[:-3].rstrip("/")
        return norm_path == prefix or norm_path.startswith(prefix + "/")
    if "**/" in norm_pat:
        prefix, rest = norm_pat.split("**/", 1)
        prefix = prefix.rstrip("/")
        if prefix and not (norm_path == prefix or norm_path.startswith(prefix + "/")):
            return False
        sub_path = norm_path[len(prefix) + 1 :] if prefix else norm_path
        parts = PurePosixPath(sub_path).parts
        for i in range(len(parts)):
            candidate = "/".join(parts[i:])
            if match_glob(candidate, rest):
                return True
        return False
    return fnmatch.fnmatch(norm_path, norm_pat)


def classify_paths(paths: list[str], config: dict[str, Any]) -> dict[str, Any]:
    norm_files = sorted({normalize_path(p) for p in paths if p and p.strip()})
    public_sdk_patterns = [str(p) for p in (config.get("public_sdk_paths") or [])]
    high_risk_rules = config.get("high_risk_rules") or []

    matched_rules: list[dict[str, Any]] = []
    high_risk_files: set[str] = set()
    public_sdk_files: list[str] = [
        f for f in norm_files if any(match_glob(f, pat) for pat in public_sdk_patterns)
    ]

    for rule in high_risk_rules:
        rule_id = str(rule.get("id", "unnamed"))
        category = str(rule.get("category", rule_id))
        patterns = [str(p) for p in (rule.get("patterns") or [])]
        hits = [f for f in norm_files if any(match_glob(f, pat) for pat in patterns)]
        if hits:
            high_risk_files.update(hits)
            matched_rules.append(
                {
                    "id": rule_id,
                    "category": category,
                    "files": hits,
                }
            )

    level = "high" if high_risk_files else "normal"
    touches_public_sdk = len(public_sdk_files) > 0
    requires_user_approval = level == "high" or touches_public_sdk

    return {
        "level": level,
        "touches_public_sdk": touches_public_sdk,
        "requires_user_approval": requires_user_approval,
        "changed_files_count": len(norm_files),
        "changed_high_risk_files": sorted(high_risk_files),
        "changed_public_sdk_files": public_sdk_files,
        "matched_rules": matched_rules,
    }


def git_diff_files(base_ref: str, head_ref: str = "HEAD", repo_dir: str = ".") -> list[str]:
    out = subprocess.check_output(
        ["git", "-C", repo_dir, "diff", "--name-only", "--no-renames", f"{base_ref}...{head_ref}"],
        text=True,
        encoding="utf-8",
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="governance/risk-paths.yml", help="Path to risk-paths.yml")
    parser.add_argument("--base", help="Base git ref/SHA for diff")
    parser.add_argument("--head", default="HEAD", help="Head git ref/SHA for diff")
    parser.add_argument("--repo-dir", default=".", help="Repository directory")
    parser.add_argument("--output", help="Optional JSON output file path")
    parser.add_argument("files", nargs="*", help="Explicit file list (for dry-run/tests)")
    args = parser.parse_args(argv)

    with open(args.config, "r", encoding="utf-8") as fh:
        config = yaml.safe_load(fh) or {}

    if args.files:
        paths = args.files
    elif args.base:
        paths = git_diff_files(args.base, args.head, args.repo_dir)
    else:
        parser.error("Provide either --base or explicit file paths")

    result = classify_paths(paths, config)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
