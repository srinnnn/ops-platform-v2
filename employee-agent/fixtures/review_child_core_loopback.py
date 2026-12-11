"""LOCAL_SYNTHETIC_TEST_ONLY: immutable child, real local Core/P4 protocol.

Never use this entry in a production package. Only merchant reads and the
installed SIT origin are replaced; no authority/Worker/HTTP response is mocked.
"""
from datetime import datetime, timedelta
from pathlib import Path
from threading import Event
from urllib.parse import parse_qsl, urlsplit
from unittest.mock import patch
import json
import os
import socket
import sys
import traceback

SOURCE = Path(__file__).name == 'review_child_core_loopback.py'
if SOURCE:
    CODE = Path(__file__).resolve().parents[2]
    sys.path[:0] = [str(CODE/'employee-agent'), str(CODE/'functions')]
    sys.path.append(str(Path(sys.executable).resolve().parents[1]/'vendor'))
    import review_child as original
else:
    CODE = Path(__file__).resolve().parents[1]
    sys.path[:0] = [str(Path(__file__).resolve().parent), str(CODE/'functions'), str(CODE.parent/'vendor')]
    import review_child_original as original

import httpx
from private_data import ensure_private_data_dir
from review_link import validate_native_review_link
from p4.review_employee import run_review_employee
from p4.tools.anf.anf.domain import Activity, SHANGHAI, store_for_brand
from p4.tools.anf.anf.pioneer import ProductPage


