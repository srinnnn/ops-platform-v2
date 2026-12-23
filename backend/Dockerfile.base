ARG RUNTIME_IMAGE=ic-harbor.baozun.com/ic/base-norm:v0.1
FROM ${RUNTIME_IMAGE}
USER vmuser
ARG CORE_SOURCE_SHA
ARG CORE_SOURCE_REPOSITORY
COPY --chown=vmuser dist/bee/ops-core.sha256 dist/bee/build-info.txt /usr/share/ops-core/build/
COPY --chown=vmuser --chmod=0755 dist/bee/ops-core /usr/local/bin/ops-core
COPY --chown=vmuser dist/bee/config.json /etc/ops-core/config.json
COPY --chown=vmuser --chmod=0444 dist/bee/config.json.sha256 /usr/share/ops-core/build/config.json.sha256
RUN test -n "${CORE_SOURCE_SHA}" && test -n "${CORE_SOURCE_REPOSITORY}" \
    && grep -Fx "source_commit=${CORE_SOURCE_SHA}" /usr/share/ops-core/build/build-info.txt \
    && grep -Fx 'build_tags=timetzdata,baseplatform' /usr/share/ops-core/build/build-info.txt \
    && test "$(id -u)" -gt 0 \
    && cd /usr/local/bin && sha256sum -c /usr/share/ops-core/build/ops-core.sha256 \
    && chmod 0444 /etc/ops-core/config.json \
    && cd /etc/ops-core && sha256sum -c /usr/share/ops-core/build/config.json.sha256 \
    && grep -F "\"source_version\": \"${CORE_SOURCE_SHA}\"" config.json
# Validate the actual installed paths under the runtime Pod UID as well.
USER 700:700
RUN test -x /usr/local/bin/ops-core \
    && test -r /etc/ops-core/config.json \
    && test -r /usr/share/ops-core/build/build-info.txt \
    && test ! -e /opt/ops-core-release
USER vmuser
LABEL org.opencontainers.image.source="${CORE_SOURCE_REPOSITORY}" \
      org.opencontainers.image.revision="${CORE_SOURCE_SHA}"
ENTRYPOINT ["/usr/local/bin/ops-core"]
EXPOSE 8000
STOPSIGNAL SIGTERM
CMD ["-command", "bee-start", "-config", "/etc/ops-core/config.json", "-listen", "0.0.0.0:8000", "-allow-non-loopback"]
