"""Gate 1 (`locked-paths`): Verify commits touching locked paths.

Rules (Dual-AI Governance Plan Section 3 Gate 1):
1. Locked paths: tests/acceptance/**, governance/**, .github/workflows/**, AGENTS.md
   (configurable via governance/risk-paths.yml).
2. Every non-merge commit in the PR that modifies any locked path MUST:
   - be authored by the dedicated Test/Governance GitHub App (`author.login` in allowed set), AND
   - have GitHub verified signature (`commit.verification.verified == True`).
3. Merge commits (`len(parents) >= 2`, e.g. from `git pull --no-rebase`) are allowed so long as
   the merge commit itself does NOT introduce extra/evil modifications to locked paths
   (checked via `git diff-tree --cc` or explicit `merge_extra_files` in API fixtures).
"""
from __future__ import annotations

import argparse
import fnmatch
import json
import os
from pathlib import PurePosixPath
import subprocess
import sys
import urllib.request
from typing import Any

DEFAULT_LOCKED_PATTERNS = (
    "tests/acceptance/**",
    "governance/**",
    ".github/workflows/**",
    "AGENTS.md",
)


def normalize_path(path: str) -> str:
    return path.replace("\\", "/").lstrip("./")


def matches_pattern(path: str, pattern: str) -> bool:
    norm_path = normalize_path(path)
    norm_pat = normalize_path(pattern)
    if norm_pat.endswith("/**"):
        prefix = norm_pat[:-3].rstrip("/")
        return norm_path == prefix or norm_path.startswith(prefix + "/")
    if "**" in norm_pat:
        # PurePosixPath.match supports ** only partially; handle directory glob explicitly.
        parts = norm_pat.split("**/")
        if len(parts) == 2 and parts[0] == "":
            suffix = parts[1]
            return fnmatch.fnmatch(norm_path, suffix) or any(
                fnmatch.fnmatch("/".join(PurePosixPath(norm_path).parts[i:]), suffix)
                for i in range(len(PurePosixPath(norm_path).parts))
            )
    return fnmatch.fnmatch(norm_path, norm_pat)


def is_locked_path(path: str, patterns: tuple[str, ...] = DEFAULT_LOCKED_PATTERNS) -> bool:
    return any(matches_pattern(path, pat) for pat in patterns)


def load_locked_patterns(config_path: str | None) -> tuple[str, ...]:
    if not config_path or not os.path.exists(config_path):
        return DEFAULT_LOCKED_PATTERNS
    import yaml  # type: ignore

    with open(config_path, "r", encoding="utf-8") as fh:
        data = yaml.safe_load(fh) or {}
    raw = data.get("locked_paths")
    if isinstance(raw, list) and raw:
        return tuple(str(item) for item in raw)
    return DEFAULT_LOCKED_PATTERNS


