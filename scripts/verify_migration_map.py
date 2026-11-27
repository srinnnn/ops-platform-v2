"""Verify the archived migration map against source Git objects and the merged baseline."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from check_governance import ROOT, SOURCES

MAPPED = "ddaa11305d1b815612a0caa7ded9a7c483736990"
ACCEPTED = "f914a1251eb21a45e20f68f085b460f2886f86ad"
MERGED = "9eb7f29127a1483a928f66dc8ef6a37520a6f1f1"
MAP_DIGEST = "f29fa6418e7782687f8a555dc54f6f3313ec8d1081b129a5af70d885ae98eb32"


def git(repo, *args, data=None):
    return subprocess.check_output(["git", "-C", str(repo), *args], input=data)


def tree(repo, revision):
    paths = {}
    for line in git(repo, "ls-tree", "-rz", revision).decode().rstrip("\0").split("\0"):
        meta, path = line.split("\t", 1)
        mode, kind, oid = meta.split()
        if kind != "blob":
            raise ValueError(f"Unexpected {kind} at {path}")
        paths[path] = (mode, oid)
    return paths


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(mapping, mirrors, inventory):
    raw = mapping.read_bytes()
    require(sha256(raw).hexdigest() == MAP_DIGEST, "Archived migration-map digest mismatch")
    report = json.loads(raw)
    require(report["v2_commit"] == MAPPED, "Wrong mapped revision")
    require(git(ROOT, "rev-parse", MAPPED + "^{tree}").decode().strip() == report["staged_tree"],
            "Wrong mapped source tree")
    before = tree(ROOT, MAPPED)
    merged = tree(ROOT, MERGED)
    require(merged == tree(ROOT, ACCEPTED), "Accepted tree differs from merged tree")
    git(ROOT, "merge-base", "--is-ancestor", MAPPED, ACCEPTED)
    require(ACCEPTED in git(ROOT, "show", "-s", "--format=%P", MERGED).decode().split(),
            "Accepted commit is not a merge parent")
    refs, history = (json.loads(git(ROOT, "show", f"{MERGED}:governance/{name}.json"))
                     for name in ("source-refs", "source-history"))
    require(set(refs) == set(history) == SOURCES, "Incomplete source register")
    object_counts = {}
    for repo in sorted(SOURCES):
        shas = sorted(set(re.findall(r'"([0-9a-f]{40})"', json.dumps([refs[repo], history[repo]]))))
        objects = git(mirrors / (repo + ".git"), "cat-file", "--batch-check",
                      data=("\n".join(shas) + "\n").encode()).decode().splitlines()
        for value in objects:
            require(len(value.split()) == 3 and value.split()[1] in {"commit", "tag"},
                    f"{repo}: unresolved source reference {value}")
        object_counts[repo] = len(shas)
    entries = {e["target"]: e for e in report["entries"]}
    require(len(entries) == len(report["entries"]) and entries.keys() == before.keys(),
            "Duplicate, omitted, or unexpected mapped target")
    donor_paths = {}
    for prefix, repo, rev, source_prefix in report["source_commits"]:
        paths = tree(mirrors / (repo + ".git"), rev)
        donor_paths[prefix] = {p[len(source_prefix):]: oid for p, (_, oid) in paths.items()
                               if p.startswith(source_prefix)}
        held = {source_prefix + p for p in donor_paths[prefix] if prefix + p not in entries}
        require(held == set(report["source_paths_outside_selected_tree"][prefix]), "Held path mismatch: " + prefix)
    for target, e in entries.items():
        require(before[target][1] == e["target_blob"], "Mapped blob mismatch: " + target)
        donor = next((d for d in report["source_commits"] if target.startswith(d[0])), None)
        if donor:
            prefix, repo, rev, source_prefix = donor
            rel = target[len(prefix):]
            if rel in donor_paths[prefix]:
                actual = (repo, rev, source_prefix + rel, donor_paths[prefix][rel])
                require(actual == tuple(e[k] for k in ("repository", "revision", "source", "source_blob")),
                        "Source identity mismatch: " + target)
                require((e["action"] == "MOVE") == (e["target_blob"] == e["source_blob"]),
                        "Invalid source classification: " + target)
                continue
        require(e["action"] == "NEW" and "source_blob" not in e, "Unexplained mapped file: " + target)
    require(before.keys() <= merged.keys(), "Paths were removed after the migration map")
    require(len({p.casefold() for p in merged}) == len(merged), "Case-insensitive target path collision")
    differences = {p for p in merged if before.get(p) != merged[p]}
    owners = {}
    for commit in git(ROOT, "rev-list", f"{MAPPED}..{ACCEPTED}").decode().splitlines():
        for path in git(ROOT, "diff-tree", "--no-commit-id", "-r", "--name-only", "-z", commit).decode().split("\0"):
            if path in differences:
                owners.setdefault(path, commit)
    require(owners.keys() == differences, "Unaccounted post-map change")
    if inventory:
        with inventory.open("x", encoding="utf-8", newline="") as stream:
            writer = csv.writer(stream, delimiter="\t", lineterminator="\n")
            writer.writerow(("target", "merged_blob", "map_action", "source_repo", "source_revision",
                             "source_path", "source_blob", "last_post_map_change"))
            for path, (_, blob) in sorted(merged.items()):
                e = entries.get(path, {})
                writer.writerow((path, blob, e.get("action", "POST_MAP_ADD"), e.get("repository", ""),
                                 e.get("revision", ""), e.get("source", ""), e.get("source_blob", ""),
                                 owners.get(path, "")))
    print(json.dumps({"source_objects": object_counts, "map_rows": len(entries), "actions": dict(Counter(
        e["action"] for e in entries.values())), "held_outside_selected_trees": sum(map(
        len, report["source_paths_outside_selected_tree"].values())), "merged_rows": len(merged),
        "post_map_added": len(merged.keys() - before.keys()), "post_map_changed": len(differences & before.keys()),
        "rules_files": sorted(p for p in merged if Path(p).name == "AGENTS.md")}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--map", required=True, type=Path, dest="mapping")
    parser.add_argument("--mirrors", required=True, type=Path)
    parser.add_argument("--inventory", type=Path, help="Write a new per-path TSV outside the code tree")
    args = parser.parse_args()
    verify(args.mapping, args.mirrors, args.inventory)
