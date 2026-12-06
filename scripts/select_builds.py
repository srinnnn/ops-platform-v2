"""Select deployment targets using the paths affected by a source change."""
from __future__ import annotations

import argparse
import json
from pathlib import PurePosixPath
import subprocess
import sys

TARGETS = ("frontend", "backend", "functions")
DOCS = frozenset(("README.md", "AGENTS.md", "RULES-INDEX.md"))
CONTRACT_FILENAMES = frozenset(("api_contract.md", "contract.py", "openapi.json", "openapi.yaml", "openapi.yml"))


def targets_for(paths: list[str], *, base_platform: bool = False) -> list[str]:
    selected = set()
    for raw in paths:
        path = PurePosixPath(raw)
        if path.is_absolute() or ".." in path.parts or not path.parts:
            raise ValueError(f"Expected a repository-relative path: {raw}")
        category = path.parts[0]
        scope = path.parts[:2]
        if (
            category in TARGETS
            and ("contracts" in path.parts or path.parts[:3] == ("backend", "cmd", "openapi")
                 or path.name.lower() in CONTRACT_FILENAMES
                 or path.name.lower().endswith(".schema.json"))
        ):
            selected.update(TARGETS)
        elif path.parts[:3] == ("frontend", "modules", "p2-image") or raw in (
            "functions/p2-image/backend/image_naming_ui/core_auth.py",
            "functions/p2-image/backend/deployment/assemble_frontend.py",
        ):
            # The UI and its server share the member action and asset contracts.
            selected.update(("frontend", "functions"))
        elif category in TARGETS:
            selected.add(category)
        elif category == "deploy" and len(scope) == 2 and scope[1] in TARGETS:
            selected.add(scope[1])
        elif category == "docs" or raw in DOCS or scope in (
            ("governance", "zh-CN"), ("governance", "en-US"), ("governance", "source-refs.json")
        ):
            continue
        else:
            selected.update(TARGETS)
    return [target for target in TARGETS if target in selected and (not base_platform or target != "functions")]


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--base", help="Base commit for comparing changes to HEAD")
    source.add_argument("--all", action="store_true", help="Select every deployment target for a main-branch build")
    parser.add_argument("--base-platform", action="store_true", help="Only Portal and Core; retain historical selection unless explicitly requested")
    parser.add_argument("path", nargs="*", help="Repository-relative paths, for a dry-run")
    args = parser.parse_args(argv)
    if (args.base or args.all) and args.path:
        parser.error("Use --base, --all or explicit paths")
    if args.all:
        print(json.dumps({"targets": [target for target in TARGETS if not args.base_platform or target != "functions"]}))
        return
    if args.base:
        args.path = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", f"{args.base}...HEAD"]
        ).decode("utf-8").strip("\0").split("\0")
        args.path = [path for path in args.path if path]
    print(json.dumps({"targets": targets_for(args.path, base_platform=args.base_platform)}))


if __name__ == "__main__":
    main(sys.argv[1:])
