FROM ubuntu:24.04@sha256:534baea6a22c03a63003dbc8dbe78fe34bc0d7e595d9a9dc9834884ff530eb55 AS standalone
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:${PATH}" \
    BIORE_DATA_ROOT=/data \
    BIORE_CONFIG_ROOT=/app/config
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv python3-uno libreoffice-calc fonts-noto-cjk fontconfig ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv
WORKDIR /app
COPY pyproject.toml uv.lock requirements.production.lock README.md ./
COPY src ./src
COPY config ./config
COPY scripts/deployment_smoke.py ./scripts/deployment_smoke.py
ARG RELEASE_REVISION=unknown
ARG BIORE_OFFLINE_BUILD=0
LABEL org.opencontainers.image.title="biore-daily-report" \
    org.opencontainers.image.revision="${RELEASE_REVISION}"
RUN --mount=type=bind,source=deployment-wheels,target=/wheels \
    if [ "$BIORE_OFFLINE_BUILD" = 1 ]; then set -- --no-index; else set --; fi \
    && pip install --no-cache-dir "$@" --find-links=/wheels --require-hashes -r requirements.production.lock \
    && pip install --no-deps --no-build-isolation . \
    && useradd --create-home --uid 10001 appuser \
    && mkdir /data && chown appuser:appuser /data
USER appuser
EXPOSE 8000
CMD ["biore-daily", "serve", "--host", "0.0.0.0", "--port", "8000"]

# The named context is the repository's p1_platform directory (only Python sources).
FROM standalone AS core
COPY --from=p1_shared /*.py /opt/p1/p1_platform/
ENV PYTHONPATH=/opt/p1
RUN python -c "from p1_platform import CoreBoundary; import httpx; from biore_daily_report.web.app import create_app"
