#!/bin/sh
set -eu

if [ -n "${OPS_P4_CONTAINER_PROFILE:-}" ] || [ "$#" -ne 2 ] || [ "$1" != "--config" ]; then
    echo "P4_LOCAL_CONFIG_REQUIRED" >&2
    exit 1
fi
exec /opt/p4-python/bin/python3 -m p4.cli --container --port 8080 "$@"
