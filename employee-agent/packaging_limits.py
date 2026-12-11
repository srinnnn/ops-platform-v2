"""One decimal-byte budget for every complete Windows installer artifact."""
from pathlib import Path

MAX_WINDOWS_INSTALLER_BYTES = 60_000_000


def require_installer_size(path):
    size = Path(path).stat().st_size
    if not 0 < size < MAX_WINDOWS_INSTALLER_BYTES:
        raise ValueError(f'INSTALLER_SIZE_LIMIT: {size} bytes; maximum {MAX_WINDOWS_INSTALLER_BYTES}. '
                         'Use the compact offline packaging recipe; do not publish this oversized artifact.')
    return size
