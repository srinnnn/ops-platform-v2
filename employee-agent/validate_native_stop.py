"""Temporary real installed parent/child stop-boundary verification, TEST_ONLY."""
import ctypes
import json
import msvcrt
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from time import monotonic, sleep

sys.path.insert(0, str(Path(__file__).resolve().parent / 'packaging'))
from installer import install

AF = 'e4df136a99874a164cf5910e8f8921c9'


def lock_available(profile):
    with (profile / '.review-employee.lock').open('r+b') as stream:
        try:
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
        return True


def validate(output):
    output = Path(output)
    manifest = json.loads((output/'build-manifest.json').read_text())
    assert manifest['mode'] == 'LOCAL_SYNTHETIC_TEST_ONLY'
    cases = []
    for fail in (False, True):
        with tempfile.TemporaryDirectory(prefix='ops-native-stop-') as folder:
            root = Path(folder); installed = root/'install'; local = root/'user'; temporary = root/'tmp'; temporary.mkdir()
            install(output/'release/agent.exe', installed)
            env = {k:v for k,v in os.environ.items() if k.upper() in {'SYSTEMROOT','WINDIR','COMSPEC','PATH','PROGRAMFILES','PROGRAMFILES(X86)','COMMONPROGRAMFILES','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE'}}
            env.update(OPS_REVIEW_SYNTHETIC_HEADLESS='1', LOCALAPPDATA=str(local), APPDATA=str(local/'Roaming'), USERPROFILE=str(local), TEMP=str(temporary), TMP=str(temporary), P4_ANF_LOCAL_TOOL_BEARER='synthetic-native-only')
            task = 'synthetic-marker-failure' if fail else 'synthetic-stop-unknown'
            url = 'ops-p4-review://start?brand_id='+AF+'&application_id=p4-anf-hco-review&task_id='+task
            boundary = local/'native-boundary'; profile = local/'OpsPlatformAgent/p4-review'/AF
            process = subprocess.Popen([str(installed/'agent.exe'),'--review-url',url], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            child_handle = browser_handle = None
            kernel = ctypes.windll.kernel32
            try:
                deadline = monotonic()+60
                while not (boundary/'close-entered').exists() and monotonic()<deadline:
                    sleep(.05)
                assert (boundary/'close-entered').exists(), 'synthetic browser close not reached'
                logs = local/'OpsPlatformAgent/p4-review/launches'
                deadline = monotonic()+10
                while process.poll() is None and monotonic()<deadline:
                    sleep(.05)
                assert process.poll() == 1, 'parent must safely return UNKNOWN without killing retained child'
                records = [json.loads(line) for line in next(logs.glob('*.jsonl')).read_text().splitlines()]
                assert records[-1]['event']=='STOP_UNKNOWN'
                assert not any(item['event']=='EXITED' for item in records)
                child_pid = next(item['pid'] for item in records if item['event']=='STARTED')
                child_handle = kernel.OpenProcess(0x00100000, False, child_pid)
                browser_handle = kernel.OpenProcess(0x00100000, False, int((boundary/'browser-pid').read_text()))
                assert child_handle and browser_handle
                assert kernel.WaitForSingleObject(child_handle, 0)==258 and kernel.WaitForSingleObject(browser_handle, 0)==258
                assert not lock_available(profile), 'original OS profile lock must remain held'
                marker = profile/'.review-stop-unknown'
                assert marker.exists() != fail
                if not fail:
                    assert marker.read_text()=='LOCAL_REVIEW_STOP_UNKNOWN\n'
                (boundary/'release-close').write_text('release own synthetic browser')
                assert kernel.WaitForSingleObject(child_handle, 15000)==0
                assert kernel.WaitForSingleObject(browser_handle, 1000)==0
                assert (boundary/'close-finished').exists() and lock_available(profile)
                text=next(logs.glob('*.jsonl')).read_text()
                assert url not in text and 'synthetic-native-only' not in text
                cases.append({'case':'marker_write_failed' if fail else 'marker_persisted', 'parent_exit':1,
                    'child_retained_until_browser_closed':True,'profile_locked_while_browser_alive':True,
                    'persistent_quarantine':not fail,'no_false_exit_proof':True,'no_url_or_secret_logged':True})
            finally:
                # Even an assertion before close() begins must leave this
                # test-owned retained child enough time to stop its browser.
                deadline=monotonic()+15
                while not boundary.exists() and monotonic()<deadline and process.poll() is None:
                    sleep(.05)
                if boundary.exists():
                    (boundary/'release-close').write_text('cleanup own synthetic browser')
                if child_handle is None:
                    journals=list((local/'OpsPlatformAgent/p4-review/launches').glob('*.jsonl'))
                    if journals:
                        rows=[json.loads(line) for line in journals[0].read_text().splitlines()]
                        children=[item['pid'] for item in rows if item['event']=='STARTED']
                        if children:
                            child_handle=kernel.OpenProcess(0x00100000, False, children[0])
                if process.poll() is None:
                    process.wait(40)
                if child_handle:
                    kernel.WaitForSingleObject(child_handle, 45000);kernel.CloseHandle(child_handle)
                if browser_handle:
                    kernel.WaitForSingleObject(browser_handle, 5000);kernel.CloseHandle(browser_handle)
    evidence = {'status':'PASSED_LOCAL_SYNTHETIC_ONLY','client_sha256':manifest['client_sha256'],
        'payload_sha256':manifest['payload_sha256'],'cases':cases,'company_accessed':False,'real_browser_used':False,'real_user_profile_modified':False}
    (output/'native-stop-evidence.json').write_text(json.dumps(evidence,indent=2)+'\n',encoding='utf-8')
    return evidence


if __name__ == '__main__':
    print(json.dumps(validate(sys.argv[1])))
