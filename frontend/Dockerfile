# Runtime image for the static output produced by Jenkinsfile.
# Jenkins pins the company ic/nginx runtime by digest.
# Full company invocation and checks are in tools/bee-build-image.sh.
ARG NGINX_IMAGE
FROM ${NGINX_IMAGE}
ARG PORTAL_SOURCE_SHA
LABEL org.opencontainers.image.title="ops-portal" \
      org.opencontainers.image.source="https://git.baozun.com/rsc-1zu/ops-portal" \
      org.opencontainers.image.revision="${PORTAL_SOURCE_SHA}"

USER 0
RUN ! getent passwd 700 && ! getent group 700 \
    && groupadd --gid 700 vmuser \
    && useradd --uid 700 --gid 700 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin vmuser
COPY deploy/nginx.conf /etc/nginx/nginx.conf
COPY deploy/core-sit.location /etc/nginx/core-sit.location
COPY --chown=0:0 --chmod=0755 deploy/ops-portal /usr/local/bin/ops-portal
COPY --chown=0:0 --chmod=0440 deploy/portal-sit-sudoers /etc/sudoers.d/portal-sit
COPY frontend/dist/ /opt/portal/
RUN command -v curl \
    && visudo -cf /etc/sudoers \
    && test "$(id -u vmuser)" = 700 \
    && test "$(id -g vmuser)" = 700 \
    && test -s /opt/portal/index.html \
    && test -s /opt/portal/review-extension.json \
    && set -- /opt/portal/assets/review-extension/*.zip \
    && test "$#" = 1 && test -s "$1" \
    && test "${1##*-}" = "$(sha256sum "$1" | cut -c1-12).zip" \
    && test ! -e /opt/portal/workbench \
    && test -s /opt/portal/THIRD_PARTY_NOTICES.md \
    && chmod -R a+rX /opt/portal \
    && mkdir -p /tmp/portal-nginx \
    && chown 700:700 /tmp/portal-nginx \
    && chmod 0700 /tmp/portal-nginx

# Match BEE's runtime UID; the writable directory is owned by UID, not GID.
USER 700:700
RUN nginx -t -c /etc/nginx/nginx.conf \
    && rm -f /tmp/portal-nginx/nginx.pid \
    && test ! -e /tmp/portal-nginx/nginx.pid
EXPOSE 8080
STOPSIGNAL SIGQUIT
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD curl --fail --silent --show-error --max-time 3 http://127.0.0.1:8080/customize_health > /dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/ops-portal"]
CMD ["-c", "/etc/nginx/nginx.conf", "-g", "daemon off;"]
