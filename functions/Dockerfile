ARG BASE_IMAGE
FROM node:24-alpine3.22@sha256:8106d433c31d51dfd2fcce29763020619e334dd8c5b34a2f0a357c6656d1ca97 AS review-node
ARG BASE_IMAGE
FROM ${BASE_IMAGE} AS inputs
ARG BASE_IMAGE

USER root
RUN case "$BASE_IMAGE" in \
      *@sha256:1c609a6aef501553804ae2c2f84e91f82025839b49faeb820314cbd327c85b73) ;; \
      *) echo "Functions base image digest does not match the approved input" >&2; exit 1 ;; \
    esac
COPY --from=p4_runtime /apk/*.apk /tmp/p4-runtime/apk/
COPY --from=p4_runtime /wheels/*.whl /tmp/p4-runtime/wheels/
COPY delivery/p4/runtime/SHA256SUMS /tmp/p4-runtime/SHA256SUMS
RUN cd /tmp/p4-runtime \
    && LC_ALL=C sha256sum apk/*.apk wheels/*.whl > /tmp/p4-runtime.actual \
    && cmp /tmp/p4-runtime.actual SHA256SUMS \
    && apk --no-network --repositories-file /dev/null verify apk/*.apk

FROM ${BASE_IMAGE} AS runtime
USER root
COPY --from=inputs /tmp/p4-runtime/apk/ /tmp/p4-apk/
RUN --network=none apk --no-network --repositories-file /dev/null add /tmp/p4-apk/*.apk \
    && rm -r /tmp/p4-apk

FROM runtime AS dependencies
COPY --from=inputs /tmp/p4-runtime/wheels/ /tmp/p4-wheels/
RUN --network=none set -eu; \
    python3 -m venv --without-pip /opt/p4-python; \
    cd /tmp/p4-wheels; \
    PYTHONPATH=/tmp/p4-wheels/pip-26.3-py3-none-any.whl \
        /opt/p4-python/bin/python3 -m pip install --no-cache-dir --no-index --no-deps --ignore-installed ./*.whl; \
    /opt/p4-python/bin/python3 -m pip check; \
    /opt/p4-python/bin/python3 -c 'import pydantic_core, python_multipart'

FROM runtime AS p4-runtime
ARG SOURCE_REVISION
LABEL org.opencontainers.image.title="ops-p4" org.opencontainers.image.revision="${SOURCE_REVISION}"

USER root
WORKDIR /app
COPY --from=dependencies /opt/p4-python/ /opt/p4-python/
COPY --from=review-node /usr/local/bin/node /opt/review-node/bin/node
COPY --from=review-node /usr/lib/libstdc++.so.6* /usr/lib/libgcc_s.so.1 /opt/review-node/lib/
COPY p4/*.py /app/p4/
COPY rapido_multi_review.py rapido_platform.py /app/
COPY p4/tools/rapido/promotion/activities.json p4/tools/rapido/promotion/inspect_promotion.py /app/p4/tools/rapido/promotion/
COPY p4/tools/anf/anf/domain.py p4/tools/anf/anf/workbooks.py p4/tools/anf/anf/prepared_input.py /app/p4/tools/anf/anf/
COPY p4/tools/rituals/src/rituals_audit/ /app/p4/tools/rituals/src/rituals_audit/
COPY p4/tools/bape/original/ /app/p4/tools/bape/original/
COPY p4/brand_engines.mjs /app/p4/
COPY p4/tools/rapido/price-review.js p4/tools/rapido/task-core.js p4/tools/rapido/rules-reader.js p4/tools/rapido/backend-core.js p4/tools/rapido/core.js p4/tools/rapido/mapped-review.js p4/tools/rapido/product-generator.js p4/tools/rapido/excel.js /app/p4/tools/rapido/
COPY p4/tools/rapido/coupon/review.js p4/tools/rapido/coupon/reference.js p4/tools/rapido/coupon/reference-defaults.js p4/tools/rapido/coupon/time-review.js /app/p4/tools/rapido/coupon/
COPY p4/tools/columbia/python_engine/ /app/p4/tools/columbia/python_engine/
COPY delivery/p4/smoke-brand-engines.py /app/delivery/p4/
COPY p3/*.py /app/p3/
COPY functions_listener.py /app/
COPY platform_task_workspace.py /app/
COPY p4/validation/inventory_biore_workspace.py p4/validation/import_biore_workspace.py /app/p4/validation/
COPY p4/tools/biore/app/backend/biore_review/*.py /app/p4/tools/biore/app/backend/biore_review/
COPY delivery/p4/container-entrypoint.sh /usr/local/bin/ops-p4-entrypoint
RUN printf '%s\n' "$SOURCE_REVISION" | grep -Eq '^[0-9a-f]{40}$' \
    && mkdir -p /etc/ops-p4 /var/lib/ops-p4 && chown vmuser /var/lib/ops-p4
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PATH="/opt/review-node/bin:${PATH}" LD_LIBRARY_PATH="/opt/review-node/lib"
USER vmuser
RUN --network=none PYTHONPATH=/app /opt/p4-python/bin/python3 /app/delivery/p4/smoke-brand-engines.py
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD ["/opt/p4-python/bin/python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=2).close()"]
ENTRYPOINT ["/bin/sh", "/usr/local/bin/ops-p4-entrypoint"]

FROM scratch AS p1-dependency-inputs
COPY --from=p1_runtime /apk/*.apk /tmp/p1-runtime/apk/
COPY --from=p1_runtime /wheels/*.whl /tmp/p1-runtime/wheels/
COPY delivery/p1/runtime.SHA256SUMS /tmp/p1-runtime/SHA256SUMS

# Keep the two app environments separate and install the verified P1 bundle offline.
FROM p4-runtime AS sit-pilots
USER root
COPY delivery/p1/install-runtime.sh /tmp/install-p1-runtime.sh
COPY delivery/p1/runtime.SHA256SUMS /tmp/p1-runtime.pin
COPY delivery/p1/base-compat.SHA256SUMS /tmp/p1-base-compat.pin
RUN --network=none --mount=type=bind,from=p1-dependency-inputs,source=/tmp/p1-runtime,target=/tmp/p1-runtime \
    --mount=type=bind,from=p1_base_compat,source=/,target=/tmp/p1-base-compat \
    manifest_sha256="$(sha256sum /tmp/p1-runtime.pin | cut -d ' ' -f 1)" \
    && (cd /tmp/p1-runtime && LC_ALL=C sha256sum apk/*.apk wheels/*.whl > /tmp/p1-inputs.actual) \
    && cmp /tmp/p1-inputs.actual /tmp/p1-runtime.pin && rm /tmp/p1-inputs.actual \
    && (cd /tmp/p1-base-compat && sha256sum -c /tmp/p1-base-compat.pin) \
    && apk --no-network --repositories-file /dev/null verify /tmp/p1-runtime/apk/*.apk /tmp/p1-base-compat/busybox-extras-1.37.0-r20.apk /tmp/p1-base-compat/curl-8.14.1-r4.apk \
    && apk --no-network --repositories-file /dev/null add /tmp/p1-runtime/apk/busybox-1.37.0-r20.apk \
        /tmp/p1-runtime/apk/busybox-binsh-1.37.0-r20.apk /tmp/p1-runtime/apk/libcurl-8.14.1-r4.apk \
        /tmp/p1-base-compat/busybox-extras-1.37.0-r20.apk /tmp/p1-base-compat/curl-8.14.1-r4.apk \
    && sh /tmp/install-p1-runtime.sh /tmp/p1-runtime "$manifest_sha256" /opt/p1-python \
    && rm /tmp/install-p1-runtime.sh /tmp/p1-runtime.pin /tmp/p1-base-compat.pin
COPY p1_platform/*.py /app/p1_platform/
COPY biore-daily-report后端/src/ /app/biore/src/
COPY biore-daily-report后端/config/*.yaml /app/biore/config/
COPY biore-daily-report前端/public/ /app/biore/frontend/
RUN mkdir -p /var/lib/ops-p1 /var/lib/ops-p4-pilots \
    && chown vmuser /var/lib/ops-p1 /var/lib/ops-p4-pilots \
    && PYTHONPATH=/app:/app/biore/src /opt/p1-python/bin/python3 -c 'from biore_daily_report.web.app import create_app'
USER vmuser

FROM p4-runtime AS af-hco-review
ENV OPS_P4_CONTAINER_PROFILE=af-hco-review-shanghai-sit

FROM p4-runtime AS p4-only
