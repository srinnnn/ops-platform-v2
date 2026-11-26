"""Start a P4 pilot component with an approved V24 Windows Python runtime."""

import argparse
import json
from pathlib import Path
import runpy
import struct
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, help="Root of the approved V24 runtime")
    parser.add_argument("component", choices=("check", "worker", "portable", "bape-sidecar"))
    parser.add_argument("arguments", nargs=argparse.REMAINDER, help="Arguments for the selected component")
    args = parser.parse_args()
    package = Path(__file__).resolve().parent
    release = (args.runtime or package / "v24-runtime").absolute()
    if (
        sys.platform != "win32" or sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 12)
        or struct.calcsize("P") != 8
        or not (sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode)
        or Path(sys.executable).resolve() != release / "runtime/python/python.exe"
    ):
        parser.error("use the approved V24 Windows x64 Python with -I -S -B")
    sys.path.insert(0, str(package))
    from p4.bape_release import verify_release

    runtime = verify_release(release, runtime_only=True)
    sys.path[:0] = [str(package / "vendor"), str(release / "vendor")]
    if args.component == "check":
        if args.arguments:
            parser.error("check does not accept component arguments")
        from p4 import bape_sidecar, pilot_worker, portable_review
        from p4.web_device_worker import VERSION
        import certifi
        import uvicorn

        if not (callable(pilot_worker.main) and callable(portable_review.main) and callable(bape_sidecar.main) and callable(uvicorn.run)
                and Path(certifi.where()).is_file()):
            raise RuntimeError("P4_DESKTOP_RUNTIME_INCOMPATIBLE")
        print(json.dumps({"status": "ready", "runtime_version": VERSION, "v24_channel": runtime.channel}))
        return

    module = {"worker": "p4.pilot_worker", "portable": "p4.portable_review",
              "bape-sidecar": "p4.bape_sidecar"}[args.component]
    sys.argv = [module, *args.arguments]
    runpy.run_module(module, run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
