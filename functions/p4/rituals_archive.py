"""Read only the evidence generated for a bound Rituals standard and run."""
from hashlib import sha256
import json
import re

from .archive_sources import ARCHIVE_ERRORS, read_saved_result
from .core_files import FileArchiveError
from .external_archive import BrowserFileArchive, JSON, safe_read
from .file_archive import ArchiveFile, MAX_PHASE_BYTES
from .platform import digest


CHANNELS = {"mini_program", "wechat_shop"}
PRODUCTS = {"review-result.json": ("review_result", JSON),
            "review-report.csv": ("review_report", "text/csv")}


def match_id(value, length):
    if not isinstance(value, str) or not re.fullmatch(f"[a-f0-9]{{{length}}}", value):
        raise FileArchiveError("INVALID_LOCAL_ARCHIVE_ID")
    return value


class RitualsFileArchive(BrowserFileArchive):
    def standard(self, task, standard_id):
        tid = match_id(task["task_id"], 32)
        proof = safe_read(self.root, "p4-archive", tid, "standard.json")
        standard = json.loads(proof)
        if ((standard["task_id"], standard["standard_id"], standard["standard_sha256"]) !=
                (tid, standard_id, task["standard_sha256"])
                or digest(standard["standard"]["rows"]) != task["standard_sha256"]):
            raise FileArchiveError("ARCHIVE_STANDARD_MISMATCH")
        return proof, standard

    def prepare(self, task, run_id):
        tid = task["task_id"]
        try:
            standard_id = match_id(run_id, 32)
            proof, standard = self.standard(task, standard_id)
            sources = standard["sources"]
            expected = standard["source_manifest"]["source_digests"]
            if not sources or [item["sha256"] for item in sources] != expected:
                raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")
            self.ledger.begin(tid, standard_id)
            files = [ArchiveFile("standard", "confirmed_standard", "standard.json", JSON, proof)]
            remaining = MAX_PHASE_BYTES - len(proof)
            for item in sources:
                sha = match_id(item["sha256"], 64)
                content = safe_read(self.root, "evidence", sha + ".pdf")
                remaining -= len(content)
                if remaining < 0:
                    raise FileArchiveError("FILE_PHASE_SIZE_LIMIT")
                if sha256(content).hexdigest() != sha:
                    raise FileArchiveError("ARCHIVE_SOURCE_CHANGED")
                files.append(ArchiveFile(sha, "standard_pdf", item["name"], "application/pdf", content))
            self.ledger.stage(tid, "inputs", standard_id, files, seal=False)
        except ARCHIVE_ERRORS as error:
            self.ledger.record_error(tid, "inputs", error)

    def read_batch(self, task, standard_id, details):
        tid = match_id(task["task_id"], 32)
        run_id = match_id(details["local_run_id"], 32)
        scope = ("p4-archive", tid, "runs", run_id)
        raw = safe_read(self.root, *scope, "manifest.json")
        if sha256(raw).hexdigest() != details.get("local_artifact_sha256"):
            raise FileArchiveError("ARCHIVE_RESULT_CHANGED")
        manifest = json.loads(raw)
        if ((manifest["task_id"], manifest["standard_id"], manifest["run_id"], manifest["standard_sha256"])
                != (tid, standard_id, run_id, task["standard_sha256"])):
            raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
        files = manifest["files"]
        if not PRODUCTS.keys() <= files.keys() <= PRODUCTS.keys() | {channel + ".json" for channel in CHANNELS}:
            raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")

        def checked_content(name):
            data = safe_read(self.root, *scope, name)
            if sha256(data).hexdigest() != files[name]:
                raise FileArchiveError("ARCHIVE_RESULT_CHANGED")
            return data

        return run_id, files, checked_content

    def finalize(self, task):
        tid = task["task_id"]
        snapshot = self.ledger.snapshot(tid)
        try:
            details = read_saved_result(self.store, task)["details"]
            if details.get("archive_error"):
                raise FileArchiveError("ARCHIVE_LOCAL_EVIDENCE_UNAVAILABLE")
            standard_id = snapshot["inputs"]["local_ref"]
            if not standard_id or not snapshot["inputs"]["files"]:
                raise FileArchiveError("ARCHIVE_INPUT_SNAPSHOT_NOT_REGISTERED")
            run_id, files, content = self.read_batch(task, standard_id, details)
        except ARCHIVE_ERRORS as error:
            for phase in ("inputs", "output"):
                self.ledger.record_error(tid, phase, error)
            return
        if snapshot["inputs"]["state"] == "NOT_STAGED":
            try:
                if any(channel + ".json" not in files for channel in CHANNELS):
                    raise FileArchiveError("ARCHIVE_CAPTURE_INCOMPLETE")
                captures = []
                for channel in sorted(CHANNELS):
                    name = channel + ".json"
                    data = content(name)
                    item = json.loads(data)
                    if item["channel"] != channel or item["complete"] is not True or item["errors"]:
                        raise FileArchiveError("ARCHIVE_CAPTURE_INCOMPLETE")
                    captures.append(ArchiveFile(channel, "channel_capture", name, JSON, data))
                self.ledger.stage(tid, "inputs", standard_id, captures)
            except ARCHIVE_ERRORS as error:
                self.ledger.record_error(tid, "inputs", error)
        if snapshot["output"]["state"] == "NOT_STAGED":
            try:
                self.ledger.stage(tid, "output", run_id, [
                    ArchiveFile(name, role, name, mime, content(name))
                    for name, (role, mime) in PRODUCTS.items()
                ])
            except ARCHIVE_ERRORS as error:
                self.ledger.record_error(tid, "output", error)
