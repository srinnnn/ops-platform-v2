#!/bin/sh
set -eu

if [ "${OPS_P4_CONTAINER_PROFILE:-}" = "columbia-review-shanghai-sit" ] && [ "$#" -eq 0 ]; then
    exec /opt/p4-python/bin/python3 -m p4.columbia.sit_runtime
fi

if [ -n "${OPS_P4_CONTAINER_PROFILE:-}" ] || [ "$#" -ne 2 ] || [ "$1" != "--config" ]; then
    echo "P4_LOCAL_CONFIG_REQUIRED" >&2
    exit 1
fi
exec /opt/p4-python/bin/python3 -m p4.cli --container --port 8080 "$@"
