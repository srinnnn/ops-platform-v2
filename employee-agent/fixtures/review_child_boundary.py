"""Immutable test-only child entry; never included in a production candidate."""
from pathlib import Path
import json
import os
import socket
import sys
import subprocess
from threading import Event
from time import monotonic, sleep
from unittest.mock import patch
CODE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(Path(__file__).resolve().parent), str(CODE / 'functions'), str(CODE.parent / 'vendor')]
import httpx
import review_child_original


def synthetic_authority(scope, portal, worker_root, origin, token, stop, **options):
    # Exercise the actual authenticated owned HTTP listener. No Core/merchant
    # request is possible because this whole authority boundary is synthetic.
    assert portal == 'https://rscsiyu-sit.baozun.com'
    assert scope['task_id'] == 'synthetic-task'
    from urllib.parse import urlsplit
    with httpx.Client(base_url=origin, trust_env=False) as client:
        assert client.get('/api/review-capabilities').status_code == 401
        headers = {'Authorization': 'Bearer ' + token}
        assert client.get('/api/review-capabilities', headers=headers).status_code == 200
        for route in ('/daily', '/api/daily-capabilities', '/static/daily.js'):
            assert client.get(route, headers=headers).status_code == 404
    synthetic_authority.port = urlsplit(origin).port


if __name__ == '__main__':
    from review_link import validate_native_review_link
    scope = validate_native_review_link(sys.argv[-1])
    if scope['task_id'] in ('synthetic-stop-unknown', 'synthetic-marker-failure'):
        # Only this TEST_ONLY payload can inject a slow synthetic browser and
        # denied remote authority. Neither Core nor a merchant can be reached.
        boundary = Path(os.environ['LOCALAPPDATA']) / 'native-boundary'
        boundary.mkdir()
        class HangingBrowser:
            def __init__(self, *args, **kwargs):
                self.stopping = Event()
                self.child = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', 'import time;time.sleep(90)'],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                (boundary / 'browser-pid').write_text(str(self.child.pid))
            def close(self):
                (boundary / 'close-entered').write_text('yes')
                until = monotonic() + 45
                while not (boundary / 'release-close').exists() and monotonic() < until:
                    sleep(.02)
                self.child.terminate(); self.child.wait(5)
                (boundary / 'close-finished').write_text('yes')
        from p4.review_employee import run_review_employee
        original_launch = review_child_original.launch_review_link
        def launch(value, **kwargs):
            def run(*args, **options):
                return run_review_employee(*args, **options, browser_factory=HangingBrowser,
                    browser_open=lambda _:True, transport=httpx.MockTransport(lambda _:httpx.Response(403)), shutdown_timeout=.5)
            return original_launch(value, **kwargs, runner=run)
        original_open = Path.open
        def opened(path, *args, **kwargs):
            if scope['task_id'] == 'synthetic-marker-failure' and path.name == '.review-stop-unknown':
                raise PermissionError('synthetic marker disk failure')
            return original_open(path, *args, **kwargs)
        with patch.object(review_child_original, 'launch_review_link', side_effect=launch), patch.object(Path, 'open', opened):
            raise SystemExit(review_child_original.main())
    with patch('p4.review_employee.start_portable_review', side_effect=synthetic_authority):
        result = review_child_original.main()
    if result == 0:
        with socket.socket() as probe:
            closed = probe.connect_ex(('127.0.0.1', synthetic_authority.port)) != 0
        assert closed
        destination = Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/p4-review/synthetic-native-http-evidence.json'
        destination.write_text(json.dumps({'synthetic_authority': True, 'merchant_accessed': False, 'core_accessed': False,
            'auth_required': True, 'p1_routes_rejected': True, 'socket_closed': True, 'child_pid': os.getpid()}), encoding='utf-8')
    raise SystemExit(result)
