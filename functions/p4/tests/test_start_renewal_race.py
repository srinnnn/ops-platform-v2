import threading
from queue import SimpleQueue

import pytest

from p4.agent import Agent
from p4.platform import Store
from p4.runtime import LeasedClient, LocalRuntime


def test_failed_lease_cannot_enqueue_external_handoff():
    client = LeasedClient(None, 'resource', {}, 1)
    mailbox = SimpleQueue()
    client._fail()
    with pytest.raises(RuntimeError, match='LEASE_NOT_CONFIRMED'):
        client.announce_external(mailbox, {'task_id':'task','url':'synthetic'})
    assert mailbox.empty()


def test_external_handoff_is_short_and_does_not_wait_for_consumer():
    client = LeasedClient(None, 'resource', {}, 1)
    mailbox = SimpleQueue()
    client.announce_external(mailbox, {'task_id':'task','url':'synthetic'})
    finished = threading.Event()
    def fail():
        client._fail()
        finished.set()
    thread=threading.Thread(target=fail)
    thread.start()
    assert finished.wait(2), 'lease failure was blocked by a slow consumer'
    thread.join(timeout=2)
    assert mailbox.get_nowait()['task_id']=='task'


def test_external_handoff_serializes_failure_at_enqueue():
    import inspect
    import sys
    client = LeasedClient(None, 'resource', {}, 1)
    mailbox = SimpleQueue()
    attempting = threading.Event()
    lines, first = inspect.getsourcelines(LeasedClient.announce_external)
    put_line = first + next(i for i, line in enumerate(lines) if line.strip() == 'mailbox.put(info)')

    def fail():
        attempting.set()
        client._fail()

    worker = threading.Thread(target=fail)
    def trace(frame, event, arg):
        if frame.f_code is LeasedClient.announce_external.__code__ and event == 'line' and frame.f_lineno == put_line:
            worker.start()
            assert attempting.wait(2), 'failure did not reach handoff'
        return trace

    sys.settrace(trace)
    try:
        client.announce_external(mailbox, {'task_id':'task'})
    finally:
        sys.settrace(None)
        worker.join(timeout=2)
    assert not worker.is_alive() and client.failure.is_set()
    assert mailbox.get_nowait()['task_id'] == 'task'
    with pytest.raises(RuntimeError, match='LEASE_NOT_CONFIRMED'):
        client.announce_external(mailbox, {'task_id':'later'})


def test_external_handoff_rejects_arbitrary_callback():
    client = LeasedClient(None, 'resource', {}, 1)
    with pytest.raises(ValueError, match='EXTERNAL_LAUNCH_MAILBOX_REQUIRED'):
        client.announce_external(lambda info: None, {'task_id':'task'})


