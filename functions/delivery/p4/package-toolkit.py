"""Publish immutable Windows and extension zips into an offline Bioré toolkit directory."""

import argparse
from hashlib import file_digest
import json
from pathlib import Path
from runpy import run_path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

BRAND = "f394db42f21dc0b14546113c6bad3224"


def pack(native, extension, output):
    native, extension, output = [Path(p).resolve() for p in (native, extension, output)]
    if (
        not (native / "BioreReview.exe").is_file()
        or not (extension / "worker.js").is_file()
        or not (extension / "popup.js").is_file()
        or output.is_relative_to(native)
        or output.is_relative_to(extension)
    ):
        raise ValueError("Expected independent compiled native onedir, extension dist and output directory")
    app = Path(__file__).resolve().parents[2] / "p4/tools/biore/app"
    native_version = run_path(str(app / "backend/biore_review/__init__.py"))["__version__"]
    extension_version = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))["version"]
    output.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output) as folder:
        tmp = Path(folder)
        items = []
        for component, source, version in (
            ("biore-worker", native, native_version),
            ("biore-chrome", extension, extension_version),
        ):
            archive = tmp / (component + ".zip")
            with ZipFile(archive, "w", ZIP_DEFLATED) as z:
                if component == "biore-worker":
                    startup = app / "scripts/Enable-BioreAssistant.ps1"
                    z.write(startup, "Enable-BioreAssistant.ps1")
                for file in sorted(source.rglob("*")):
                    if file.is_symlink() or not file.resolve().is_relative_to(source):
                        raise ValueError("Unexpected linked build output")
                    if (
                        component == "biore-worker"
                        and file.relative_to(source).as_posix() == "Enable-BioreAssistant.ps1"
                    ):
                        continue
                    if file.is_file():
                        z.write(file, file.relative_to(source))
            with archive.open("rb") as stream:
                digest = file_digest(stream, "sha256").hexdigest()
            size = archive.stat().st_size
            archive.replace(output / (digest + ".zip"))
            items.append({"id": component, "version": version, "sha256": digest, "size": size})
        index = tmp / "catalog.json"
        index.write_text(json.dumps({"brand_id": BRAND, "items": items}, indent=2), encoding="utf-8")
        index.replace(output / index.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("native", "extension", "output"):
        parser.add_argument("--" + arg, required=True)
    pack(**vars(parser.parse_args()))
