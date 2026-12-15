"""Native 1.65 client delegates P4 only to its verified independent 1.63 process."""
import json
from contextlib import contextmanager
import os
from pathlib import Path
import subprocess
import sys
from datetime import datetime, timezone
from threading import Lock, Thread
from time import monotonic, perf_counter, sleep
from uuid import uuid4

from review_link import BRANDS, validate_native_review_link
from review_payload import DIRECTORY, payload_slot, reject_path, verify_payload
from review_payload_metadata import MANIFEST_SHA256


class StartFailure(Exception):
    """A known failure before starting any child or sending its approval."""


class StartAttempts:
    def __init__(self, stop, publish):
        self.stop = stop
        self.publish = publish
        self.retries = 0

    def attempt(self, operation, *args, **kwargs):
        # Only read-only checks and Windows CreateProcess, never a running review.
        while True:
            if self.stop is not None and self.stop.is_set():
                raise StartFailure('cancelled')
            try:
                return operation(*args, **kwargs)
            except OSError as error:
                code = getattr(error, 'winerror', None)
                if code in (2, 3, 5):
                    raise StartFailure('missing' if code != 5 else 'denied') from None
                if code not in (32, 33, 170, 1450, 1455):
                    raise
                if self.retries == 3:
                    raise StartFailure('locked' if code in (32, 33) else 'resources') from None
                delay = 2 ** self.retries
                self.retries += 1
                if self.publish:
                    self.publish('retry' + str(self.retries))
                if self.stop is None:
                    sleep(delay)
                elif self.stop.wait(delay):
                    raise StartFailure('cancelled') from None


def _lock_file(path):
    import msvcrt
    owner = reject_path(path).open('a+b')
    try:
        owner.seek(0)
        msvcrt.locking(owner.fileno(), msvcrt.LK_NBLCK, 1)
        return owner
    except OSError:
        owner.close()
        raise RuntimeError('LOCAL_REVIEW_IN_PROGRESS') from None


def _check_profiles(data):
    for brand in BRANDS:
        directory = reject_path(data / brand)
        if reject_path(directory / '.review-stop-unknown').exists():
            raise RuntimeError('LOCAL_REVIEW_STOP_UNKNOWN')
        lock = reject_path(directory / '.review-employee.lock')
        if lock.exists():
            _lock_file(lock).close()


def reserve_dispatch():
    local = Path(os.environ.get('LOCALAPPDATA', ''))
    if not local.is_absolute():
        raise RuntimeError('EMPLOYEE_DATA_LOCATION_REQUIRED')
    data = reject_path(local / 'OpsPlatformAgent/p4-review')
    if not data.exists():
        from private_data import ensure_private_data_dir
        data = ensure_private_data_dir(data, review_profiles=True)
    logs = reject_path(data / 'launches')
    logs.mkdir(exist_ok=True)
    owner = _lock_file(logs / 'review.lock')
    try:
        _check_profiles(data)
        return owner
    except BaseException:
        owner.close()
        raise


@contextmanager
def _dispatch_owner(logs, reservation=None):
    path = reject_path(logs / 'review.lock')
    if reservation is not None:
        if reservation.closed or not os.path.samestat(os.fstat(reservation.fileno()), path.stat()):
            raise RuntimeError('LOCAL_REVIEW_IN_PROGRESS')
        yield
        return
    with _lock_file(path):
        yield