@pytest.mark.parametrize('tool', ['anf', 'rapido'])
def test_failed_renewal_after_confirmation_does_not_launch(tmp_path, monkeypatch, tool):
    store = Store(tmp_path)
    task = store.create('user', 'key', {
        'tool': tool, 'brand_id': 'brand', 'application_id': 'p4-review',
        'standard_sha256': 'a' * 64,
    })
    task = store.update({**task, 'state': 'QUEUED', 'execution_id': 'execution'}, task['revision'])
    tid = task['task_id']
    assignment = {'task_id': tid, 'execution_id': 'execution', 'payload_ref': tid,
                  'brand_id': 'brand', 'application_id': 'p4-review',
                  'lease_id': 'lease', 'fencing_token': 1}
    confirmation_reached = threading.Event()
    interrupted = threading.Event()
    invoked = []

    class Client:
        def request(self, method, path, **kwargs):
            if path.endswith('/events'):
                return {'execution_revision': 2}
            if path.endswith('/heartbeats'):
                raise ConnectionError('renewal failed')
            if path.startswith('/automation/resources/'):
                return {'revision': 1}
            raise AssertionError(path)

    runtime = LocalRuntime.__new__(LocalRuntime)
    runtime.cfg = {'resource_id': 'resource', 'tools': {
        'anf': {'url': 'http://127.0.0.1:18821', 'local_standard_id': 'test', 'request': {}},
        'rapido': {'launch_url': 'chrome-extension://' + 'a' * 32 + '/index.html'},
    }}
    runtime.store = store
    runtime.client = Client()
    runtime.agent = Agent(store)
    runtime.RENEW_INTERVAL = 0.001
    runtime.claim = lambda: {'assignment': assignment, 'execution_revision': 1}
    original_interrupt = runtime.agent.interrupt

    def interrupt(task_id):
        try:
            return original_interrupt(task_id)
        finally:
            interrupted.set()

    def confirmed(task, assignment):
        confirmation_reached.set()
        assert interrupted.wait(5), 'renewal did not fail after confirmation'

    runtime.agent.interrupt = interrupt
    runtime.agent.confirm_start = confirmed
    original_renew = LeasedClient.renew
    def renew_after_confirmation(client):
        assert confirmation_reached.wait(5)
        return original_renew(client)
    monkeypatch.setattr(LeasedClient, 'renew', renew_after_confirmation)
    monkeypatch.setattr('p4.runtime.LocalHttpReview',
                        lambda *args, **kwargs: lambda task: kwargs['start_guard'](lambda:invoked.append('adapter')))

    mailbox=SimpleQueue()
    with pytest.raises(RuntimeError, match='LEASE_NOT_CONFIRMED'):
        runtime.run_once(launch_mailbox=mailbox, external_timeout=1)
    assert confirmation_reached.is_set() and interrupted.is_set()
    assert invoked == [] and mailbox.empty()
    assert store.get(tid)['state'] == 'UNKNOWN'


def test_renewal_failure_during_standard_read_prevents_local_run_creation():
    from p4.adapters import LocalHttpReview
    from p4.runtime import LeasedClient
    class Reply:
        def raise_for_status(self): pass
        def json(self): return {'standard_sha256': 'a' * 64}
    class Tool:
        def get(self, *args, **kwargs):
            leased.failure.set()
            return Reply()
        def post(self, *args, **kwargs):
            pytest.fail('tool run must not be created after lease failure')
    leased = LeasedClient(None, 'resource', {}, 1)
    adapter = LocalHttpReview('anf', Tool(), 'standard', {'workbook_id': 'standard'},
                              start_guard=leased.run_start)
    with pytest.raises(RuntimeError, match='LEASE_NOT_CONFIRMED'):
        adapter({'tool': 'anf', 'standard_sha256': 'a' * 64})


def test_running_action_does_not_block_successful_renewal():
    renewed = threading.Event()
    class Client:
        def request(self, method, path, **kwargs):
            if method == 'GET': return {'revision': 1}
            if path.endswith('/heartbeats'): return {}
            if path.endswith('/lease-renewals'):
                renewed.set()
                return {'revision': 2}
            raise AssertionError(path)
    leased = LeasedClient(Client(), 'resource', {
        'execution_id': 'execution', 'lease_id': 'lease', 'fencing_token': 1,
    }, 1)
    def action():
        thread = threading.Thread(target=leased.renew)
        thread.start()
        assert renewed.wait(2), 'healthy renewal was blocked by running action'
        thread.join(timeout=2)
        assert not thread.is_alive()
    leased.run_start(action)


def test_failed_renewal_waits_for_bounded_handoff_only():
    failed = threading.Event()
    request_failed = threading.Event()
    interrupted = threading.Event()
    class Client:
        def request(self, method, path, **kwargs):
            if method == 'GET': return {'revision': 1}
            request_failed.set()
            raise ConnectionError('renewal failed')
    leased = LeasedClient(Client(), 'resource', {
        'execution_id': 'execution', 'lease_id': 'lease', 'fencing_token': 1,
    }, 1, on_failure=interrupted.set)
    def renew():
        try:
            leased.renew()
        except ConnectionError:
            failed.set()
    thread = threading.Thread(target=renew, daemon=True)
    def action():
        thread.start()
        assert request_failed.wait(2), 'renewal did not execute during handoff'
        assert not failed.is_set(), 'failure publication must serialize with handoff'
    try:
        leased.run_start(action)
    finally:
        thread.join(timeout=2)
    assert interrupted.is_set() and failed.is_set()


