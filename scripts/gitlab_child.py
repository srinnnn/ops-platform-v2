"""Generate a GitLab verification pipeline from the same target list as GitHub."""
import argparse
import json
from pathlib import Path

IMAGES = {"frontend": "node:24-bookworm", "backend": "golang:1.26.2-bookworm",
          "functions": "python:3.12-bookworm"}


def jobs(targets):
    result = {"stages": ["verify"]}
    for target in targets:
        result[target] = {
            "stage": "verify", "image": IMAGES[target],
            "script": [f"bash scripts/ci-target.sh {target}"],
        }
    if not targets:
        result["governance-only"] = {
            "stage": "verify", "image": "python:3.12-bookworm",
            "script": ["python scripts/check_governance.py"],
        }
    if "backend" in targets:
        result["backend-packaging-tests"] = {
            "stage": "verify", "image": "python:3.12-bookworm",
            "script": ["cd backend && python -B -m unittest discover -s scripts -p 'test_*.py'"],
        }
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("selection", type=Path)
    args = parser.parse_args()
    print(json.dumps(jobs(json.loads(args.selection.read_text())["targets"]), indent=2))
