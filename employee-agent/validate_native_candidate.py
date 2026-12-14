"""Artifact acceptance only; preserve failed owned runs, never kill on timeout."""
import json
import math
from datetime import datetime
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from time import monotonic

sys.path.insert(0, str(Path(__file__).resolve().parent/'packaging'))
from installer import install, digest
from source_candidate import PRESERVED_AF_MANIFEST
from native_review_build import verify_approved_payload
from review_payload import verify_payload

URL = 'ops-p4-review://start?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&task_id=synthetic-task'
EVENTS = {'STARTING', 'STARTED', 'CHILD_READY', 'CHILD_FINISHED', 'CHILD_REJECTED', 'CHILD_STOP_UNKNOWN', 'STOP_UNKNOWN', 'EXITED'}


def _run_owned_process(argv, env, timeout, started):
    # Application output is unused: do not turn pipe EOF into an exit condition.
    # Popen.wait(), unlike subprocess.run(), never kills a process on timeout.
    process = subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    started(process)
    process.wait(timeout=timeout)
    return process


def _journal_snapshot(profile):
    records, rejected = [], 0
    if profile is None:
        return records, rejected
    for path in sorted((profile/'OpsPlatformAgent/p4-review/launches').glob('*.jsonl')):
        try:
            lines = path.read_text(encoding='utf-8').splitlines()
        except (OSError, UnicodeError):
            rejected += 1
            continue
        for line in lines:
            try:
                row = json.loads(line)
                if (not isinstance(row, dict) or row.get('event') not in EVENTS
                        or set(row)-{'event', 'pid', 'code', 'at', 'launch_started_at', 'launch_elapsed_seconds', 'payload_verification_seconds'}
                        or any(type(row[key]) is not int for key in ('pid', 'code') if key in row)):
                    raise ValueError('unsafe journal record')
                for key in ('at', 'launch_started_at'):
                    if key in row:
                        if not isinstance(row[key], str) or len(row[key]) > 40 or datetime.fromisoformat(row[key]).tzinfo is None:
                            raise ValueError('unsafe journal timestamp')
                for key in ('launch_elapsed_seconds', 'payload_verification_seconds'):
                    if key in row and (type(row[key]) not in (int, float) or not math.isfinite(row[key]) or row[key] < 0):
                        raise ValueError('unsafe journal duration')
                records.append(row)
            except (ValueError, TypeError):
                rejected += 1
    return records, rejected


