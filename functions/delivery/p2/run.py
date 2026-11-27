"""Start the delivery P2 service with mandatory Core authorization."""
import os
from pathlib import Path
import sys

from image_naming_ui.core_auth import CoreAccess


def main():
    try:
        if CoreAccess.from_environment() is None:
            raise ValueError("P2_CORE_ORIGIN is required")
        data = Path(os.environ["DAM_DATA_DIR"])
        if not data.is_absolute() or not data.is_dir() or not os.access(data, os.W_OK | os.X_OK):
            raise ValueError("A writable P2 data directory is required")
    except (KeyError, ValueError) as exc:
        raise SystemExit(f"P2 delivery configuration invalid: {exc}") from None

    args = [sys.executable, "/app/image_naming_ui/server.py", "--host", "0.0.0.0", "--port", "8766"]
    os.execv(sys.executable, args)


if __name__ == "__main__":
    main()
