"""Build the standalone Linux responder without downloading modules or running a container."""
import hashlib
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
BINARY = ROOT / "dist/maintenance/ops-maintenance"


def main():
    env = dict(os.environ, GOOS="linux", GOARCH="amd64", GOAMD64="v1",
               CGO_ENABLED="0", GOWORK="off", GOFLAGS="", GOPROXY="off", GOTOOLCHAIN="local")

    def go(*args):
        return subprocess.check_output(["go", *args], cwd=ROOT, text=True, env=env).strip()

    version = go("env", "GOVERSION")
    patch = version.removeprefix("go1.26.")
    if not patch.isdigit() or int(patch) < 12:
        raise RuntimeError("Use a patched Go 1.26 toolchain (1.26.12 or later in this series)")
    package = "github.com/srinnnn/ops-core/cmd/maintenance"
    deps = go("list", "-mod=readonly", "-deps", "-f",
              "{{if not .Standard}}{{.ImportPath}}{{end}}", "./cmd/maintenance")
    if deps != package:
        raise RuntimeError("The responder must use only the Go standard library")
    imports = go("list", "-mod=readonly", "-deps", "./cmd/maintenance").splitlines()
    if {"os/exec", "database/sql", "plugin"} & set(imports):
        raise RuntimeError("The responder cannot run commands, access SQL or load plugins")
    BINARY.parent.mkdir(exist_ok=True, parents=True)
    go("build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-o", str(BINARY),
       "./cmd/maintenance")
    print(version, "binary sha256", hashlib.sha256(BINARY.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