def validate(output, *, synthetic=False, evidence_path=None):
    output = Path(output)
    destination = Path(evidence_path) if evidence_path is not None else output/'native-lifecycle-evidence.json'
    if evidence_path is not None and not destination.is_absolute():
        raise ValueError('ABSOLUTE_EVIDENCE_PATH_REQUIRED')
    # Never overwrite a previous acceptance attempt, even a stale RUNNING one.
    with destination.open('x', encoding='utf-8') as reserved:
        reserved.write('{"status":"RUNNING_LOCAL_ONLY","phase":"INITIALIZING"}\n')
    manifest, outcomes, processes = {}, [], []
    functions_file_count = None
    root = profile = None
    phase = 'INITIALIZING'
    journal_cache, rejected_cache = [], 0

    def publish(status, *, error=None):
        nonlocal journal_cache, rejected_cache
        if profile is not None and profile.exists():
            journal_cache, rejected_cache = _journal_snapshot(profile)
        records, rejected = journal_cache, rejected_cache
        observed = []
        for process in processes:
            code = process.poll()
            observed.append({'pid': process.pid, 'exit': code, 'stop': 'UNKNOWN' if code is None else 'EXITED'})
        receipt = {'status': status, 'phase': phase,
            'candidate_version': manifest.get('version'), 'mode': manifest.get('mode'),
            'client_sha256': manifest.get('client_sha256'), 'payload_sha256': manifest.get('payload_sha256'),
            'installer_sha256': manifest.get('installer_sha256'), 'company_accessed': False,
            'registry_modified': False, 'real_profile_modified': False,
            'functions_delivery': 'AF_HCO_REVIEW_ONLY', 'functions_file_count': functions_file_count,
            'temporary_directory': str(root) if root is not None else None,
            'workspace_retained': root is not None and root.exists(),
            'observed_processes': observed,
            'child_journal': records, 'unreadable_or_unsafe_journal_records': rejected,
            'outcomes': outcomes}
        if error is not None:
            # No raw exception/argv/URL/subprocess output or credentials.
            receipt['failure'] = 'TIMEOUT' if isinstance(error, subprocess.TimeoutExpired) else type(error).__name__
        destination.write_text(json.dumps(receipt, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
        return receipt

    try:
        manifest = json.loads((output/'build-manifest.json').read_text())
        assert (manifest['mode'] == 'LOCAL_SYNTHETIC_TEST_ONLY') == synthetic
        assert digest(output/'release/agent.exe') == manifest['client_sha256']
        payload = output/'release/review-payloads'/manifest['payload_sha256'][:16]
        declaration = json.loads((payload/'package-manifest.json').read_text())
        assert declaration['functions_delivery'] == 'AF_HCO_REVIEW_ONLY'
        if synthetic:
            assert declaration['mode']=='LOCAL_SYNTHETIC_TEST_ONLY'
            assert declaration['preserved_af_manifest_sha256']==PRESERVED_AF_MANIFEST
            declaration=verify_payload(payload,manifest['payload_sha256'])
        else:
            declaration=verify_approved_payload(payload)
        functions_file_count=sum(entry['path'].startswith('code/functions/') for entry in declaration['files'])
        root = Path(tempfile.mkdtemp(prefix='ops-native-pair-'))
        phase = 'INSTALLING'; publish('RUNNING_LOCAL_ONLY')
        installed = root/'installed'
        assert install(output/'release/agent.exe', installed) == '安装完成'
        assert install(output/'release/agent.exe', installed) == '已安装'
        profile = root/'synthetic-user'; temporary = root/'process-temp'; temporary.mkdir()
        allowed = {'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'}
        env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
        env.update(OPS_REVIEW_SYNTHETIC_HEADLESS='1', LOCALAPPDATA=str(profile), APPDATA=str(profile/'Roaming'), USERPROFILE=str(profile), TEMP=str(temporary), TMP=str(temporary))
        if synthetic:
            env['P4_ANF_LOCAL_TOOL_BEARER'] = 'synthetic-local-only-never-a-real-key'

        def events():
            return sorted((profile/'OpsPlatformAgent/p4-review/launches').glob('*.jsonl'))

        def run(value, timeout):
            def started(process):
                processes.append(process)
                publish('RUNNING_LOCAL_ONLY')
            return _run_owned_process([str(installed/'agent.exe'), '--review-url', value], env, timeout, started)

        for index, bad in enumerate(['', URL.replace('synthetic-task', ''), URL+'&task_id=other', URL.replace('p4-anf-hco-review', 'p1-daily'), URL+'&portal=https://evil.invalid'], 1):
            phase = 'INVALID_SCOPE_'+str(index)
            before = len(events()); start = monotonic()
            result = run(bad, 30)
            assert result.returncode != 0 and len(events()) == before
            outcomes.append({'case': 'invalid_scope', 'exit': result.returncode, 'child_started': False, 'elapsed': round(monotonic()-start, 3)})
            publish('RUNNING_LOCAL_ONLY')
        phase = 'EXPECTED_CHILD'
        result = run(URL, 45)
        assert events(), 'verified native child journal missing'
        records, rejected = _journal_snapshot(profile)
        assert rejected == 0
        names = [row['event'] for row in records]
        outcomes.append({'case': 'child_observed', 'parent_exit': result.returncode, 'events': names})
        publish('RUNNING_LOCAL_ONLY')
        assert names[:2] == ['STARTING', 'STARTED'] and names[-1] == 'EXITED'
        assert 'CHILD_READY' in names
        assert result.returncode == (0 if synthetic else 1)
        assert ('CHILD_FINISHED' in names) == synthetic
        assert ('CHILD_REJECTED' in names) == (not synthetic)
        text = '\n'.join(path.read_text() for path in events())
        assert URL not in text and 'synthetic-local-only-never-a-real-key' not in text
        child_pid = next(row['pid'] for row in records if row['event'] == 'STARTED')
        assert next(row['code'] for row in records if row['event'] == 'EXITED') == (0 if synthetic else 1)
        outcome = {'case': 'synthetic_parent_child' if synthetic else 'missing_existing_local_token',
                   'parent_exit': result.returncode, 'child_pid': child_pid, 'events': names, 'no_url_or_token_in_journal': True}
        if synthetic:
            evidence = json.loads((profile/'OpsPlatformAgent/p4-review/synthetic-native-http-evidence.json').read_text())
            assert evidence['child_pid'] == child_pid and evidence['socket_closed'] and evidence['p1_routes_rejected']
            outcome['http_evidence'] = evidence
        outcomes.append(outcome)
        phase = 'CHANGED_PAYLOAD'
        child = installed/'review-payloads'/manifest['payload_sha256'][:16]/'code/employee-agent/review_child.py'
        child.write_bytes(child.read_bytes()+b'\n# deliberate temporary integrity test\n')
        before = len(events()); result = run(URL, 30)
        assert result.returncode != 0 and len(events()) == before
        outcomes.append({'case': 'changed_payload', 'exit': result.returncode, 'child_started': False})
        assert all(p.poll() is not None for p in processes)
        phase = 'OWNED_WORKSPACE_CLEANUP'; publish('RUNNING_LOCAL_ONLY')
        # Only the exact generated direct child of this OS temporary root may
        # be removed, after all required process/child exit proofs passed.
        assert root.parent.resolve() == Path(tempfile.gettempdir()).resolve()
        assert root.name.startswith('ops-native-pair-') and not root.is_symlink()
        shutil.rmtree(root)
        phase = 'COMPLETE'
        return publish('PASSED_LOCAL_ONLY')
    except BaseException as error:
        # A timeout can leave real profile locks alive: do not kill or delete.
        publish('FAILED_LOCAL_ONLY', error=error)
        raise


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--synthetic', action='store_true')
    parser.add_argument('--evidence', type=Path, help='New absolute receipt path; existing attempts are never overwritten')
    args = parser.parse_args()
    try:
        print(json.dumps(validate(args.output, synthetic=args.synthetic, evidence_path=args.evidence), ensure_ascii=False))
    except BaseException as error:
        print(json.dumps({'status': 'FAILED_LOCAL_ONLY', 'failure': type(error).__name__}), file=sys.stderr)
        raise SystemExit(1)
