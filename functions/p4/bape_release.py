"""Integrity checks shared by the V24 sidecar and desktop runtime bootstrap."""

from hashlib import file_digest, sha256
import json
import os
import stat
from typing import NamedTuple


SIT_MANIFEST_SHA256 = "b3d5a87c5f0401f74d2c4252275a3557be4a02f161c658f1e62f207bf507353c"
CURRENT_ACCOUNT_MANIFEST_SHA256 = "fe48813afd5f429b474e37f6add8fcbe105b05d4118e403cabb6bf1b0091a987"
SITE_CATALOG_MANIFESTS = frozenset({SIT_MANIFEST_SHA256, CURRENT_ACCOUNT_MANIFEST_SHA256})
MANIFESTS = {
    "66b5aa19b935b5023f426e104ac5be479cc0d644af59010c21d7eb87ac78e803": "SYSTEM_CHROME",
    "d81ab9a836819d7f4b2ab72bf98c4fb72923fe2354015091c6db70ab417fd9f4": "BUNDLED",
    SIT_MANIFEST_SHA256: "SYSTEM_CHROME",
    CURRENT_ACCOUNT_MANIFEST_SHA256: "SYSTEM_CHROME",
}


class VerifiedRelease(NamedTuple):
    channel: str
    require_site_catalog: bool


def _checked_member(path, info, entry):
    if not stat.S_ISREG(info.st_mode) or info.st_size != entry["bytes"]:
        raise ValueError("BAPE_INVALID_RELEASE_MEMBER")
    with open(path, "rb") as file:
        if file_digest(file, "sha256").hexdigest() != entry["sha256"]:
            raise ValueError("BAPE_INVALID_RELEASE_DIGEST")


def _regular_path(info):
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("BAPE_LINKED_RELEASE_MEMBER")


def _checked_tree(folders, remaining):
    while folders:
        prefix, folder = folders.pop()
        with os.scandir(folder) as children:
            for child in children:
                info = child.stat(follow_symlinks=False)
                _regular_path(info)
                name = f"{prefix}{child.name}"
                if stat.S_ISDIR(info.st_mode):
                    folders.append((name + "/", child.path))
                else:
                    entry = remaining.pop(name, None)
                    if entry is None:
                        raise ValueError("BAPE_UNLISTED_RELEASE_MEMBER")
                    _checked_member(child.path, info, entry)
    if remaining:
        raise ValueError("BAPE_INVALID_RELEASE_MEMBER")


def _checked_runtime(release, entries):
    for folder in ("runtime", "runtime/python", "vendor"):
        info = (release / folder).lstat()
        _regular_path(info)
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError("BAPE_INVALID_RELEASE_MEMBER")

    remaining = {name: entry for name, entry in entries.items() if name.startswith(("runtime/python/", "vendor/"))}
    _checked_tree([("runtime/python/", release / "runtime/python"), ("vendor/", release / "vendor")], remaining)


def verify_release(release, *, runtime_only=False):
    if release.resolve() != release:
        raise ValueError("BAPE_CLEAN_RELEASE_REQUIRED")
    manifest_path = release / "package-manifest.json"
    if manifest_path.resolve() != manifest_path:
        raise ValueError("BAPE_LINKED_RELEASE_MEMBER")
    manifest = manifest_path.read_bytes()
    digest = sha256(manifest).hexdigest()
    channel = MANIFESTS.get(digest)
    if not channel:
        raise ValueError("BAPE_UNRECOGNIZED_V24_PACKAGE")

    entries = {entry["path"]: entry for entry in json.loads(manifest)["files"]}
    if runtime_only:
        _checked_runtime(release, entries)
        return VerifiedRelease(channel, digest in SITE_CATALOG_MANIFESTS)
    if digest in SITE_CATALOG_MANIFESTS:
        _regular_path(release.lstat())
        entries["package-manifest.json"] = {"bytes": len(manifest), "sha256": digest}
        _checked_tree([("", release)], entries)
        return VerifiedRelease(channel, True)

    for folder in ("bape_launch", "vendor", "runtime/browsers"):
        for path in (release / folder).rglob("*"):
            if path.absolute() != path.resolve() or path.is_symlink() or path.is_junction():
                raise ValueError("BAPE_LINKED_RELEASE_MEMBER")
            if path.is_file() and path.relative_to(release).as_posix() not in entries:
                raise ValueError("BAPE_UNLISTED_RELEASE_MEMBER")
    for name, entry in entries.items():
        path = release / name
        if path.absolute() != path.resolve() or not path.is_file():
            raise ValueError("BAPE_INVALID_RELEASE_MEMBER")
        _checked_member(path, path.stat(), entry)
    return VerifiedRelease(channel, False)
