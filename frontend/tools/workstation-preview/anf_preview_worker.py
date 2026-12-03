"""Run the real ANF worker against the repository's synthetic Core transport only."""
import base64
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from p1_anf_daily.tests.test_workspace import CoreFixture, client, sample


def main():
    if sys.argv[1] == "sample":
        manifest, files = sample("ANF")
        return {"manifest": manifest, "files": {slot: base64.b64encode(content).decode("ascii")
                for slot, (_, content) in files.items()}}

    _, mode, sample_path, employee, key = sys.argv
    if mode != "run":
        raise ValueError("Unknown preview command")
    data = json.loads(Path(sample_path).read_text(encoding="utf-8"))
    files = {slot: (f"ANF-{slot}.xlsx", base64.b64decode(content, validate=True))
             for slot, content in data["files"].items()}
    core = CoreFixture()
    with TemporaryDirectory() as root, client(Path(root), core, employee=employee) as app:
        created = app.post("/api/daily-reports", data={"manifest": json.dumps(data["manifest"])},
                           files=files, headers={"Idempotency-Key": key})
        created.raise_for_status()
        row = created.json()
        if row["state"] != "COMPLETED" or row["archive_status"] != "ARCHIVED":
            raise ValueError("Fixture report did not complete")
        route = "/api/daily-reports/" + row["task_id"] + "/result"
        grant = app.post(route + "/access-authorizations")
        grant.raise_for_status()
        result = app.get(route, params={"authorization_id": grant.json()["authorization_id"]})
        result.raise_for_status()
        if result.content != row["report_text"].encode("utf-8"):
            raise ValueError("Archived report content differs")
        summary = core.tasks[("store-anf", row["task_id"])]["summary"]
        for name in ("executionFinishedAt", "deliveryFinishedAt"):
            row[name] = summary.get(name)
        return row


if __name__ == "__main__":
    print(json.dumps(main(), ensure_ascii=True))
