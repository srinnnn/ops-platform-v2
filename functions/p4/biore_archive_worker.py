"""Resume accepted Biore archive handoffs from the P4 task database."""
import logging
from contextlib import asynccontextmanager
from threading import Event, Thread
from time import time

from fastapi.concurrency import run_in_threadpool

from .core_files import ServiceFileArchive
from .file_archive import PHASES, TaskFileArchive


log = logging.getLogger(__name__)


def _retryable(code):
    if code in (None, "FILE_REQUEST_UNCONFIRMED", "FILE_RECEIPT_UNCOMMITTED", "FILE_HTTP_429"):
        return True
    return code.startswith("FILE_HTTP_5")


def resume_paused_archive(store, task_id):
    with store.lock, store.db as db:
        updated = db.execute(
            """UPDATE biore_archive_jobs SET attempts=0, next_attempt_at=0
               WHERE task_id=? AND next_attempt_at IS NULL""", (task_id,),
        )
    return updated.rowcount == 1


class BioreArchiveWorker:
    def __init__(self, store, transport):
        self.store = store
        self.ledger = TaskFileArchive(store)
        self.files = ServiceFileArchive(transport)

    def run_next(self, now):
        with self.store.lock:
            job = self.store.db.execute(
                """SELECT task_id, attempts FROM biore_archive_jobs WHERE next_attempt_at <= ?
                   ORDER BY next_attempt_at, task_id LIMIT 1""", (now,),
            ).fetchone()
        if job is None:
            return False
        task_id, attempts = job
        try:
            task = self.store.get(task_id)
        except KeyError:
            task = None
        archive = self.ledger.snapshot(task_id)
        valid = (task and task["tool"] == "biore" and task["state"] in ("COMPLETED", "UNKNOWN")
                 and (task.get("local_result") or task.get("input_manifest_ref") and task.get("result_sha256")) and archive
                 and all(archive[phase]["state"] != "NOT_STAGED" for phase in PHASES))
        if valid and archive["state"] != "VERIFIED":
            archive = self.ledger.transfer(task, self.files)
        with self.store.lock, self.store.db as db:
            if valid and archive["state"] == "VERIFIED":
                db.execute("DELETE FROM biore_archive_jobs WHERE task_id=?", (task_id,))
            else:
                next_attempt = None
                if valid and all(_retryable(archive[phase]["error"]) for phase in PHASES):
                    next_attempt = max(time(), now) + min(300, 5 * 2 ** min(attempts, 6))
                db.execute(
                    """UPDATE biore_archive_jobs SET attempts=attempts+1, next_attempt_at=?
                       WHERE task_id=? AND attempts=?""", (next_attempt, task_id, attempts),
                )
        return True

    @asynccontextmanager
    async def lifespan(self, app):
        stop = Event()

        def process_jobs():
            while not stop.is_set():
                try:
                    if self.run_next(time()):
                        continue
                except Exception as error:
                    log.error("Biore archive worker failed (%s)", type(error).__name__)
                stop.wait(1)

        thread = Thread(target=process_jobs, name="biore-archive-worker")
        thread.start()
        try:
            yield
        finally:
            stop.set()
            await run_in_threadpool(thread.join)
