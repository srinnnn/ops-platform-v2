#!/bin/sh
# Run as root in the build stage. Preserve the validated directory's manifest digest outside it.
set -eu
runtime=${1:?usage: install-runtime.sh /runtime expected-manifest-sha256 /new/venv}
expected=${2:?expected SHA256 of SHA256SUMS}
venv=${3:?new isolated venv destination}
test ! -e "$venv"
cd "$runtime"
printf '%s  %s\n' "$expected" SHA256SUMS | sha256sum -c -
inventory=$(mktemp)
trap 'rm -f "$inventory"' EXIT
LC_ALL=C sha256sum apk/*.apk wheels/*.whl > "$inventory"
cmp "$inventory" SHA256SUMS
apk --no-network --repositories-file /dev/null add "$PWD"/apk/*.apk
/usr/bin/python3 -c 'import sys, uno; assert sys.version_info[:2] == (3, 12); assert uno.getComponentContext()'
/usr/bin/python3 -m venv --without-pip "$venv"
pipwheel="$PWD/wheels/pip-26.3-py3-none-any.whl"
PYTHONPATH="$pipwheel" "$venv/bin/python" -m pip install --no-cache-dir --no-index --no-deps "$PWD"/wheels/*.whl
"$venv/bin/python" -m pip check
command -v soffice
