#!/bin/sh
set -eu

if [ "$#" -eq 0 ]; then
    case "${OPS_P4_CONTAINER_PROFILE:-}" in
        '')
            echo "P4_CONTAINER_PROFILE_OR_MOUNTED_CONFIG_REQUIRED" >&2
            exit 1
            ;;
        biore-web-shanghai-sit)
            if [ "${ENV_ORIGIN:-}" != sit ]; then
                echo "P4_SHANGHAI_SIT_PROFILE_ENV_MISMATCH" >&2
                exit 1
            fi
            set -- --config /etc/ops-p4/biore-web-shanghai-sit.json
            ;;
        af-hco-review-shanghai-sit)
            if [ "${ENV_ORIGIN:-}" != sit ]; then
                echo "P4_SHANGHAI_SIT_PROFILE_ENV_MISMATCH" >&2
                exit 1
            fi
            set -- --af-hco-review-from-env
            ;;
        enrolled-p4-reviews-shanghai-sit)
            if [ "${ENV_ORIGIN:-}" != sit ]; then
                echo "P4_SHANGHAI_SIT_PROFILE_ENV_MISMATCH" >&2
                exit 1
            fi
            set -- --enrolled-reviews-from-env
            ;;
        first-pilots-shanghai-sit)
            if [ "${ENV_ORIGIN:-}" != sit ]; then
                echo "P4_SHANGHAI_SIT_PROFILE_ENV_MISMATCH" >&2
                exit 1
            fi
            set -- --first-pilots-from-env
            ;;
        *)
            echo "P4_CONTAINER_PROFILE_UNKNOWN" >&2
            exit 1
            ;;
    esac
fi

exec /opt/p4-python/bin/python3 -m functions_listener --container --port 8080 "$@"