@pytest.mark.parametrize('renew_fails', [False, True])
def test_local_tool_polling_does_not_hold_handoff_lock(renew_fails):
    from p4.adapters import LocalHttpReview
    polling = threading.Event()
    release_poll = threading.Event()
    renew_finished = threading.Event()
    errors = []
    class Reply:
        def __init__(self, body): self.body = body
        def raise_for_status(self): pass
        def json(self): return self.body
    class Tool:
        def get(self, path):
            if path.startswith('/api/p4-standards/'):
                return Reply({'standard_sha256':'a' * 64})
            polling.set()
            if not release_poll.wait(5): raise TimeoutError('poll not released')
            return Reply({'review_id':'run','state':'COMPLETED','product_check':{'status':'MATCH'},
                          'conflict_check':{'status':'CLEAR'}})
        def post(self, *args, **kwargs): return Reply({'review_id':'run'})
    class Core:
        def request(self, method, path, **kwargs):
            if method == 'GET': return {'revision':1}
            if path.endswith('/heartbeats'):
                if renew_fails: raise ConnectionError('renewal failed')
                return {}
            return {'revision':2}
    leased = LeasedClient(Core(), 'resource', {'execution_id':'execution',
                          'lease_id':'lease', 'fencing_token':1}, 1)
    adapter = LocalHttpReview('anf', Tool(), 'standard', {'workbook_id':'standard'},
                              start_guard=leased.run_start, failure_event=leased.failure)
    def run_adapter():
        try: adapter({'task_id':'task','tool':'anf','standard_sha256':'a' * 64})
        except Exception as error: errors.append(error)
    worker = threading.Thread(target=run_adapter)
    worker.start()
    try:
        assert polling.wait(5)
        def renew():
            try: leased.renew()
            except ConnectionError: pass
            finally: renew_finished.set()
        renewal = threading.Thread(target=renew)
        renewal.start()
        assert renew_finished.wait(2), 'polling blocked lease renewal/failure publication'
        renewal.join(timeout=2)
    finally:
        release_poll.set()
        worker.join(timeout=5)
    assert not worker.is_alive()
    if renew_fails:assert len(errors)==1 and str(errors[0])=='LEASE_OUTCOME_UNKNOWN'
    else:assert not errors
    assert leased.failure.is_set() is renew_fails


@pytest.mark.parametrize('tool', ['anf', 'biore'])
def test_local_poll_stops_after_lease_failure_without_claiming_tool_stopped(tool):
    from p4.adapters import LocalHttpReview
    failed = threading.Event()
    requests = []
    class Reply:
        def __init__(self, body): self.body=body
        def raise_for_status(self): pass
        def json(self): return self.body
    class Tool:
        def get(self, path):
            requests.append(('GET',path))
            if '/p4-standards/' in path:return Reply({'standard_sha256':'a'*64})
            failed.set()
            return Reply({'state':'RUNNING'} if tool=='anf' else {'run':{'status':'RUNNING'}})
        def post(self, path, **kwargs):
            requests.append(('POST',path))
            return Reply({'review_id':'run'} if tool=='anf' else {'id':'run'})
    key='workbook_id' if tool=='anf' else 'plan_id'
    adapter=LocalHttpReview(tool,Tool(),'standard',{key:'standard'},failure_event=failed)
    with pytest.raises(RuntimeError,match='LEASE_OUTCOME_UNKNOWN'):
        adapter({'task_id':'task','tool':tool,'standard_sha256':'a'*64})
    assert len(requests)==3
    assert requests[-1][0]=='GET'
