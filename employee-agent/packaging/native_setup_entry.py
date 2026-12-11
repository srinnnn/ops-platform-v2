"""Native-container entry; all installed runtime bytes stay unchanged."""
from contextlib import ExitStack
from pathlib import Path
import sys
import tempfile
import os
import time

import installer
from slim_transport import restore_directory,restore_tar
from slim_transport_metadata import TRANSPORT_LAYOUT_SHA256


def wait_for_transport(source):
    """Wait for this container, and fail if extraction or its process stopped."""
    import ctypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    kernel.WaitForSingleObject.restype = ctypes.c_ulong
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    process = kernel.OpenProcess(0x00100000, False, os.getppid())  # SYNCHRONIZE only
    if not process:
        raise RuntimeError('NATIVE_CONTAINER_STOPPED')
    try:
        # A disk failure can prevent even the native failure marker being written.
        deadline = time.monotonic() + 300
        while True:
            if kernel.WaitForSingleObject(process, 0) != 0x102:
                raise RuntimeError('NATIVE_CONTAINER_STOPPED')
            if (source.parent / 'transport.failed').exists():
                raise RuntimeError('NATIVE_EXTRACTION_FAILED')
            if (source.parent / 'transport.ready').is_file():
                return
            if time.monotonic() >= deadline:
                raise RuntimeError('NATIVE_EXTRACTION_NOT_COMPLETED')
            time.sleep(0.08)
    finally:
        kernel.CloseHandle(process)


def container_arguments(argv):
    if len(argv) < 3 or argv[1] != '--container':
        raise ValueError('NATIVE_CONTAINER_REQUIRED')
    container = Path(argv[2])
    action = argv[3:]
    if not container.is_absolute() or action not in ([], ['install'], ['upgrade'], ['uninstall'], ['--verify-only']):
        raise ValueError('INVALID_CONTAINER_ARGUMENTS')
    installer.reject_links(container)
    if not container.is_file():
        raise ValueError('NATIVE_CONTAINER_REQUIRED')
    return container, action


def main():
    verify_only = sys.argv[-1:] == ['--verify-only']
    try:
        container, action = container_arguments(sys.argv)
        sys.argv = [sys.argv[0]] + action
        if action == ['uninstall']:
            return installer.main(installer_source=container)
        source = Path(getattr(sys, '_MEIPASS', Path(__file__).parent)).parent.parent / 'transport'
        with ExitStack() as directories:
            prepared = None
            def prepare_source():
                nonlocal prepared
                if prepared is None:
                    wait_for_transport(source)
                    transport = source / 'release.tar' if {p.name for p in source.iterdir()} == {'release.tar'} else source
                    if verify_only:
                        root = Path(directories.enter_context(tempfile.TemporaryDirectory(prefix='ops-compact-')))
                        prepared_layout = root / 'agent.exe'
                    else:
                        from client_layout import PreparedLayout
                        prepared_layout = PreparedLayout(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent')
                        directories.callback(prepared_layout.close)
                        root = prepared_layout.root
                    if verify_only:
                        (restore_tar if transport.is_file() else restore_directory)(transport, TRANSPORT_LAYOUT_SHA256, root)
                    else:
                        prepared_layout.restore(transport, TRANSPORT_LAYOUT_SHA256)
                    prepared = prepared_layout
                return prepared
            if verify_only:
                prepared_source=prepare_source()
                installer.review_release(Path(prepared_source))
                from client_layout import source_record
                source_record(Path(prepared_source).parent)
                return 0
            return installer.main(prepare_source=prepare_source, installer_source=container)
    except (OSError, ValueError, RuntimeError):
        if not verify_only:
            import ctypes
            ctypes.windll.user32.MessageBoxW(None, '安装文件准备失败，请重新下载或联系管理员。', '员工机客户端', 0x10)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
