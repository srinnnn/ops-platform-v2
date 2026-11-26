#!/bin/sh
set -eu
umask 022
export LC_ALL=C

source_dir=$1
destination=$2
mkdir -p "$destination/.archives"

for scope in anf hco bape; do
    sources="$source_dir/catalogs/$scope"
    out="$destination/$scope"
    mkdir "$out"
    cp "$sources/catalog.json" "$sources/SHA256SUMS" "$out/"

    packages=0
    while read -r digest name; do
        if [ "$name" = catalog.json ]; then
            continue
        fi
        case "$digest" in ''|*[!a-f0-9]*) exit 1 ;; esac
        test "${#digest}" -eq 64
        test "$name" = "$digest.zip"
        package="$destination/.archives/$name"
        if [ ! -f "$package" ]; then
            set -- "$source_dir/archives/$name".part-[0-9][0-9]
            test -f "$1"
            cat "$@" > "$package"
        fi
        ln "$package" "$out/$name"
        packages=$((packages + 1))
    done < "$out/SHA256SUMS"
    test "$packages" -eq 2
    (cd "$out" && sha256sum -c SHA256SUMS)
    chmod 0444 "$out/"*.zip "$out/catalog.json" "$out/SHA256SUMS"
done

for archive in "$destination/.archives/"*.zip; do
    rm "$archive"
done
rmdir "$destination/.archives"
