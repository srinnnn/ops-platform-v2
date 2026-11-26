"""Export only the standard and evidence belonging to one P4 task."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from .batch import render_report
from .models import canonical, fingerprint


def archive_path(home, task_id, *parts):
    if not isinstance(task_id, str) or not re.fullmatch(r"[a-f0-9]{32}", task_id):
        raise ValueError("INVALID_P4_ARCHIVE_TASK")
    path = home.joinpath("p4-archive", task_id, *parts)
    for candidate in (path, *path.parents):
        if candidate.is_symlink() or candidate.is_junction():
            raise ValueError("P4_ARCHIVE_PATH_UNAPPROVED")
    return path


def write_bytes(path, content):
    # Some Windows installations still apply MAX_PATH to CreateHardLinkW.
    if os.name == "nt" and len(str(path)) > 200:
        name = str(path)
        prefix = "\\\\?\\UNC\\" if name.startswith("\\\\") else "\\\\?\\"
        path = Path(prefix + (name[2:] if name.startswith("\\\\") else name))
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        if path.read_bytes() != content:
            raise ValueError("P4_ARCHIVE_CONTENT_CHANGED")
        return
    temporary = path.with_name(f".{uuid4().hex}.tmp")
    try:
        with temporary.open("xb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        # Publish atomically, without overwriting a concurrent writer.
        try:
            os.link(temporary, path)
        except FileExistsError:
            if path.read_bytes() != content:
                raise ValueError("P4_ARCHIVE_CONTENT_CHANGED")
    finally:
        temporary.unlink(missing_ok=True)


def freeze_standard(home, task_id, standard_id, standard, source_manifest, expected_hash):
    standard_hash = fingerprint(standard["rows"])
    if standard_hash != expected_hash:
        raise ValueError("P4_ARCHIVE_STANDARD_MISMATCH")
    sources = []
    for digest in source_manifest["source_digests"]:
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise ValueError("P4_ARCHIVE_STANDARD_MISMATCH")
        name_file = home / "evidence" / f"{digest}.filename"
        name = name_file.read_text(encoding="utf-8") if name_file.is_file() else f"{digest}.pdf"
        sources.append({"sha256": digest, "name": name})
    proof = {"task_id": task_id, "standard_id": standard_id, "standard_sha256": standard_hash,
             "standard": standard, "source_manifest": source_manifest, "sources": sources}
    write_bytes(archive_path(home, task_id, "standard.json"), canonical(proof))
    return {"standard_id": standard_id, "standard_sha256": standard_hash}


def save_batch(home, task_id, standard_id, standard, captures, saved):
    proof = json.loads(archive_path(home, task_id, "standard.json").read_bytes())
    if (proof["task_id"], proof["standard_id"], proof["standard_sha256"]) != (
        task_id, standard_id, fingerprint(standard["rows"]),
    ):
        raise ValueError("P4_ARCHIVE_STANDARD_MISMATCH")
    run_id = saved["run_id"]
    base = archive_path(home, task_id, "runs", run_id)
    result = saved["result"]
    _, report = render_report(standard["batch_id"], run_id, standard_id, saved["audit_event"]["recorded_at"], result)
    content = {"review-result.json": canonical(saved), "review-report.csv": report}
    for capture in captures:
        content[f"{capture['channel']}.json"] = canonical(capture)
    for name, artifact in content.items():
        write_bytes(base / name, artifact)
    manifest = {"task_id": task_id, "standard_id": standard_id, "run_id": run_id,
                "standard_sha256": proof["standard_sha256"],
                "files": {name: sha256(data).hexdigest() for name, data in content.items()}}
    raw = canonical(manifest)
    write_bytes(base / "manifest.json", raw)
    return sha256(raw).hexdigest()
