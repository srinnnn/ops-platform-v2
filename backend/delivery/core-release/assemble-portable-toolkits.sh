#!/bin/sh
set -eu
umask 022

previous=$1
patches=$2
output=$3
rebuild=$4

mkdir "$output" "$output/.archives"
count=0
for recipe in "$patches"/*.json; do
    "$rebuild" "$recipe" "$previous/anf" "$output/.archives"
    count=$((count + 1))
done
test "$count" -eq 2

for scope in anf bape; do
    catalog="$patches/catalogs/$scope"
    next="$output/$scope"
    mkdir "$next"
    cp "$catalog/catalog.json" "$catalog/SHA256SUMS" "$next/"
    count=0
    while read -r digest name; do
        if [ "$name" = catalog.json ]; then
            continue
        fi
        case "$digest" in ''|*[!a-f0-9]*) exit 1 ;; esac
        test "${#digest}" -eq 64 && test "$name" = "$digest.zip"
        source="$output/.archives/$name"
        if [ ! -f "$source" ]; then
            source="$previous/$scope/$name"
        fi
        ln "$source" "$next/$name"
        count=$((count + 1))
    done < "$next/SHA256SUMS"
    test "$count" -eq 2
    (cd "$next" && sha256sum -c SHA256SUMS)
    chmod 0444 "$next/"*.zip "$next/catalog.json" "$next/SHA256SUMS"
done

rm "$output/.archives/"*.zip
rmdir "$output/.archives"
