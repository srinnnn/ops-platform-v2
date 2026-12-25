#!/bin/sh
set -eu

case "${OPS_P4_CONTAINER_PROFILE:-}" in
    enrolled-p4-reviews-shanghai-sit|af-hco-review-shanghai-sit)
        exec /opt/p4-python/bin/python3 -m p4.af_hco.sit_runtime
        ;;
esac

if [ -n "${OPS_P4_CONTAINER_PROFILE:-}" ] || [ "$#" -ne 2 ] || [ "$1" != "--config" ]; then
    echo "P4_LOCAL_CONFIG_REQUIRED" >&2
    exit 1
fi
exec /opt/p4-python/bin/python3 -m p4.cli --container --port 8080 "$@"
