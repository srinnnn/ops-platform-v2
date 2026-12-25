"""Gate 2 (`brand-isolation`): Zero-brand scan on `main` and cross-brand isolation on `brand/*`.

Rules (Dual-AI Governance Plan Section 3 Gate 2):
1. `brand/*` -> `main` PRs fail immediately.
2. When target base branch is `main`: changed paths (outside exempt list) must not contain any
   registered brand token (tokenized on path separators, underscores, hyphens, dots to avoid false
   positives such as `staff` matching `af`).
3. When target base branch is `brand/*`: changes may touch the target brand(s), but must NOT touch
   files belonging to any OTHER registered brand.
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import re
import subprocess
import sys
from typing import Any
import yaml

TOKEN_SPLIT_RE = re.compile(r"[^a-z0-9]+")


def normalize_path(path: str) -> str:
    return path.replace("\\", "/").lstrip("./")


def is_exempt(path: str, exempt_patterns: list[str]) -> bool:
    norm = normalize_path(path)
    for pat in exempt_patterns:
        norm_pat = normalize_path(pat)
        if norm_pat.endswith("/**"):
            prefix = norm_pat[:-3].rstrip("/")
            if norm == prefix or norm.startswith(prefix + "/"):
                return True
        elif fnmatch.fnmatch(norm, norm_pat):
            return True
    return False


def tokenize_path(path: str) -> set[str]:
    norm = normalize_path(path).lower()
    return {tok for tok in TOKEN_SPLIT_RE.split(norm) if tok}


def detect_brands_in_path(path: str, brands_cfg: dict[str, Any]) -> list[str]:
    tokens = tokenize_path(path)
    hits: list[str] = []
    for brand_key, meta in brands_cfg.items():
        aliases = {str(a).lower() for a in (meta.get("aliases") or [brand_key])}
        if tokens & aliases:
            hits.append(brand_key)
    return sorted(hits)


def resolve_allowed_brands_for_branch(base_ref: str, brands_cfg: dict[str, Any]) -> set[str]:
    norm_ref = base_ref.strip().lower()
    allowed: set[str] = set()
    for brand_key, meta in brands_cfg.items():
        branch_names = {str(b).lower() for b in (meta.get("branch_names") or [])}
        if norm_ref in branch_names:
            allowed.add(brand_key)

    if not allowed and norm_ref.startswith("brand/"):
        suffix_tokens = {tok for tok in TOKEN_SPLIT_RE.split(norm_ref[len("brand/") :]) if tok}
        for brand_key, meta in brands_cfg.items():
            aliases = {str(a).lower() for a in (meta.get("aliases") or [brand_key])}
            if suffix_tokens & aliases:
                allowed.add(brand_key)
    return allowed


def evaluate_brand_isolation(
    *,
    base_ref: str,
    head_ref: str,
    changed_files: list[str],
    config: dict[str, Any],
) -> dict[str, Any]:
    base_clean = base_ref.strip()
    head_clean = head_ref.strip()
    brands_cfg = config.get("brands") or {}
    exempt_patterns = [str(p) for p in (config.get("brand_scan_exempt_paths") or [])]

    violations: list[dict[str, Any]] = []

    if base_clean == "main" and head_clean.startswith("brand/"):
        violations.append(
            {
                "code": "BRAND_BRANCH_TO_MAIN_FORBIDDEN",
                "message": f"Direct merge from '{head_clean}' to 'main' is forbidden. Extract public changes onto a common/* branch from main.",
            }
        )

    mode = "zero-brand-on-main" if base_clean == "main" else (
        "cross-brand-isolation" if base_clean.startswith("brand/") else "unscoped"
    )
    allowed_brands = set() if base_clean == "main" else resolve_allowed_brands_for_branch(base_clean, brands_cfg)

    if base_clean.startswith("brand/") and not allowed_brands:
        violations.append(
            {
                "code": "UNREGISTERED_BRAND_BRANCH",
                "message": f"Target branch '{base_clean}' does not map to any registered brand in governance/risk-paths.yml.",
            }
        )

    if mode in ("zero-brand-on-main", "cross-brand-isolation"):
        for raw_path in sorted({normalize_path(p) for p in changed_files if p and p.strip()}):
            if is_exempt(raw_path, exempt_patterns):
                continue
            detected = detect_brands_in_path(raw_path, brands_cfg)
            forbidden = [b for b in detected if b not in allowed_brands]
            if forbidden:
                violations.append(
                    {
                        "code": "BRAND_CONTENT_ON_MAIN" if base_clean == "main" else "CROSS_BRAND_VIOLATION",
                        "file": raw_path,
                        "detected_brands": forbidden,
                        "allowed_brands": sorted(allowed_brands),
                    }
                )

    return {
        "passed": len(violations) == 0,
        "mode": mode,
        "base_ref": base_clean,
        "head_ref": head_clean,
        "allowed_brands": sorted(allowed_brands),
        "checked_files": len(changed_files),
        "violations": violations,
    }


def git_diff_files(base_sha: str, head_sha: str = "HEAD", repo_dir: str = ".") -> list[str]:
    out = subprocess.check_output(
        ["git", "-C", repo_dir, "diff", "--name-only", "--no-renames", f"{base_sha}...{head_sha}"],
        text=True,
        encoding="utf-8",
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="governance/risk-paths.yml")
    parser.add_argument("--base-ref", required=True, help="PR target branch name, e.g. main or brand/af")
    parser.add_argument("--head-ref", default="", help="PR source branch name")
    parser.add_argument("--base-sha", help="Base commit SHA for git diff")
    parser.add_argument("--head-sha", default="HEAD", help="Head commit SHA for git diff")
    parser.add_argument("--repo-dir", default=".")
    parser.add_argument("--output", help="Optional JSON output file path")
    parser.add_argument("files", nargs="*", help="Explicit file list for dry-run/tests")
    args = parser.parse_args(argv)

    with open(args.config, "r", encoding="utf-8") as fh:
        config = yaml.safe_load(fh) or {}

    if args.files:
        changed_files = args.files
    elif args.base_sha:
        changed_files = git_diff_files(args.base_sha, args.head_sha, args.repo_dir)
    else:
        changed_files = []

    result = evaluate_brand_isolation(
        base_ref=args.base_ref,
        head_ref=args.head_ref,
        changed_files=changed_files,
        config=config,
    )
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    print(text)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