def launch_review_link(start_url, *, installation=None, expected_manifest=MANIFEST_SHA256, environ=None, process_factory=None, approved_verifier=None, stop=None, reservation=None, attempts=None):
    launch_started = perf_counter()
    launch_started_at = datetime.now(timezone.utc).isoformat()
    validate_native_review_link(start_url)
    if approved_verifier is not None:
        from sit_device_client import _valid_proof
        if not _valid_proof(approved_verifier):
            raise ValueError("INVALID_APPROVAL_PIPE")
    env = dict(os.environ if environ is None else environ)
    local = env.get('LOCALAPPDATA', '')
    if not local or not Path(local).is_absolute():
        raise ValueError('EMPLOYEE_DATA_LOCATION_REQUIRED')
    installation = Path(installation) if installation is not None else Path(sys.executable).parent if getattr(sys, 'frozen', False) else Path(__file__).resolve().parent.parent
    payload = reject_path(installation / DIRECTORY / payload_slot(expected_manifest))
    verification_started = perf_counter()
    attempts = attempts or StartAttempts(stop, None)
    attempts.attempt(verify_payload, payload, expected_manifest)
    verification_seconds = perf_counter() - verification_started
    from private_data import ensure_private_data_dir
    data = ensure_private_data_dir(Path(local) / 'OpsPlatformAgent/p4-review', review_profiles=True)
    logs = data / 'launches'; logs.mkdir(exist_ok=True)
    destination = reject_path(logs / (uuid4().hex + '.jsonl'))
    # Manual protocol launches have their own parent process. Serialize them
    # with automatic starts before either parent can create a child.
    with _dispatch_owner(logs, reservation), destination.open('x', encoding='utf-8') as journal:
        _check_profiles(data)
        journal_lock = Lock()
        def record(event, **fields):
            with journal_lock:
                journal.write(json.dumps({'event': event, 'at': datetime.now(timezone.utc).isoformat(),
                    'launch_elapsed_seconds': round(perf_counter() - launch_started, 6), **fields}, sort_keys=True) + '\n')
                journal.flush(); os.fsync(journal.fileno())
        argv = [str(payload / 'runtime/python.exe'), '-I', '-S', '-B', str(payload / 'code/employee-agent/review_child.py'), '--review-url', start_url]
        if approved_verifier is not None:
            argv.append('--read-approval')
        from review_configuration import child_environment
        child_env = child_environment(env)
        record('STARTING', launch_started_at=launch_started_at,
               payload_verification_seconds=round(verification_seconds, 6))
        if stop is not None and stop.is_set():
            raise ValueError('LOCAL_REVIEW_CANCELLED')
        if process_factory is None:
            def process_factory(*args, **kwargs):
                return attempts.attempt(subprocess.Popen, *args, **kwargs)
        process = process_factory(argv, cwd=str(payload), env=child_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding='utf-8', errors='strict', close_fds=True, creationflags=subprocess.CREATE_NO_WINDOW)
        record('STARTED', pid=process.pid)
        events = []
        unreadable = []
        def drain():
            try:
                read_events()
            except Exception:
                unreadable.append(True)
        def read_events():
            for raw in iter(lambda: process.stdout.readline(8193), ''):
                try:
                    event = json.loads(raw)
                    if set(event) == {'event'} and event['event'] in ('CHILD_READY', 'CHILD_FINISHED', 'CHILD_REJECTED', 'CHILD_STOP_UNKNOWN'):
                        record(event['event'])
                        events.append(event['event'])
                    else:
                        unreadable.append(True)
                except (ValueError, TypeError):
                    unreadable.append(True)
        reader = Thread(target=drain, daemon=True); reader.start()
        try:
            if approved_verifier is not None:
                process.stdin.write(approved_verifier + '\n')
                process.stdin.flush()
            unknown_deadline = None
            while process.poll() is None:
                if 'CHILD_STOP_UNKNOWN' in events:
                    if unknown_deadline is None:
                        unknown_deadline = monotonic() + 3
                    elif monotonic() >= unknown_deadline:
                        record('CHILD_STOP_UNKNOWN')
                        record('STOP_UNKNOWN', pid=process.pid)
                        # Child retains the real lock if disk quarantine failed.
                        # Neither exit code nor killing it proves browser stop.
                        raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
                if stop is not None and stop.is_set():
                    raise InterruptedError
                sleep(.1)
        except (InterruptedError, KeyboardInterrupt, SystemExit):
            record('STOP_REQUESTED')
            try:
                process.stdin.write('STOP\n'); process.stdin.flush()
            except (OSError, ValueError):
                pass
            until = monotonic() + 25
            while process.poll() is None and monotonic() < until:
                sleep(.1)
            if process.poll() is None:
                record('STOP_UNKNOWN', pid=process.pid)
                raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN') from None
        finally:
            process.stdin.close()
        reader.join(timeout=3)
        if reader.is_alive():
            record('STOP_UNKNOWN', pid=process.pid)
            raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
        record('EXITED', pid=process.pid, code=process.returncode)
        if unreadable or 'CHILD_STOP_UNKNOWN' in events:
            raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
        _check_profiles(data)
        if process.returncode == 1 and events == ['CHILD_READY', 'CHILD_REJECTED']:
            raise ValueError('LOCAL_REVIEW_CHILD_REJECTED')
        if process.returncode != 0 or events != ['CHILD_READY', 'CHILD_FINISHED']:
            raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
        return 0
