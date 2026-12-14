"""Native 1.65 client delegates P4 only to its verified independent 1.63 process."""
import json
import os
from pathlib import Path
import subprocess
import sys
from datetime import datetime, timezone
from threading import Lock, Thread
from time import monotonic, perf_counter, sleep
from uuid import uuid4

from review_link import validate_native_review_link
from review_payload import DIRECTORY, payload_slot, reject_path, verify_payload
from review_payload_metadata import MANIFEST_SHA256


def launch_review_link(start_url, *, installation=None, expected_manifest=MANIFEST_SHA256, environ=None, process_factory=subprocess.Popen, approved_verifier=None, stop=None):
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
    verify_payload(payload, expected_manifest)
    verification_seconds = perf_counter() - verification_started
    from private_data import ensure_private_data_dir
    data = ensure_private_data_dir(Path(local) / 'OpsPlatformAgent/p4-review', review_profiles=True)
    from review_configuration import installed_review_environment
    env = installed_review_environment(data, env)
    logs = data / 'launches'; logs.mkdir(exist_ok=True)
    destination = reject_path(logs / (uuid4().hex + '.jsonl'))
    with destination.open('x', encoding='utf-8') as journal:
        journal_lock = Lock()
        def record(event, **fields):
            with journal_lock:
                journal.write(json.dumps({'event': event, 'at': datetime.now(timezone.utc).isoformat(),
                    'launch_elapsed_seconds': round(perf_counter() - launch_started, 6), **fields}, sort_keys=True) + '\n')
                journal.flush(); os.fsync(journal.fileno())
        argv = [str(payload / 'runtime/python.exe'), '-I', '-S', '-B', str(payload / 'code/employee-agent/review_child.py'), '--review-url', start_url]
        if approved_verifier is not None:
            argv.append('--read-approval')
        allowed = {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
                   'COMMONPROGRAMFILES', 'COMSPEC', 'PATH', 'P4_ANF_LOCAL_TOOL_BEARER', 'ANF_P4_STOP_SIGNERS_JSON'}
        child_env = {k:v for k,v in env.items() if k.upper() in allowed}
        child_env['PYTHONDONTWRITEBYTECODE'] = '1'
        record('STARTING', launch_started_at=launch_started_at,
               payload_verification_seconds=round(verification_seconds, 6))
        if stop is not None and stop.is_set():
            raise ValueError('LOCAL_REVIEW_CANCELLED')
        process = process_factory(argv, cwd=str(payload), env=child_env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding='utf-8', errors='strict', close_fds=True, creationflags=subprocess.CREATE_NO_WINDOW)
        record('STARTED', pid=process.pid)
        events = []
        def drain():
            for raw in iter(lambda: process.stdout.readline(8193), ''):
                try:
                    event = json.loads(raw)
                    if set(event) == {'event'} and event['event'] in ('CHILD_READY', 'CHILD_FINISHED', 'CHILD_REJECTED', 'CHILD_STOP_UNKNOWN'):
                        record(event['event'])
                        events.append(event['event'])
                except (ValueError, TypeError):
                    pass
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
        if process.returncode != 0 or events != ['CHILD_READY', 'CHILD_FINISHED']:
            raise ValueError('LOCAL_REVIEW_CHILD_REJECTED')
        return 0
