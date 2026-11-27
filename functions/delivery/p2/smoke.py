"""Validate the P2 delivery launcher in an isolated, networkless image build."""
import json
import os
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


def main():
    assert sys.version_info[:2] == (3, 13) and os.getuid() == 10001
    command = [sys.executable, "/app/run.py"]
    missing = subprocess.run(command, capture_output=True, text=True, timeout=5)
    if missing.returncode != 1 or "P2_CORE_ORIGIN is required" not in missing.stderr:
        raise RuntimeError("P2 must reject startup without Core")
    with TemporaryDirectory(prefix="p2-image-smoke-") as data:
        env = dict(os.environ, DAM_DATA_DIR=data, P2_CORE_ORIGIN="http://127.0.0.1:9",
                   DAM_PUBLIC_ORIGIN="https://portal.example.invalid", P2_CORE_BRAND_CODE="FIXTURE",
                   P2_CORE_BRAND_ID="fixture-p2", P2_CORE_APPLICATION_ID="fixture-app",
                   P2_CORE_READ_ACTION="view")
        child = subprocess.Popen(command, env=env)
        http = build_opener(ProxyHandler({}))
        try:
            deadline = monotonic() + 15
            while monotonic() < deadline:
                if child.poll() is not None:
                    raise RuntimeError(f"P2 launcher exited during startup ({child.returncode})")
                try:
                    with http.open("http://127.0.0.1:8766/healthz", timeout=1) as response:
                        if json.load(response) != {"ok": True}:
                            raise RuntimeError("Unexpected P2 health response")
                    break
                except URLError:
                    sleep(0.25)
            else:
                raise RuntimeError("Timed out waiting for P2 health")
        finally:
            if child.poll() is None:
                child.send_signal(signal.SIGINT)
                if child.wait(timeout=8) != 0:
                    raise RuntimeError("P2 did not shut down cleanly")
    print("P2 launch, health and graceful shutdown passed")


if __name__ == "__main__":
    main()
