"""Gate 3 supplementary check: Verify `review-gate` Check Run creator & SHA integrity.

Ensures that the `review-gate` check on the current PR head SHA was created exclusively by the
configured Review GitHub App (`app.slug` or `app.id`) and matches the exact current HEAD SHA.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from typing import Any


def verify_review_gate(
    check_runs: list[dict[str, Any]],
    *,
    expected_sha: str,
    allowed_app_slugs: set[str],
    check_name: str = "review-gate",
    require_completed_success: bool = True,
) -> dict[str, Any]:
    allowed_lower = {s.strip().lower() for s in allowed_app_slugs if s.strip()}
    matching = [c for c in check_runs if str(c.get("name", "")) == check_name]

    valid_runs: list[dict[str, Any]] = []
    suspicious_runs: list[dict[str, Any]] = []

    for run in matching:
        app = run.get("app") or {}
        slug = str(app.get("slug") or "").strip().lower()
        run_sha = str(run.get("head_sha") or "").strip()
        status = str(run.get("status") or "").strip()
        conclusion = run.get("conclusion")

        if slug not in allowed_lower:
            suspicious_runs.append(
                {
                    "id": run.get("id"),
                    "reason": f"UNAUTHORIZED_APP:{slug or '(none)'}",
                    "head_sha": run_sha,
                }
            )
            continue
        if run_sha != expected_sha:
            suspicious_runs.append(
                {
                    "id": run.get("id"),
                    "reason": f"SHA_MISMATCH:{run_sha}",
                    "head_sha": run_sha,
                }
            )
            continue

        valid_runs.append(
            {
                "id": run.get("id"),
                "app_slug": slug,
                "head_sha": run_sha,
                "status": status,
                "conclusion": conclusion,
                "started_at": run.get("started_at"),
                "completed_at": run.get("completed_at"),
            }
        )

    # Sort newest first by numeric id.
    valid_runs.sort(key=lambda r: int(r.get("id") or 0), reverse=True)
    latest = valid_runs[0] if valid_runs else None

    passed = False
    reason = "MISSING_REVIEW_GATE"
    if suspicious_runs:
        passed = False
        reason = "SUSPICIOUS_CHECK_RUN_DETECTED"
    elif latest is not None:
        if not require_completed_success:
            passed = True
            reason = f"PRESENT:{latest['status']}:{latest['conclusion']}"
        elif latest["status"] == "completed" and latest["conclusion"] == "success":
            passed = True
            reason = "PASSED"
        elif latest["status"] == "in_progress":
            passed = False
            reason = "PENDING_USER_APPROVAL"
        else:
            passed = False
            reason = f"NOT_PASSED:{latest['status']}:{latest['conclusion']}"

    return {
        "passed": passed,
        "reason": reason,
        "expected_sha": expected_sha,
        "check_name": check_name,
        "latest_valid_run": latest,
        "suspicious_runs": suspicious_runs,
    }


def fetch_check_runs(repo: str, sha: str, token: str, check_name: str) -> list[dict[str, Any]]:
    url = f"https://api.github.com/repos/{repo}/commits/{sha}/check-runs?check_name={check_name}&per_page=100"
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
        data = json.loads(resp.read().decode("utf-8"))
    return data.get("check_runs") or []


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--expected-sha", required=True)
    parser.add_argument("--allowed-app-slug", required=True, help="Comma-separated allowed review GitHub App slug(s)")
    parser.add_argument("--check-name", default="review-gate")
    parser.add_argument("--allow-pending", action="store_true", help="Do not fail if check is present and authorized but not yet green")
    parser.add_argument("--check-runs-json", help="Pre-fetched check-runs JSON file for offline testing")
    parser.add_argument("--repo", help="GitHub repo owner/name")
    args = parser.parse_args(argv)

    if args.check_runs_json:
        with open(args.check_runs_json, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        runs = raw.get("check_runs") if isinstance(raw, dict) else raw
    elif args.repo:
        token = os.environ.get("GITHUB_TOKEN", "").strip()
        if not token:
            print("GITHUB_TOKEN is required when querying GitHub API.", file=sys.stderr)
            return 2
        runs = fetch_check_runs(args.repo, args.expected_sha, token, args.check_name)
    else:
        parser.error("Provide either --check-runs-json or --repo")

    result = verify_review_gate(
        runs,
        expected_sha=args.expected_sha,
        allowed_app_slugs={s.strip() for s in args.allowed_app_slug.split(",") if s.strip()},
        check_name=args.check_name,
        require_completed_success=not args.allow_pending,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
