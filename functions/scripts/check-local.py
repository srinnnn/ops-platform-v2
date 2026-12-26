"""Run the migrated Functions checks against isolated local fixtures."""

import argparse
import ast
import tarfile
import os
from pathlib import Path
from shutil import copytree, ignore_patterns
import subprocess
import sys
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]
P2 = ROOT / "p2-image" / "backend"
PORTAL_P2 = ROOT.parent / "frontend" / "modules" / "p2-image"

PUBLIC_P1_TESTS = (
    "p4/af_hco/daily/tests",
    "tests/test_p1_platform.py",
    "tests/test_p1_task_metrics.py",
    "tests/test_p1_excel.py",
)
PUBLIC_P4_TESTS = (
    "p4/af_hco/sort_preview/tests",
    "p4/af_hco/clearance/tests",
    "p4/af_hco/tests",
    "tests/test_offline_inputs.py",
    "p4/tests/test_core_service_files.py",
    "p4/tests/test_container_health.py",
    "p4/tests/test_collector_packaging.py",
    "p4/tests/test_core_task_workspace_transport.py",
    "p4/tests/test_runtime_base.py",
    "tests/test_shared_p3_preview.py",
)
LEGACY_SOURCE = "7cb5276b7ccb335e95204a676e12ec134943dd4c"
P2_TESTS = (
    "tests/test_delivery_assembly.py",
    "tests/test_brand_auth.py",
    "tests/test_delivery_security.py",
    "image_naming_ui/test_core_auth.py",
)


def run(cwd, args, *, search_path=()):
    # Keep the host runtime, never a project's inherited credentials or configuration.
    host = {"PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC",
            "TEMP", "TMP", "TMPDIR", "HOME", "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
            "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "LC_CTYPE", "TZ"}
    environment = {key: value for key, value in os.environ.items() if key.upper() in host}
    if search_path:
        environment["PYTHONPATH"] = os.pathsep.join(map(str, search_path))
    environment["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    subprocess.run([sys.executable, "-B", "-X", "utf8", *args],
                   cwd=cwd, env=environment, check=True)


def pytest(cwd, tests, *, search_path=()):
    with TemporaryDirectory(prefix="t") as directory:
        run(cwd, ("-m", "pytest", "-q", "-p", "no:cacheprovider",
                  "--basetemp", str(Path(directory) / "t"), *tests),
            search_path=search_path)


def verify_legacy_review():
    """Replay the original combination outside the public import path."""
    print(f"Historical data and review tests only: {LEGACY_SOURCE}", flush=True)
    with TemporaryDirectory(prefix="review-history-") as tmp:
        archive = Path(tmp) / "source.tar"
        subprocess.run(["git", "--no-replace-objects", "archive", "--format=tar",
                        "--output", str(archive), LEGACY_SOURCE + ":functions"],
                       cwd=ROOT.parent, check=True)
        legacy = Path(tmp) / "source"
        with tarfile.open(archive) as source:
            if any(not (member.isfile() or member.isdir()) for member in source):
                raise ValueError("Unexpected link or special file in the fixed review source")
            source.extractall(legacy, filter="data")
        # Read the exact suite from the pinned version without importing its runner.
        script = ast.parse((legacy / "scripts/check-local.py").read_bytes())
        assignments = {node.targets[0].id: node.value for node in script.body
                       if isinstance(node, ast.Assign) and len(node.targets) == 1
                       and isinstance(node.targets[0], ast.Name)}

        def pinned_tests(name, count, base):
            suite = ast.literal_eval(assignments[name])
            if (not isinstance(suite, tuple) or len(suite) != count or len(set(suite)) != count
                    or any(not (base / path).is_file() for path in suite)):
                raise ValueError(f"Incomplete historical suite: {name}")
            return suite

        daily = legacy / ast.literal_eval(assignments["P1"].right)
        workspace, = legacy.glob("p1_*_daily/tests/test_workspace.py")
        tests = pinned_tests("P1_TESTS", 4, daily)
        review = pinned_tests("P4_TESTS", 12, legacy)
        pytest(daily, tests, search_path=(daily / "src", legacy))
        pytest(legacy, (str(workspace.relative_to(legacy)),), search_path=(legacy,))
        # The frozen tree has exactly one embedded backend for this review suite.
        backend, = (path for path in legacy.glob("p4/tools/*/app/backend") if path.is_dir())
        pytest(legacy, review, search_path=(legacy, backend, daily / "src"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=("p1-p4", "p2", "p3"))
    suite = parser.parse_args().suite
    if suite == "p1-p4":
        print("Current P1 shared data services", flush=True)
        pytest(ROOT, PUBLIC_P1_TESTS, search_path=(ROOT,))
        print("Current standalone and shared listener checks", flush=True)
        pytest(ROOT, PUBLIC_P4_TESTS, search_path=(ROOT,))
        verify_legacy_review()
    elif suite == "p2":
        # The inherited P2 tests serve generated assets and create loopback-only accounts.
        # Keep the assembly, test databases and generated files outside the checkout.
        with TemporaryDirectory(prefix="functions-p2-test-") as temporary:
            backend = Path(temporary) / "backend"
            copytree(P2, backend, ignore=ignore_patterns(
                "dist", "data", "__pycache__", ".pytest_cache", ".env*", "*.sqlite*", "*.db",
            ))
            run(backend, ("deployment/assemble_frontend.py", "--frontend", str(PORTAL_P2)))
            pytest(backend, P2_TESTS)
    else:
        run(ROOT, ("-m", "unittest", "discover", "-s", "p3/tests", "-v"))


if __name__ == "__main__":
    main()
