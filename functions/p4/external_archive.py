"""Task-scoped archive reader for files saved by the browser tools."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat

from .archive_sources import ARCHIVE_ERRORS, read_saved_result
from .core_files import FileArchiveError
from .file_archive import ArchiveFile, MAX_FILE_BYTES, TaskFileArchive


JSON = "application/json"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
XLS = "application/vnd.ms-excel"
CHINESE_RUN = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}_[\w -]+_[a-f0-9]{8}")
COLUMBIA_INPUTS = {
    "direct": {"brand", "second", "platform", "master"},
    "legacy": {"brand", "platform"},
    "membership": {"brand", "platform", "master"},
    "web": {"brand"},
    "coupon": {"brand"},
    "fixed-price": {"brand", "platform"},
}
COLUMBIA_NAMES = {"brand": "原表", "second": "原表2", "platform": "后台", "master": "商品大表"}
RAPIDO_NAMES = {"price": "调价", "backend": "后台", "original": "原始", "listing": "上架",
                "commission": "分销", "follow": "跟随"}


def safe_read(root, *parts):
    for part in parts:
        if not isinstance(part, str) or not part or part[-1] in " ." or re.search(r'[\\/:*?"<>|\x00-\x1f]', part):
            raise FileArchiveError("ARCHIVE_PATH_UNAPPROVED")
    path = root.joinpath(*parts)
    if os.name == "nt" and len(str(path)) >= 240:
        name = str(path)
        prefix = "\\\\?\\UNC\\" if name.startswith("\\\\") else "\\\\?\\"
        path = Path(prefix + (name[2:] if name.startswith("\\\\") else name))
    for item in [path, *path.parents]:
        try:
            attrs = item.lstat()
        except FileNotFoundError as error:
            raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING") from error
        if stat.S_ISLNK(attrs.st_mode) or getattr(attrs, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise FileArchiveError("ARCHIVE_PATH_UNAPPROVED")
    if not path.is_file():
        raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")
    with path.open("rb") as stream:
        content = stream.read(MAX_FILE_BYTES + 1)
    if len(content) > MAX_FILE_BYTES:
        raise FileArchiveError("FILE_SIZE_LIMIT")
    return content


class BrowserFileArchive:
    def __init__(self, store, root):
        self.store = store
        self.ledger = TaskFileArchive(store)
        self.root = Path(root)
        if not self.root.is_absolute() or ".." in self.root.parts:
            raise FileArchiveError("ARCHIVE_ROOT_CONFIGURATION_INVALID")

    def manifest(self, task, run_id):
        if not isinstance(run_id, str) or len(run_id) > 159 or not CHINESE_RUN.fullmatch(run_id):
            raise FileArchiveError("INVALID_LOCAL_ARCHIVE_ID")
        manifest = json.loads(safe_read(self.root, run_id, "任务信息.json"))
        binding = manifest.get("p4_binding") or {}
        if manifest["task_id"] != run_id or any(binding.get(key) != task[key]
                                                for key in ("task_id", "tool", "standard_sha256")):
            raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
        return manifest

    def inputs(self, task, run_id, manifest):
        flow = manifest["browser_module"]
        entries = manifest["inputs"]
        roles = {item["role"] for item in entries}
        if len(roles) != len(entries):
            raise FileArchiveError("ARCHIVE_DUPLICATE_FILE_ROLE")
        if task["tool"] == "columbia":
            valid = roles == COLUMBIA_INPUTS.get(flow)
            names, standard = COLUMBIA_NAMES, "brand"
        else:
            optional = {"original"} if flow == "price" else {"listing", "commission", "follow"}
            valid = flow in ("price", "post") and {"price", "backend"} <= roles <= {"price", "backend"} | optional
            names, standard = RAPIDO_NAMES, "price"
        if not valid:
            raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")
        artifacts = []
        for item in entries:
            role = item["role"]
            extension = ".xls" if item["snapshot"].endswith(".xls") else ".xlsx"
            if item["snapshot"] != names[role] + "_原始快照" + extension:
                raise FileArchiveError("ARCHIVE_PATH_UNAPPROVED")
            content = safe_read(self.root, run_id, item["snapshot"])
            expected = task["standard_sha256"] if role == standard else item["sha256"]
            if len(content) != item["size"] or sha256(content).hexdigest() != expected or expected != item["sha256"]:
                raise FileArchiveError("ARCHIVE_SOURCE_CHANGED")
            artifacts.append(ArchiveFile(role, role, item["filename"], XLSX if extension == ".xlsx" else XLS, content))
        return artifacts

    def prepare(self, task, run_id):
        tid = task["task_id"]
        try:
            manifest = self.manifest(task, run_id)
            self.ledger.begin(tid, run_id)
            self.ledger.stage(tid, "inputs", run_id, self.inputs(task, run_id, manifest), seal=False)
        except ARCHIVE_ERRORS as error:
            self.ledger.record_error(tid, "inputs", error)

    def finish_inputs(self, task, run_id, manifest, details):
        tid = task["task_id"]
        phase = self.ledger.snapshot(tid)["inputs"]
        if phase["state"] != "NOT_STAGED":
            return
        if not phase["files"]:
            raise FileArchiveError("ARCHIVE_INPUT_SNAPSHOT_NOT_REGISTERED")
        sources = self.inputs(task, run_id, manifest)
        if {item.object_id for item in sources} != {item["object_id"] for item in phase["files"]}:
            raise FileArchiveError("ARCHIVE_SOURCE_CHANGED")
        if task["tool"] == "columbia" and manifest["browser_module"] in ("web", "coupon"):
            capture = self.result_file(run_id, "网页原始记录.json", details)
            if json.loads(capture).get("collection_complete") is not True:
                raise FileArchiveError("ARCHIVE_CAPTURE_INCOMPLETE")
            sources.append(ArchiveFile("page_capture", "page_capture", "网页原始记录.json", JSON, capture))
        self.ledger.stage(tid, "inputs", run_id, sources)

    def finish_outputs(self, task, run_id, details):
        tid = task["task_id"]
        if self.ledger.snapshot(tid)["output"]["state"] != "NOT_STAGED":
            return
        result = self.result_file(run_id, "完整结果.json", details)
        log = self.result_file(run_id, "复核日志.jsonl", details)
        if not log:
            raise FileArchiveError("ARCHIVE_REQUIRED_FILES_MISSING")
        files = [
            ArchiveFile("review_result", "review_result", "完整结果.json", JSON, result),
            ArchiveFile("review_log", "review_log", "复核日志.jsonl", "application/x-ndjson", log),
        ]
        self.ledger.stage(tid, "output", run_id, files)

    def result_file(self, run_id, name, details):
        content = safe_read(self.root, run_id, name)
        if sha256(content).hexdigest() != details.get("archive_hashes", {}).get(name):
            raise FileArchiveError("ARCHIVE_RESULT_CHANGED")
        return content

    def finalize(self, task):
        tid = task["task_id"]
        try:
            details = read_saved_result(self.store, task)["details"]
            run_id = details["local_run_id"]
            if self.ledger.snapshot(tid)["inputs"]["local_ref"] != run_id:
                raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
            manifest = self.manifest(task, run_id)
        except ARCHIVE_ERRORS as error:
            for phase in ("inputs", "output"):
                self.ledger.record_error(tid, phase, error)
            return
        for phase, stage in (("inputs", lambda: self.finish_inputs(task, run_id, manifest, details)),
                             ("output", lambda: self.finish_outputs(task, run_id, details))):
            try:
                stage()
            except ARCHIVE_ERRORS as error:
                self.ledger.record_error(tid, phase, error)
