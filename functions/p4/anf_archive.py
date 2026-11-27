"""ANF and HCO task archive adapter for the existing activity review."""
from .archive_sources import HttpFileArchive, checked_id
from .core_files import FileArchiveError


class AnfArchive(HttpFileArchive):
    allow_empty_inputs = False

    def __init__(self, store, local, files, settings):
        super().__init__(store, local, files, settings["local_standard_id"])
        self.scope = settings["archive_scope"]
        self.request = settings["request"]

    def validate_scope(self, task):
        if (self.scope.get("brand") not in ("ANF", "HCO")
                or self.scope.get("brand") != self.request.get("brand", "ANF")
                or any(self.scope.get(key) != task[key] for key in ("brand_id", "shop_id", "application_id"))):
            raise FileArchiveError("ARCHIVE_BRAND_SCOPE_MISMATCH")

    def prepare(self, task, ensure_lease=lambda: None):
        self.validate_scope(task)
        super().prepare(task, ensure_lease)

    def inputs(self, task, ensure_lease):
        path = f"/api/p4-archive/workbooks/{self.local_ref}"
        manifest = self.read_manifest(path)
        files = manifest["files"]
        if (manifest["workbook_id"] != self.local_ref or len(files) != 1
                or files[0]["sha256"] != task["standard_sha256"]):
            raise FileArchiveError("ARCHIVE_STANDARD_MISMATCH")
        return self.download_files(path, files, ensure_lease)

    def outputs(self, task, details):
        self.validate_scope(task)
        run_id = checked_id(details["review_id"])
        request = details["request"]
        activity = self.request["activity_id"]
        if (request["workbook_id"], details["brand"], request["activity_id"], details["file_sha256"]) != (
            self.local_ref, self.scope["brand"], activity, task["standard_sha256"],
        ):
            raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
        path = f"/api/p4-archive/runs/{run_id}"
        params = {"workbook_id": self.local_ref, "brand": self.scope["brand"], "activity_id": activity,
                  "standard_sha256": task["standard_sha256"]}
        manifest = self.read_manifest(path, params=params)
        if manifest["review_id"] != run_id:
            raise FileArchiveError("ARCHIVE_RESULT_BINDING_MISMATCH")
        return run_id, self.download_files(path, manifest["files"], params=params)
