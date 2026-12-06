ARG RUNTIME_IMAGE=ic-harbor.baozun.com/ic/base-norm:v0.1

FROM ${RUNTIME_IMAGE} AS biore-toolkit
USER vmuser
COPY --chown=vmuser delivery/core-release/biore/0.5.24/ /tmp/biore-toolkit-source/
# Assemble the approved Windows ZIP byte-for-byte before copying it into the final image.
RUN set -eu; \
    test "$(id -u)" -gt 0; \
    src=/tmp/biore-toolkit-source; \
    out=/tmp/biore-toolkit; \
    worker=2e382741b7f98179494b662d83255fb6b6238f1e90fe668d9feb661841665054.zip; \
    chrome=9a67f316578e49c3c9bb12df21f5ce8eb56ee2b14441d175f60bc968a905a0f5.zip; \
    mkdir "$out"; \
    export LC_ALL=C; \
    set -- "$src/$worker".part-[0-9][0-9]; \
    test "$#" -eq 10; \
    cat "$@" > "$out/$worker"; \
    cp "$src/$chrome" "$src/catalog.json" "$src/SHA256SUMS" "$out/"; \
    cd "$out"; \
    sha256sum -c SHA256SUMS; chmod 0555 .; chmod 0444 ./*

FROM ${RUNTIME_IMAGE} AS pilot-toolkits
USER vmuser
COPY --chown=vmuser delivery/core-release/pilot/ /tmp/pilot-toolkit-source/
COPY --chown=vmuser delivery/core-release/portable-pilot/ /tmp/portable-toolkit-source/
COPY --chown=vmuser delivery/core-release/anf-employee/ /tmp/anf-employee-source/
COPY --chown=vmuser delivery/core-release/bape-setup/release/ /tmp/bape-setup-source/
COPY --chown=vmuser delivery/core-release/bape-collector/ /tmp/bape-collector/
COPY --chown=vmuser --chmod=0444 delivery/core-release/assemble-pilot-toolkits.sh /tmp/assemble-pilot-toolkits.sh
COPY --chown=vmuser --chmod=0444 delivery/core-release/assemble-portable-toolkits.sh /tmp/assemble-portable-toolkits.sh
COPY --chown=vmuser --chmod=0555 dist/bee/rebuild-toolkit /tmp/rebuild-toolkit
RUN test "$(id -u)" -gt 0 \
    && /bin/sh /tmp/assemble-pilot-toolkits.sh /tmp/pilot-toolkit-source /tmp/pilot-toolkits \
    && /bin/sh /tmp/assemble-portable-toolkits.sh /tmp/pilot-toolkits /tmp/portable-toolkit-source /tmp/pilot-toolkits/portable /tmp/rebuild-toolkit \
    && /bin/sh /tmp/assemble-portable-toolkits.sh /tmp/pilot-toolkits /tmp/anf-employee-source /tmp/pilot-toolkits/anf-employee /tmp/rebuild-toolkit anf-employee
RUN set -eu; \
    set -- /tmp/pilot-toolkit-source/collector/*.json; test "$#" -eq 1; \
    /tmp/rebuild-toolkit "$1" /tmp/pilot-toolkits/anf /tmp/bape-collector; \
    cd /tmp/bape-collector; sha256sum -c SHA256SUMS; chmod 0555 .; chmod 0444 ./*
RUN set -eu; \
    mkdir /tmp/bape-employee; \
    archive=$(awk '$2 ~ /[.]zip$/ { print $2 }' /tmp/bape-setup-source/SHA256SUMS); \
    ln "/tmp/pilot-toolkits/anf-employee/anf/$archive" "/tmp/bape-employee/$archive"; \
    cp /tmp/bape-setup-source/catalog.json /tmp/bape-setup-source/SHA256SUMS /tmp/bape-employee/; \
    cd /tmp/bape-employee; sha256sum -c SHA256SUMS; chmod 0555 .; chmod 0444 ./*

FROM ${RUNTIME_IMAGE}
USER vmuser
ARG CORE_SOURCE_SHA
COPY --from=biore-toolkit --chown=vmuser /tmp/biore-toolkit/ /opt/ops-core-release/toolkit/
COPY --from=pilot-toolkits --chown=0:0 /tmp/pilot-toolkits/ /opt/ops-core-release/pilot-toolkits/
COPY --from=pilot-toolkits --chown=0:0 /tmp/bape-collector/ /opt/ops-core-release/bape-collector/
COPY --from=pilot-toolkits --chown=0:0 /tmp/bape-employee/ /opt/ops-core-release/bape-employee/
COPY --chown=vmuser --chmod=0444 delivery/core-release/publish-toolkits.sh /opt/ops-core-release/publish-toolkits.sh
COPY --chown=vmuser --chmod=0444 delivery/core-release/publish-portable-toolkits.sh /opt/ops-core-release/publish-portable-toolkits.sh
COPY --chown=vmuser dist/bee/ops-core.sha256 dist/bee/build-info.txt /usr/share/ops-core/build/
COPY --chown=vmuser --chmod=0755 dist/bee/ops-core /usr/local/bin/ops-core
COPY --chown=vmuser dist/bee/config.json /etc/ops-core/config.json
COPY --chown=vmuser --chmod=0444 dist/bee/config.json.sha256 /usr/share/ops-core/build/config.json.sha256
RUN test -n "${CORE_SOURCE_SHA}" \
    && grep -Fx "source_commit=${CORE_SOURCE_SHA}" /usr/share/ops-core/build/build-info.txt \
    && test "$(id -u)" -gt 0 \
    && cd /usr/local/bin \
    && sha256sum -c /usr/share/ops-core/build/ops-core.sha256 \
    && chmod 0444 /etc/ops-core/config.json \
    && cd /etc/ops-core \
    && sha256sum -c /usr/share/ops-core/build/config.json.sha256 \
    && grep -F "\"source_version\": \"${CORE_SOURCE_SHA}\"" config.json

# Check the final image paths with the Bee Pod runtime UID and group.
USER 700:700
RUN set -eu; \
    nas="$(mktemp -d)"; \
    trap 'rm -rf -- "$nas"' EXIT; \
    bundle=/opt/ops-core-release; \
    (cd "$bundle/bape-collector" && sha256sum -c SHA256SUMS); \
    (cd "$bundle/bape-employee" && sha256sum -c SHA256SUMS); \
    /bin/sh "$bundle/publish-toolkits.sh" "$bundle/toolkit" "$nas" absent; \
    /bin/sh "$bundle/publish-toolkits.sh" "$bundle/toolkit" "$nas" absent; \
    for scope in \
        anf:e4df136a99874a164cf5910e8f8921c9:p4-anf-hco-review \
        hco:ac21743329a6a4f80f7be4438c19c5ef:p4-anf-hco-review \
        bape:b3fcfcc319ba669fae2a92780cc62601:p4-bape-price-verification; do \
        dir="${scope%%:*}"; \
        key="${scope#*:}"; \
        brand="${key%%:*}"; \
        app="${key#*:}"; \
        /bin/sh "$bundle/publish-toolkits.sh" "$bundle/pilot-toolkits/$dir" "$nas" absent "$brand" "$app"; \
        /bin/sh "$bundle/publish-toolkits.sh" "$bundle/pilot-toolkits/$dir" "$nas" absent "$brand" "$app"; \
    done; \
    if /bin/sh "$bundle/publish-portable-toolkits.sh" "$bundle" "$nas" verify 2>"$nas/preinstall.log"; then exit 1; fi; \
    grep -Fx TOOLKIT_CATALOG_NOT_STAGED "$nas/preinstall.log"; \
    /bin/sh "$bundle/publish-portable-toolkits.sh" "$bundle" "$nas" publish; \
    /bin/sh "$bundle/publish-portable-toolkits.sh" "$bundle" "$nas" publish; \
    /bin/sh "$bundle/publish-portable-toolkits.sh" "$bundle" "$nas" verify; \
    for scope in anf hco; do \
        (cd "$bundle/pilot-toolkits/anf-employee/$scope" && sha256sum -c SHA256SUMS); \
    done

LABEL org.opencontainers.image.revision="${CORE_SOURCE_SHA}"
USER vmuser
ENTRYPOINT ["/usr/local/bin/ops-core"]
EXPOSE 8000
CMD ["-command", "bee-start", "-config", "/etc/ops-core/config.json", "-listen", "0.0.0.0:8000", "-allow-non-loopback"]
