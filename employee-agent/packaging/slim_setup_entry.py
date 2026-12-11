"""Offline transport bootstrap; installed client bytes remain unchanged."""
from pathlib import Path
from contextlib import ExitStack
import sys
import tempfile

import installer
from slim_transport import restore
from slim_transport_metadata import TRANSPORT_SHA256


def main():
    # Removal uses only the existing installed marker, not a release payload.
    if sys.argv[1:] == ['uninstall']:
        return installer.main(installer_source=Path(sys.executable))
    bundle = Path(getattr(sys, '_MEIPASS', Path(__file__).parent))
    verify_only = sys.argv[1:] == ['--verify-only']
    try:
        with ExitStack() as directories:
            prepared = None

            def prepare_source():
                nonlocal prepared
                if prepared is None:
                    # Failed attempts remain isolated until the installer closes.
                    root = Path(directories.enter_context(tempfile.TemporaryDirectory(prefix='ops-slim-')))
                    restore(bundle / 'release.tar.xz', TRANSPORT_SHA256, root)
                    prepared = root / 'agent.exe'
                return prepared

            if verify_only:
                installer.review_release(prepare_source())
                return 0
            # Merely opening the window or uninstalling needs no release extraction.
            # Original install/upgrade still validate every file before modifying it.
            return installer.main(prepare_source=prepare_source,installer_source=Path(sys.executable))
    except (OSError, ValueError, RuntimeError):
        if not verify_only:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, '安装文件准备失败，请重新下载或联系管理员。', '员工机客户端', 0x10)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
