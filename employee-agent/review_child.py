"""Route one approved AF/HCO link through the existing native employee client."""
from pathlib import Path
import argparse
import re
import json
import os
import signal
import sys
from threading import Event, Thread, current_thread, main_thread, enumerate as live_threads
from time import sleep

# -I -S -B plus only these installation-owned paths isolates the 1.63 runtime.
CODE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(Path(__file__).resolve().parent), str(CODE / 'functions'), str(CODE.parent / 'vendor')]

from browser_control import _reject_reparse
from device_identity import SIT_ORIGIN
from private_data import ensure_private_data_dir


def preserve_unknown_stop(start_url):
    """Do not let child exit discard the owned profile's in-process OS lock."""
    from p4.portable_review import parse_start_url
    from p4 import review_employee
    try:
        scope = parse_start_url(start_url)
        profile = _reject_reparse(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent' / 'p4-review' / scope['brand_id'])
        marker = _reject_reparse(profile / '.review-stop-unknown')
        # The original service thread still owns the lock, or has already put
        # the profile in this same quarantine. Never overwrite another file.
        try:
            stream = marker.open('xb')
        except FileExistsError:
            if not marker.is_file() or marker.stat().st_nlink != 1:
                raise OSError('UNTRUSTED_STOP_MARKER')
            with marker.open('r+b') as stream:
                if stream.read() != b'LOCAL_REVIEW_STOP_UNKNOWN\n':
                    raise OSError('UNTRUSTED_STOP_MARKER')
                stream.flush()
                os.fsync(stream.fileno())
        else:
            with stream:
                stream.write(b'LOCAL_REVIEW_STOP_UNKNOWN\n')
                stream.flush()
                os.fsync(stream.fileno())
        return
    except Exception:
        # Persistent isolation was not proved. Remain alive with the original
        # lock until actual shutdown; a parent timeout must never kill us.
        while (any(thread.name == 'ops-p4-owned-review' and thread.is_alive() for thread in live_threads())
               or review_employee._unconfirmed_lifetimes):
            sleep(.1)


def launch_review_link(start_url, *, environ=None, runner=None, ensure_data=ensure_private_data_dir, stop=None, approved_verifier=None):
    from review_link import validate_native_review_link
    validate_native_review_link(start_url)
    # The installation location, never the URL or current directory, locates Functions.
    functions = _reject_reparse(Path(__file__).resolve().parent.parent / 'functions')
    sys.path.insert(0, str(functions))
    from p4.portable_review import parse_start_url
    scope = parse_start_url(start_url)
    if scope['application_id'] != 'p4-anf-hco-review':
        raise ValueError('UNSUPPORTED_EMPLOYEE_REVIEW_LINK')
    env = os.environ if environ is None else environ
    token = env.get('P4_ANF_LOCAL_TOOL_BEARER', '')
    if not isinstance(token, str) or not token or any(not 33 <= ord(c) <= 126 for c in token):
        raise ValueError('P4_LOCAL_TOOL_CONFIGURATION_REQUIRED')
    local = env.get('LOCALAPPDATA', '')
    if not isinstance(local, str) or not local or not Path(local).is_absolute():
        raise ValueError('EMPLOYEE_DATA_LOCATION_REQUIRED')
    root = _reject_reparse(Path(local) / 'OpsPlatformAgent' / 'p4-review')
    # This sibling directory cannot adopt, unlock or overwrite the basic device data.
    root = ensure_data(root, review_profiles=True)
    if runner is None:
        from p4.review_employee import run_review_employee
        runner = run_review_employee
    previous = {}
    if stop is None:
        stop = Event()
        if current_thread() is main_thread():
            for number in (signal.SIGINT, signal.SIGTERM):
                previous[number] = signal.signal(number, lambda *_: stop.set())
    try:
        options = {} if approved_verifier is None else {"approved_verifier": approved_verifier}
        return runner(start_url, portal_origin=SIT_ORIGIN, root=root, local_token=token, stop=stop, **options)
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def read_approval(stream):
    line = stream.readline(46)
    if not re.fullmatch(r"[a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048]\n", line):
        raise ValueError("INVALID_APPROVAL_PIPE")
    return line[:-1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--review-url', required=True)
    parser.add_argument('--read-approval', action='store_true')
    args = parser.parse_args()
    from review_link import validate_native_review_link
    validate_native_review_link(args.review_url)
    from importlib.metadata import version
    if sys.version_info[:3] != (3, 12, 10) or version('playwright') != '1.63.0' or not (sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode):
        return 1
    approval = read_approval(sys.stdin) if args.read_approval else None
    stop = Event()
    def input_control():
        while True:
            line = sys.stdin.readline(16)
            if not line or line == 'STOP\n':
                stop.set(); return
    Thread(target=input_control, daemon=True).start()
    print(json.dumps({'event':'CHILD_READY'}), flush=True)
    try:
        launch_review_link(args.review_url, stop=stop, approved_verifier=approval)
    except Exception as error:
        event = 'CHILD_STOP_UNKNOWN' if isinstance(error, ValueError) and str(error) in {'LOCAL_REVIEW_STOP_UNKNOWN', 'REVIEW_PROFILE_STOP_UNKNOWN'} else 'CHILD_REJECTED'
        print(json.dumps({'event':event}), flush=True)
        if event == 'CHILD_STOP_UNKNOWN':
            preserve_unknown_stop(args.review_url)
        return 1
    print(json.dumps({'event':'CHILD_FINISHED'}), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
