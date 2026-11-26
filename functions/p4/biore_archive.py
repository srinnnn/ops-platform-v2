"""Archive the existing Biore plan and its task-scoped audit package."""
from .archive_sources import HttpFileArchive, checked_id
from .core_files import FileArchiveError, read_bytes
from .file_archive import ArchiveFile, MAX_FILE_BYTES


class BioreArchive(HttpFileArchive):
    allow_empty_inputs = True

    def __init__(self, store, local, files, plan_id):
        super().__init__(store, local, files, plan_id)
        self.plan_path = f"/api/v1/p4-standards/{self.local_ref}"

    def inputs(self, task, ensure_lease):
        path = self.plan_path + "/source-files"
        data = self.read_manifest(path)
        if (data["local_standard_id"], data["standard_sha256"]) != (self.local_ref, task["standard_sha256"]):
            raise FileArchiveError("ARCHIVE_STANDARD_MISMATCH")
        return self.download_files(path, [
            {**item, "sha256": item["id"], "role": "frozen_plan_source"} for item in data["files"]
        ], ensure_lease)

    def outputs(self, task, details):
        run = details["run"]
        if run["plan_id"] != self.local_ref or run.get("finalization", {}).get("stage") != "complete":
            raise FileArchiveError("ARCHIVE_LOCAL_RUN_NOT_FINAL")
        run_id = checked_id(run["id"])
        with self.local.stream("GET", f"{self.plan_path}/runs/{run_id}/evidence-package") as response:
            content = read_bytes(response, MAX_FILE_BYTES)
        return run_id, [ArchiveFile(run_id, "audit_package", f"biore-evidence-{run_id}.zip", "application/zip", content)]