def main():
    scope = validate_native_review_link(sys.argv[-1])
    private = ensure_private_data_dir(Path(os.environ['LOCALAPPDATA'])/'native-four-end-fixture', allow_create=False)
    cfg = json.loads((private/'settings.json').read_text(encoding='utf-8'))
    assert cfg['mode'] == 'LOCAL_SYNTHETIC_TEST_ONLY' and cfg['scope'] == scope
    portal = urlsplit(cfg['portal_origin'])
    assert portal.scheme == 'https' and portal.hostname == '127.0.0.1' and portal.port
    assert not (portal.username or portal.password or portal.path or portal.query or portal.fragment)
    ca = private/'core-ca.pem'
    assert ca.is_file() and not ca.is_symlink()
    events, instances, ports, failures = [], [], [], []
    real_client = httpx.Client

    def client(*args, **kwargs):
        target = urlsplit(str(kwargs.get('base_url', args[0] if args else '')))
        if target.scheme == 'https':
            assert (target.scheme, target.netloc) == (portal.scheme, portal.netloc)
            kwargs['transport'] = httpx.HTTPTransport(verify=str(ca))
        else:
            assert target.scheme == 'http' and target.hostname == '127.0.0.1' and target.port
        return real_client(*args, **kwargs)

    class Merchant:
        def __init__(self, profile):
            profile.mkdir(parents=True, exist_ok=True)
            self.evidence, self.product_progress, self.stage = [], {}, 'LOCAL_SYNTHETIC_TEST_ONLY'
            self.stopping, self.closed, self.control_closed = Event(), False, False
            self.at = datetime.now(SHANGHAI)
            instances.append(self)
        def set_brand(self, brand):
            assert brand == cfg['brand']
            self.brand = brand
        def begin(self, *args):
            pass
        def connect(self):
            events.append('MERCHANT_SYNTHETIC_CONNECTED')
            return dict(status='CONNECTED', brand=self.brand, store=store_for_brand(self.brand))
        def activity(self, aid):
            return Activity(aid, '本机合成活动', '生效中', self.at-timedelta(hours=1),
                self.at+timedelta(hours=1), '合成标签', (store_for_brand(self.brand),))
        def collect_products(self, aid, progress, source, on_page):
            events.append('MERCHANT_SYNTHETIC_PRODUCTS_READ')
            values = cfg['activity_codes']
            on_page(ProductPage(1, len(values), tuple(values), source, 'a'*64, 0,
                self.at.isoformat(), aid, store_for_brand(self.brand)))
            return self.activity(aid), list(values)
        def collect_activities(self, *args):
            return [self.activity(aid).public() for aid in cfg['activities']]
        def read_activity(self, aid, *args):
            return self.activity(aid), None
        def close_review_control(self):
            self.control_closed = True
        def close(self):
            self.closed = True

    def approve(connect):
        parsed = urlsplit(connect)
        assert (parsed.scheme, parsed.netloc, parsed.path) == (portal.scheme, portal.netloc, '/p4/connect')
        request = dict(parse_qsl(parsed.fragment, strict_parsing=True))
        assert {key: request[key] for key in scope} == scope
        assert set(request) == set(scope)|{'code_challenge'}
        with client(base_url=cfg['portal_origin'], trust_env=False) as control:
            response = control.post('/api/core/v1/automation/my-review-session-grants', json=request,
                headers={'Cookie': cfg['cookie'], 'Origin': cfg['portal_origin'], 'X-CSRF-Token': 'fixture-csrf'})
            assert response.status_code == 200
        events.append('CORE_REAL_GRANT_APPROVED')
        return True

    run_original = original.launch_review_link
    stop_holder = []
    def remember(error):
        failures.append(dict(type=type(error).__name__,
            code=str(error) if isinstance(error, ValueError) and str(error).isidentifier() else None,
            stack=[dict(file=Path(frame.filename).name, line=frame.lineno, function=frame.name)
                   for frame in traceback.extract_tb(error.__traceback__)]))
    def launch(value, **options):
        def run(start_url, *, portal_origin, **runtime):
            assert portal_origin == 'https://rscsiyu-sit.baozun.com'
            stop_holder.append(runtime['stop'])
            # This replacement is immutable TEST_ONLY code, absent from release.
            try:
                return run_review_employee(start_url, portal_origin=cfg['portal_origin'], **runtime,
                    browser_factory=Merchant, browser_open=approve,
                    transport=httpx.HTTPTransport(verify=str(ca)))
            except Exception as error:
                remember(error)
                raise
        return run_original(value, **options, runner=run)

    def capture_owned_origin(start_scope, origin, worker_root, local_origin, token, stop, **options):
        # Observe the owned HTTP boundary while forwarding the original function.
        ports.append(urlsplit(local_origin).port)
        with client(base_url=local_origin, trust_env=False) as local:
            assert local.get('/api/review-capabilities').status_code == 401
            headers = {'Authorization': 'Bearer '+token}
            assert local.get('/api/review-capabilities', headers=headers).status_code == 200
            for route in ('/daily', '/api/daily-capabilities', '/static/daily.js'):
                assert local.get(route, headers=headers).status_code == 404
        return portable_original(start_scope, origin, worker_root, local_origin, token, stop, **options)

    from p4.review_employee import start_portable_review as portable_original
    from p4.pilot_worker import run_af_hco_review_assignment as assignment_original
    def observe_assignment(*args, **kwargs):
        try:
            return assignment_original(*args, **kwargs)
        except Exception as error:
            remember(error)
            stop_holder[-1].set()
            raise
    with patch.object(original, 'launch_review_link', side_effect=launch), \
            patch('p4.review_employee.start_portable_review', side_effect=capture_owned_origin), \
            patch('p4.pilot_worker.run_af_hco_review_assignment', side_effect=observe_assignment), \
            patch('httpx.Client', side_effect=client):
        result = original.main()
    stopped = []
    for port in ports:
        with socket.socket() as probe:
            stopped.append(probe.connect_ex(('127.0.0.1', port)) != 0)
    evidence = dict(mode='LOCAL_SYNTHETIC_TEST_ONLY', source_run=SOURCE, result=result,
        scope=scope, events=events, failures=failures, core_accessed='CORE_REAL_GRANT_APPROVED' in events,
        synthetic_merchant=True, merchant_accessed=False, installed_runtime=False, packaged_child=not SOURCE,
        browser_closed=bool(instances) and all(browser.closed and browser.control_closed for browser in instances),
        owned_socket_closed=bool(stopped) and all(stopped), p1_routes_rejected=True)
    (private/'child-evidence.json').write_text(json.dumps(evidence, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    assert result == 0 and evidence['browser_closed'] and evidence['owned_socket_closed']
    return result


if __name__ == '__main__':
    raise SystemExit(main())
