#!/bin/sh
set -eu

bundle=$1
nas=$2
case ${3:-publish} in
    publish) phases='preflight publish' ;;
    verify) phases=verify ;;
    *) echo TOOLKIT_ARGUMENTS_INVALID >&2; exit 1 ;;
esac

hash() {
    result=$(sha256sum "$1") || return 1
    printf '%s\n' "${result%% *}"
}

for phase in $phases; do
    for scope in \
        anf:e4df136a99874a164cf5910e8f8921c9:p4-anf-hco-review \
        bape:b3fcfcc319ba669fae2a92780cc62601:p4-bape-price-verification; do
        directory=${scope%%:*}
        key=${scope#*:}
        brand=${key%%:*}
        app=${key#*:}
        previous="$bundle/pilot-toolkits/$directory"
        successor="$bundle/pilot-toolkits/portable/$directory"
        dest="$nas/brand-toolkits/$brand/$app"
        expected=$(hash "$previous/catalog.json")
        if [ "$phase" != publish ]; then
            test ! -L "$nas" && test ! -L "$nas/brand-toolkits" && test ! -L "$nas/brand-toolkits/$brand" && \
                test ! -L "$dest" && test ! -L "$dest/catalog.json" && test -f "$dest/catalog.json" || {
                echo TOOLKIT_CATALOG_PATH_INVALID >&2
                exit 1
            }
            current=$(hash "$dest/catalog.json")
            replacement=$(hash "$successor/catalog.json")
            if [ "$current" != "$expected" ] && [ "$current" != "$replacement" ]; then
                echo TOOLKIT_CATALOG_CHANGED >&2
                exit 1
            fi
            if [ "$phase" = verify ]; then
                if [ "$current" != "$replacement" ]; then
                    echo TOOLKIT_CATALOG_NOT_STAGED >&2
                    exit 1
                fi
                for source in "$successor"/*.zip; do
                    file="$dest/${source##*/}"
                    test -f "$file" && test ! -L "$file" || {
                        echo TOOLKIT_STAGED_FILE_INVALID >&2
                        exit 1
                    }
                done
                (cd "$dest" && sha256sum -c "$successor/SHA256SUMS") >/dev/null || {
                    echo TOOLKIT_STAGED_FILE_INVALID >&2
                    exit 1
                }
            fi
        else
            /bin/sh "$bundle/publish-toolkits.sh" "$successor" "$nas" "$expected" "$brand" "$app"
        fi
    done
done
