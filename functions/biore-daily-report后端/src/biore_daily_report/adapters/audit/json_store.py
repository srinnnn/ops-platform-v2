"""Atomic state persistence, including transient Windows file sharing conflicts."""

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

_WRITE_LOCK = threading.RLock()


def write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    # Service locks still own read/modify/write transactions. This lock protects I/O only.
    content = json.dumps(payload, ensure_ascii=False, indent=2)
    path.parent.mkdir(parents=True, exist_ok=True)
    with _WRITE_LOCK:
        descriptor, name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
        temporary = Path(name)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            for attempt in range(12):
                try:
                    temporary.replace(path)
                    return
                except PermissionError:
                    if attempt == 11:
                        raise
                    time.sleep(min(0.05 * 2**attempt, 0.5))
        finally:
            temporary.unlink(missing_ok=True)
