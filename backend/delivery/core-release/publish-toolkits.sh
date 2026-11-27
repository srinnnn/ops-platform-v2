#!/bin/sh
set -eu
umask 027

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

hash() {
    sha256sum "$1" | awk '{print $1}'
}

source_dir=$1
nas_root=$2
expected_catalog=$3
brands="$nas_root/brand-toolkits"
case "$#" in
    3)
        dest="$brands/biore"
        components=2
        ;;
    5)
        brand=$4
        application=$5
        case "$brand" in ''|*[!0-9A-Za-z_-]*) fail TOOLKIT_BRAND_INVALID ;; esac
        test "${#brand}" -le 128 || fail TOOLKIT_BRAND_INVALID
        case "$application" in
            p4-anf-hco-review|p4-bape-price-verification) ;;
            *) fail TOOLKIT_APPLICATION_INVALID ;;
        esac
        test ! -L "$brands/$brand" || fail TOOLKIT_NAS_SUBDIRECTORY_INVALID
        dest="$brands/$brand/$application"
        components=2
        ;;
    *)
        fail TOOLKIT_ARGUMENTS_INVALID
        ;;
esac
test -d "$nas_root" && test ! -L "$nas_root" || fail TOOLKIT_NAS_ROOT_UNAVAILABLE
test -f "$source_dir/SHA256SUMS" || fail TOOLKIT_CHECKSUMS_MISSING
(cd "$source_dir" && sha256sum -c SHA256SUMS) >/dev/null || fail TOOLKIT_IMAGE_CHECKSUM_INVALID
set -- "$source_dir/"*.zip
test "$#" -eq "$components" || fail TOOLKIT_ZIP_COUNT_INVALID

test ! -L "$brands" && test ! -L "$dest" || fail TOOLKIT_NAS_SUBDIRECTORY_INVALID
mkdir -p "$dest" || fail TOOLKIT_NAS_DIRECTORY_UNAVAILABLE
lock="$dest/.publish-lock"
if ! mkdir "$lock"; then
    test ! -d "$lock" || fail TOOLKIT_PUBLICATION_IN_PROGRESS
    fail TOOLKIT_LOCK_UNAVAILABLE
fi
stage=
cleanup() {
    if [ -n "$stage" ]; then
        rm -f "$stage/catalog.json" "$stage/"*.zip
        rmdir "$stage"
    fi
    rmdir "$lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

catalog="$dest/catalog.json"
next_hash=$(hash "$source_dir/catalog.json")
current=absent
if [ -e "$catalog" ] || [ -L "$catalog" ]; then
    test -f "$catalog" && test ! -L "$catalog" || fail TOOLKIT_CATALOG_PATH_INVALID
    current=$(hash "$catalog")
fi
if [ "$current" != "$next_hash" ] && [ "$current" != "$expected_catalog" ]; then
    fail TOOLKIT_CATALOG_CHANGED
fi

stage=$(mktemp -d "$dest/.publish-stage.XXXXXXXX") || fail TOOLKIT_STAGE_UNAVAILABLE
for file do
    name=${file##*/}
    digest=${name%.zip}
    test "${#digest}" -eq 64 || fail TOOLKIT_ZIP_NAME_INVALID
    case "$digest" in *[!a-f0-9]*) fail TOOLKIT_ZIP_NAME_INVALID ;; esac
    test -f "$file" && test ! -L "$file" && [ "$(hash "$file")" = "$digest" ] ||
        fail TOOLKIT_ZIP_CHECKSUM_INVALID
    final="$dest/$name"
    if [ ! -e "$final" ] && [ ! -L "$final" ]; then
        cp "$file" "$stage/$name" || fail TOOLKIT_COPY_FAILED
        test "$(hash "$stage/$name")" = "$digest" || fail TOOLKIT_COPY_CHECKSUM_INVALID
        chmod 0644 "$stage/$name" || fail TOOLKIT_FILE_MODE_FAILED
        ln "$stage/$name" "$final" || fail TOOLKIT_IMMUTABLE_FILE_CONFLICT
    fi
    test -f "$final" && test ! -L "$final" && [ "$(hash "$final")" = "$digest" ] ||
        fail TOOLKIT_IMMUTABLE_FILE_CONFLICT
done

if [ "$current" = "$next_hash" ]; then
    printf '%s\n' TOOLKITS_ALREADY_PUBLISHED
    exit 0
fi
cp "$source_dir/catalog.json" "$stage/catalog.json" || fail TOOLKIT_CATALOG_STAGE_FAILED
test "$(hash "$stage/catalog.json")" = "$next_hash" || fail TOOLKIT_CATALOG_COPY_INVALID
chmod 0644 "$stage/catalog.json" || fail TOOLKIT_CATALOG_MODE_FAILED
# The staged file already has its final basename. Using the containing
# directory keeps the rename on the same filesystem and works with BusyBox.
mv -f "$stage/catalog.json" "$dest/" || fail TOOLKIT_CATALOG_RENAME_FAILED
test "$(hash "$catalog")" = "$next_hash" || fail TOOLKIT_CATALOG_READBACK_FAILED
printf '%s\n' TOOLKITS_PUBLISHED
