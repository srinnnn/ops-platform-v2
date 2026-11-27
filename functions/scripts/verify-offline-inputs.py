"""Verify the named local BuildKit input directories against the tracked package pins."""

import argparse
import hashlib
from pathlib import Path


DELIVERY = Path(__file__).resolve().parents[1] / "delivery"


def verify(bundle, manifest, patterns):
    pins = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ")
        if name in pins:
            raise ValueError(f"duplicate entry in {manifest.name}: {name}")
        pins[name] = digest
    files = {p.relative_to(bundle).as_posix(): p for pat in patterns for p in bundle.glob(pat)}
    if files.keys() != pins.keys():
        raise ValueError(f"{manifest.name} inventory mismatch: "
                         f"{len(pins.keys() - files.keys())} missing, {len(files.keys() - pins.keys())} extra")
    for name, path in files.items():
        if path.resolve().parent != (bundle.resolve() / name).parent or path.is_symlink() or not path.is_file():
            raise ValueError(f"expected regular bundle file: {name}")
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != pins[name]:
                raise ValueError(f"SHA256 mismatch: {name}")
    print(f"{manifest.name}: {len(files)} SHA256 checks passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("p4-only", "sit-pilots"), default="sit-pilots")
    parser.add_argument("--p4-runtime", type=Path, required=True)
    parser.add_argument("--p1-runtime", type=Path)
    parser.add_argument("--p1-base-compat", type=Path)
    args = parser.parse_args()
    if args.target == "sit-pilots" and (args.p1_runtime is None or args.p1_base_compat is None):
        parser.error("sit-pilots requires --p1-runtime and --p1-base-compat")
    try:
        verify(args.p4_runtime, DELIVERY / "p4/runtime/SHA256SUMS", ("apk/*.apk", "wheels/*.whl"))
        if args.target == "sit-pilots":
            verify(args.p1_runtime, DELIVERY / "p1/runtime.SHA256SUMS", ("apk/*.apk", "wheels/*.whl"))
            verify(args.p1_base_compat, DELIVERY / "p1/base-compat.SHA256SUMS", ("*.apk",))
    except (ValueError, OSError) as exc:
        parser.exit(1, f"{exc}\n")
