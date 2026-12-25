"""Read-only metrics for a scoped P1 task ledger."""

import os
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone

from typing import Protocol

from fastapi import FastAPI, HTTPException, Request

TASK_METRICS_PATH = "/api/p1/v1/task-metrics/summary"
SHANGHAI = timezone(timedelta(hours=8))
KNOWN_STATES = {"awaiting_dictionary", "queued", "running", "awaiting_login", "succeeded", "failed", "cancelled"}


class SnapshotSource(Protocol):
    def metrics_snapshot(self) -> tuple[datetime, dict, set[str]]: ...


def install_task_metrics(
    app: FastAPI, manager: SnapshotSource, brand_id: str, application_id: str
) -> None:
    token = os.environ.get("P1_TASK_METRICS_READ_TOKEN", "")
    complete = os.environ.get("P1_TASK_METRICS_LEDGER_CONFIRMED") == "1"
    retries_confirmed = os.environ.get("P1_TASK_METRICS_RETRY_ID_CONFIRMED") == "1"

    @app.get(TASK_METRICS_PATH)
    def task_metrics(request: Request) -> dict:
        if not token:
            raise HTTPException(503, "TASK_METRICS_NOT_CONFIGURED")
        credentials = request.headers.getlist("authorization")
        if len(credentials) != 1 or not secrets.compare_digest(
            credentials[0].encode("utf-8"), f"Bearer {token}".encode("utf-8")
        ):
            raise HTTPException(401, "TASK_METRICS_AUTH_REQUIRED", {"WWW-Authenticate": "Bearer"})
        query = request.query_params
        if set(query) != {"brand_id", "application_id"} or len(query.multi_items()) != 2:
            raise HTTPException(422, "INVALID_TASK_METRICS_QUERY")
        if (query["brand_id"], query["application_id"]) != (brand_id, application_id):
            raise HTTPException(404, "RESOURCE_NOT_FOUND")
        try:
            as_of, records, active = manager.metrics_snapshot()
        except (sqlite3.Error, ValueError):
            raise HTTPException(503, "TASK_METRICS_SOURCE_UNAVAILABLE") from None

        as_of = as_of.astimezone(SHANGHAI)
        start = as_of.replace(hour=0, minute=0, second=0, microsecond=0)
        end = start + timedelta(days=1)
        created = queued = 0
        running = False
        created_known = complete and retries_confirmed
        running_known = queued_known = complete
        for job_id, record in records.items():
            if not isinstance(record, dict) or record.get("job_id") != job_id:
                created_known = running_known = queued_known = False
                continue
            if record.get("batch_id") is not None:
                continue
            try:
                created_at = datetime.fromisoformat(record["created_at"])
                if created_at.utcoffset() is None or created_at > as_of:
                    raise ValueError
            except (KeyError, TypeError, ValueError):
                created_known = False
            else:
                created += start <= created_at < end
            state = record.get("state")
            queued += state == "queued"
            if state == "running":
                if job_id in active and record.get("started_at") and record.get("finished_at") is None:
                    running = True
                else:
                    running_known = False
            elif state in ("collecting", "validating"):
                running_known = False
            elif not isinstance(state, str) or state not in KNOWN_STATES:
                running_known = queued_known = False

        metrics = {
            "created_task_count": created if created_known else None,
            "running_application_count": int(running) if running_known else None,
            "queued_task_count": queued if queued_known else None,
        }
        return {
            "as_of": as_of.isoformat(),
            "date": as_of.date().isoformat(),
            "timezone": "Asia/Shanghai",
            "window_start": start.isoformat(),
            "window_end": end.isoformat(),
            "brand_id": brand_id,
            "application_id": application_id,
            **metrics,
            "coverage": {
                "source": "P1",
                "brand_id": brand_id,
                "application_id": application_id,
                "platform_wide": False,
                "metrics": {
                    name: "UNAVAILABLE" if value is None else "AVAILABLE"
                    for name, value in metrics.items()
                },
            },
        }
