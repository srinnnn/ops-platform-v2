"""Download the exact Alpine v3.22 APKs recorded in the P1 manifest."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from hashlib import sha256
from http.client import HTTPException
from pathlib import Path
import re
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import urlopen


MIRRORS = (
    "https://dl-cdn.alpinelinux.org/alpine",
    "https://mirrors.aliyun.com/alpine",
)
REPOSITORIES = ("main", "community")


def fetch_package(destination: Path, filename: str, expected_sha256: str) -> None:
    quoted_name = quote(filename, safe="")
    target = destination / filename
    temporary = target.with_suffix(".part")
    errors = []
    try:
        for mirror in MIRRORS:
            for repo in REPOSITORIES:
                url = f"{mirror}/v3.22/{repo}/x86_64/{quoted_name}"
                digest = sha256()
                try:
                    with urlopen(url, timeout=30) as response, temporary.open("wb") as out:
                        for chunk in iter(lambda: response.read(1 << 20), b""):
                            digest.update(chunk)
                            out.write(chunk)
                except HTTPError as exc:
                    errors.append(f"{url} (HTTP {exc.code})")
                    continue
                except (URLError, TimeoutError, ConnectionError, HTTPException) as exc:
                    errors.append(f"{url} ({type(exc).__name__})")
                    continue
                if digest.hexdigest() != expected_sha256:
                    raise ValueError(f"APK SHA-256 mismatch: {url}")
                temporary.replace(target)
                return
        raise RuntimeError(f"Pinned APK unavailable: {filename}; {', '.join(errors)}")
    finally:
        temporary.unlink(missing_ok=True)


def main(manifest: Path, destination: Path) -> None:
    packages = []
    for line in manifest.read_text(encoding="ascii").splitlines():
        if "  apk/" not in line:
            continue
        match = re.fullmatch(r"([0-9a-f]{64})  apk/([A-Za-z0-9+_.-]+\.apk)", line)
        if match is None:
            raise ValueError("Invalid pinned APK entry")
        packages.append((match[2], match[1]))
    if not packages or len({name for name, _ in packages}) != len(packages):
        raise ValueError("Missing or duplicate pinned APK entries")

    pool = ThreadPoolExecutor(max_workers=8)
    try:
        downloads = [pool.submit(fetch_package, destination, name, digest) for name, digest in packages]
        for download in as_completed(downloads):
            download.result()
    finally:
        pool.shutdown(cancel_futures=True)
    print(f"Downloaded {len(packages)} pinned Alpine APKs")


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
