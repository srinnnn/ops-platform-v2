#!/bin/sh
# Run on Alpine v3.22 x86_64 with Python 3.12 and apk, from the repository root.
set -eu
out=${1:?usage: sh delivery/p1/prepare-runtime.sh /new/output-directory}
case "$out" in /*) ;; *) echo "Supply an absolute output directory" >&2; exit 2;; esac
test ! -e "$out" || { echo "Use a new output directory" >&2; exit 2; }
test "$(apk --print-arch)" = x86_64
case "$(cat /etc/alpine-release)" in 3.22.*) ;; *) exit 2;; esac
python3 -c 'import sys; assert sys.version_info[:2] == (3, 12)'
root=$(pwd)
test -f "$root/delivery/p1/file-runtime.lock"
mkdir -p "$out/apk" "$out/wheels"
python3 delivery/p1/fetch-apks.py delivery/p1/runtime.SHA256SUMS "$out/apk"
apk --no-network --repositories-file /dev/null verify "$out"/apk/*.apk
pipwheel=pip-26.3-py3-none-any.whl
p4_runtime=${P4_RUNTIME_DIR:-"$root/delivery/p4/runtime"}
cp "$p4_runtime/wheels/$pipwheel" "$out/wheels/"
(cd "$out" && grep "  wheels/$pipwheel$" "$root/delivery/p4/runtime/SHA256SUMS" | sha256sum -c -)
PIP_CONFIG_FILE=/dev/null PYTHONPATH="$out/wheels/$pipwheel" python3 -m pip --isolated download \
    --index-url https://pypi.org/simple --only-binary=:all: --no-deps --require-hashes --no-cache-dir \
    --disable-pip-version-check --timeout 30 --retries 2 \
    --dest "$out/wheels" -r "$root/delivery/p1/file-runtime.lock"
(cd "$out" && LC_ALL=C sha256sum apk/*.apk wheels/*.whl > SHA256SUMS)
cmp "$out/SHA256SUMS" "$root/delivery/p1/runtime.SHA256SUMS" || { echo "P1 runtime files differ from the pinned manifest." >&2; exit 1; }
sha256sum "$out/SHA256SUMS"