def git_changed_files_for_commit(sha: str, is_merge: bool, repo_dir: str = ".") -> list[str]:
    if is_merge:
        # `--cc` only reports files whose content differs from ALL parents (evil merge / conflict edit).
        cmd = ["git", "-C", repo_dir, "diff-tree", "--cc", "--no-commit-id", "--name-only", "-r", sha]
    else:
        cmd = ["git", "-C", repo_dir, "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]
    out = subprocess.check_output(cmd, text=True, encoding="utf-8")
    return [normalize_path(line.strip()) for line in out.splitlines() if line.strip()]


def evaluate_commits(
    commits: list[dict[str, Any]],
    *,
    allowed_logins: set[str],
    locked_patterns: tuple[str, ...] = DEFAULT_LOCKED_PATTERNS,
    use_git: bool = False,
    repo_dir: str = ".",
) -> dict[str, Any]:
    allowed_lower = {login.strip().lower() for login in allowed_logins if login.strip()}
    violations: list[dict[str, Any]] = []
    checked_commits = 0
    locked_commits_passed = 0

    for item in commits:
        checked_commits += 1
        sha = str(item.get("sha", ""))
        parents = item.get("parents") or []
        is_merge = len(parents) >= 2
        author_obj = item.get("author") or {}
        author_login = str(author_obj.get("login") or "").strip()
        commit_obj = item.get("commit") or {}
        verification = commit_obj.get("verification") or {}
        verified = bool(verification.get("verified"))

        if is_merge:
            if "merge_extra_files" in item:
                touched_files = [normalize_path(p) for p in (item.get("merge_extra_files") or [])]
            elif use_git and sha:
                touched_files = git_changed_files_for_commit(sha, is_merge=True, repo_dir=repo_dir)
            else:
                touched_files = []
        else:
            if "files" in item and isinstance(item["files"], list):
                touched_files = [
                    normalize_path(f["filename"] if isinstance(f, dict) else str(f))
                    for f in item["files"]
                ]
            elif use_git and sha:
                touched_files = git_changed_files_for_commit(sha, is_merge=False, repo_dir=repo_dir)
            else:
                touched_files = []

        locked_touched = [f for f in touched_files if is_locked_path(f, locked_patterns)]
        if not locked_touched:
            continue

        if is_merge:
            violations.append(
                {
                    "sha": sha,
                    "reason": "MERGE_COMMIT_MODIFIED_LOCKED_PATHS",
                    "author_login": author_login or "(unknown)",
                    "verified": verified,
                    "files": locked_touched,
                }
            )
            continue

        reasons: list[str] = []
        if author_login.lower() not in allowed_lower:
            reasons.append(f"UNAUTHORIZED_AUTHOR:{author_login or '(none)'}")
        if not verified:
            reasons.append(f"UNVERIFIED_SIGNATURE:{verification.get('reason', 'unsigned')}")

        if reasons:
            violations.append(
                {
                    "sha": sha,
                    "reason": ",".join(reasons),
                    "author_login": author_login or "(unknown)",
                    "verified": verified,
                    "files": locked_touched,
                }
            )
        else:
            locked_commits_passed += 1

    return {
        "passed": len(violations) == 0,
        "checked_commits": checked_commits,
        "locked_commits_passed": locked_commits_passed,
        "allowed_logins": sorted(allowed_lower),
        "violations": violations,
    }


def fetch_pr_commits_from_github(repo: str, pr_number: int, token: str) -> list[dict[str, Any]]:
    commits: list[dict[str, Any]] = []
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/pulls/{pr_number}/commits?per_page=100&page={page}"
        req = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "User-Agent": "srin-dual-ai-ci/1.0",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            batch = json.loads(resp.read().decode("utf-8"))
        if not batch:
            break
        commits.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return commits


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allowed-bot", required=True, help="Comma-separated allowed GitHub author login(s), e.g. srin-test-bot[bot]")
    parser.add_argument("--config", default="governance/risk-paths.yml", help="Path to risk-paths.yml")
    parser.add_argument("--commits-json", help="Path to pre-fetched PR commits JSON (for testing/offline)")
    parser.add_argument("--repo", help="GitHub repo owner/name (e.g. srinnnn/ops-platform-v2)")
    parser.add_argument("--pr", type=int, help="Pull request number")
    parser.add_argument("--repo-dir", default=".", help="Local git repo directory for diff-tree inspection")
    parser.add_argument("--use-git", action="store_true", help="Inspect changed files per commit via local git")
    parser.add_argument("--output", help="Optional JSON output file path")
    args = parser.parse_args(argv)

    locked_patterns = load_locked_patterns(args.config)
    allowed_logins = {x.strip() for x in args.allowed_bot.split(",") if x.strip()}

    if args.commits_json:
        with open(args.commits_json, "r", encoding="utf-8") as fh:
            commits = json.load(fh)
    elif args.repo and args.pr:
        token = os.environ.get("GITHUB_TOKEN", "").strip()
        if not token:
            print("GITHUB_TOKEN environment variable is required to query GitHub API.", file=sys.stderr)
            return 2
        commits = fetch_pr_commits_from_github(args.repo, args.pr, token)
    else:
        parser.error("Provide either --commits-json or both --repo and --pr")

    result = evaluate_commits(
        commits,
        allowed_logins=allowed_logins,
        locked_patterns=locked_patterns,
        use_git=args.use_git or (not args.commits_json),
        repo_dir=args.repo_dir,
    )

    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    print(text)
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
