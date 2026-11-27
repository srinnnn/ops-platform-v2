"""Start the real Functions listeners in the isolated system-acceptance network."""

from __future__ import annotations

from contextlib import ExitStack
import json
import os
from pathlib import Path
import signal
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import sleep
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener


APP = Path("/app")
CA_BUNDLE = Path("/run/ops-integration/ca.pem")
CORE_ORIGIN = "http://127.0.0.1:8000"
PUBLIC_ORIGIN = "https://localhost:18443"
BIORE_BRAND = "f394db42f21dc0b14546113c6bad3224"
P2_SCOPE = {
    "P2_CORE_BRAND_CODE": "FIXTURE",
    "P2_CORE_BRAND_ID": "p2-local-fixture-brand",
    "P2_CORE_APPLICATION_ID": "p2-local-fixture-app",
    "P2_CORE_READ_ACTION": "view",
    "P2_CORE_POST_ACTION": "workbench.post",
}
WORKLOADS = (
    "OPS_BUSINESS_CORE_WORKLOAD_SECRET",
    "OPS_P1_BIORE_WORKSPACE_SECRET",
    "OPS_P4_BIORE_WORKSPACE_SECRET",
)


def health() -> None:
    client = build_opener(ProxyHandler({}))
    scopes = (
        ("http://127.0.0.1:8080/api/health", "service", "p4"),
        ("http://127.0.0.1:8080/api/p3/v1/health", "authorization_configured", True),
        ("http://127.0.0.1:8002/api/health", "mode", "core_daily_workspace"),
        ("http://127.0.0.1:8766/healthz", "ok", True),
    )
    for url, key, expected in scopes:
        try:
            with client.open(url, timeout=0.5) as response:
                if response.status != 200 or json.load(response).get(key) != expected:
                    raise SystemExit("Functions application is not ready")
        except (URLError, TimeoutError, ValueError) as exc:
            raise SystemExit("Functions application is not ready") from exc


def validate_configuration() -> dict[str, str]:
    expected = {
        "OPS_INTEGRATION_CORE_ORIGIN": CORE_ORIGIN,
        "OPS_INTEGRATION_PUBLIC_ORIGIN": PUBLIC_ORIGIN,
        "OPS_INTEGRATION_BIORE_BRAND_ID": BIORE_BRAND,
        **P2_SCOPE,
    }
    for name, value in expected.items():
        if os.environ.get(name) != value:
            raise SystemExit(f"Unsupported Functions integration setting {name}")
    workloads = {name: os.environ.get(name, "") for name in WORKLOADS}
    if (len(set(workloads.values())) != len(WORKLOADS) or not all(workloads.values())):
        raise SystemExit("Distinct synthetic workload credentials are required")
    try:
        ssl.create_default_context(cafile=str(CA_BUNDLE))
    except (OSError, ValueError) as exc:
        raise SystemExit("Functions integration CA is unavailable") from exc
    return workloads


def base_environment() -> dict[str, str]:
    return {
        "PATH": os.defpath + ":/usr/local/bin",
        "LANG": "C.UTF-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONUNBUFFERED": "1",
        "SSL_CERT_FILE": str(CA_BUNDLE),
    }


def shared_command(work: Path, workloads: dict[str, str]):
    profile = work / "functions.json"
    profile.write_text(json.dumps({
        "mode": "biore_web",
        "public_origin": PUBLIC_ORIGIN,
        "biore_archive_core_origin": PUBLIC_ORIGIN,
        "daily_report": {
            "brand_id": BIORE_BRAND,
            "application_id": "p1-biore-daily-report",
            "core_origin": CORE_ORIGIN,
            "config_root": str(APP / "biore/config"),
        },
    }), encoding="utf-8")
    env = {
        **base_environment(), **workloads,
        "OPS_FUNCTIONS_P3_PREVIEW": "1",
        "OPS_P3_CORE_ORIGIN": CORE_ORIGIN,
        "OPS_P3_PUBLIC_ORIGIN": PUBLIC_ORIGIN,
    }
    command = ["/opt/functions-python/bin/python", "-m", "functions_listener", "--port", "8080",
               "--config", str(profile)]
    return command, env


def p2_command(work: Path):
    root = APP / "p2"
    env = {
        **base_environment(), **P2_SCOPE,
        "PYTHONPATH": str(root),
        "P2_CORE_ORIGIN": CORE_ORIGIN,
        "DAM_PUBLIC_ORIGIN": PUBLIC_ORIGIN,
        "DAM_DATA_DIR": str(work / "p2-data"),
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "OMP_NUM_THREADS": "2",
        "OPENBLAS_NUM_THREADS": "2",
    }
    python = "/opt/p2-python/bin/python"
    subprocess.run([python, str(APP / "delivery/integration/seed_p2.py")], cwd=root, env=env, check=True)
    return [python, str(root / "image_naming_ui/server.py"), "--host", "127.0.0.1", "--port", "8766"], env


def stop_process(child: subprocess.Popen) -> None:
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def serve() -> None:
    workloads = validate_configuration()
    stopping = False

    def request_stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    with ExitStack() as cleanup:
        work = Path(cleanup.enter_context(TemporaryDirectory(prefix="ops-functions-integration-")))
        shared_args, shared_env = shared_command(work, workloads)
        p2_args, p2_env = p2_command(work)
        children = {}
        for name, command, env in (("shared", shared_args, shared_env), ("p2", p2_args, p2_env)):
            if stopping:
                return
            child = subprocess.Popen(command, cwd=APP, env=env)
            cleanup.callback(stop_process, child)
            children[name] = child
        while not stopping:
            for name, child in children.items():
                code = child.poll()
                if code is not None:
                    raise SystemExit(f"Functions integration child {name} exited ({code})")
            sleep(0.2)


if __name__ == "__main__":
    if sys.argv[1:] == ["--health"]:
        health()
    elif len(sys.argv) == 1:
        serve()
    else:
        raise SystemExit("Usage: run.py [--health]")
