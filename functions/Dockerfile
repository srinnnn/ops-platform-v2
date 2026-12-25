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
# This standalone target is for offline contract checks only.
COPY p4/__init__.py p4/cli.py p4/platform.py p4/core_files.py p4/file_archive.py /app/p4/
COPY functions_listener.py /app/
COPY delivery/p4/container-entrypoint.sh /usr/local/bin/ops-p4-entrypoint
RUN printf '%s\n' "$SOURCE_REVISION" | grep -Eq '^[0-9a-f]{40}$' \
    && mkdir -p /etc/ops-p4 /var/lib/ops-p4 && chown vmuser /var/lib/ops-p4
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PATH="/opt/review-node/bin:${PATH}" LD_LIBRARY_PATH="/opt/review-node/lib"
USER vmuser
RUN --network=none PYTHONPATH=/app /opt/p4-python/bin/python3 - <<'PY'
from io import BytesIO
from importlib.util import find_spec
from subprocess import check_output
import pdfplumber
import pypdfium2 as pdfium
import functions_listener
from p4 import cli, platform
assert not platform.TOOLS and find_spec('p4.tools') is None
assert check_output(['node', '--version'], text=True).strip().startswith('v24.')
with pdfium.PdfDocument.new() as document:
    document.new_page(120, 120).close()
    buffer = BytesIO()
    document.save(buffer)
buffer.seek(0)
with pdfplumber.open(buffer) as document:
    assert len(document.pages) == 1
PY
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD ["/opt/p4-python/bin/python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=2).close()"]
ENTRYPOINT ["/bin/sh", "/usr/local/bin/ops-p4-entrypoint"]

FROM p4-runtime AS p4-only
