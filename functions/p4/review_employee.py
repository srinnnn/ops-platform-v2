"""Own one P4-only loopback tool while the existing employee session runs."""

from contextlib import ExitStack, asynccontextmanager, contextmanager
import argparse
from datetime import datetime, timezone
import hmac
import os
import socket
from pathlib import Path
from threading import Event, Thread
import signal
from time import monotonic, sleep
import webbrowser

import uvicorn
import httpx
from fastapi.responses import JSONResponse

from .portable_review import parse_start_url, start_portable_review
from .web_authority import https_origin
from .web_device_worker import Worker


_unconfirmed_lifetimes = []


@contextmanager
def _profile_lock(root):
    root.mkdir(parents=True, exist_ok=True)
    path = root / '.review-employee.lock'
    if path.is_symlink():
        raise ValueError('REVIEW_PROFILE_UNTRUSTED')
    with path.open('a+b') as stream:
        stream.seek(0, 2)
        if stream.tell() == 0:
            stream.write(b'0')
            stream.flush()
        stream.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ValueError('REVIEW_PROFILE_ALREADY_RUNNING') from None
        try:
            if (root / '.review-stop-unknown').exists():
                raise ValueError('REVIEW_PROFILE_STOP_UNKNOWN')
            yield
        finally:
            stream.seek(0)
            if os.name == 'nt':
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def _prepare_merchant(scope, portal, origin, token, stop, config, expires_at, transport, interval):
    from .tools.anf.anf.domain import store_for_brand
    brand = 'ANF' if scope['brand_id'] == 'e4df136a99874a164cf5910e8f8921c9' else 'HCO'
    with httpx.Client(base_url=portal + '/api/core/v1/automation/', trust_env=False,
                      headers={'Authorization': 'Bearer ' + config['P4_DEVICE_BEARER']},
                      transport=transport, timeout=10) as core, \
            httpx.Client(base_url=origin, trust_env=False, timeout=65,
                         headers={'Authorization': 'Bearer ' + token}) as local:
        # Reuse the exact heartbeat contract without claiming a lease while login waits.
        worker = Worker(core, None, local, config['P4_RESOURCE_ID'],
                        config['P4_RESOURCE_GENERATION'], Path())  # heartbeat never uses its journal
        waiting_for_login = False
        failures = 0
        while not stop.is_set() and datetime.now(timezone.utc) < expires_at:
            try:
                heartbeat = worker.heartbeat()
            except (httpx.TimeoutException, httpx.NetworkError):
                # The next heartbeat reads the current device revision first.
                # Never replay a merchant request or task while the device is unverified.
                if not waiting_for_login or failures >= 3:
                    raise
                delay = min(2 ** failures, (expires_at - datetime.now(timezone.utc)).total_seconds())
                failures += 1
                if delay > 0:
                    stop.wait(delay)
                continue
            failures = 0
            if stop.is_set() or datetime.now(timezone.utc) >= expires_at:
                break
            if heartbeat.get('state') != 'READY':
                raise ValueError('REVIEW_DEVICE_NOT_READY')
            response = local.post('/api/session/connect', params={'brand': brand})
            connection = response.json()
            if response.status_code != 409 or connection.get('status') != 'WAITING_FOR_OPERATOR':
                response.raise_for_status()
            if connection.get('status') == 'CONNECTED':
                if connection.get('brand') != brand or connection.get('store') != store_for_brand(brand):
                    raise ValueError('REVIEW_MERCHANT_SCOPE_MISMATCH')
                if stop.is_set() or datetime.now(timezone.utc) >= expires_at:
                    break
                return
            if connection.get('status') != 'WAITING_FOR_OPERATOR':
                raise ValueError('REVIEW_MERCHANT_NOT_READY')
            waiting_for_login = True
            stop.wait(interval)
    raise ValueError('REVIEW_LOGIN_CANCELLED_OR_EXPIRED')


def _prepare_tool_signer(service, portal, task, grant, scope, transport=None):
    """Use a private connection. Never pass the redemption proof or signing key to the worker."""
    import base64
    from hashlib import sha256
    import httpx
    import re
    try:
        verifier, resource, generation, bearer = grant
        if (any(task[k] != scope[k] for k in ("brand_id", "application_id", "task_id"))
                or resource != scope["resource_id"] or generation != scope["resource_generation"]):
            raise ValueError
        headers = {
            "Authorization": "Bearer " + bearer,
            "X-P4-Resource-Id": resource, "X-P4-Resource-Generation": str(generation),
            "X-P4-Execution-Id": scope["execution_id"], "X-P4-Lease-Id": scope["lease_id"],
            "X-P4-Fencing-Token": str(scope["fencing_token"]), "X-P4-Anf-Protocol": "AF_HCO_REVIEW_V1",
        }
        with httpx.Client(base_url=portal, transport=transport, trust_env=False,
                          follow_redirects=False, timeout=10) as client:
            response = client.post("/api/p4/v1/tasks/" + task["task_id"] + "/stop-credential",
                                   headers=headers, content=verifier.encode("ascii"))
        if response.status_code != 200 or len(response.content) > 4096:
            raise ValueError
        issued = response.json()
        if (set(issued) != {"scope", "key_id", "key"} or issued["scope"] != scope
                or any(type(issued["scope"][k]) is not type(v) for k, v in scope.items())
                or not re.fullmatch(r"[A-Za-z0-9_-]{43}", issued["key"])):
            raise ValueError
        key = base64.urlsafe_b64decode(issued["key"] + "=")
        if (base64.urlsafe_b64encode(key).decode() != issued["key"] + "="
                or issued["key_id"] != "task-v1-" + sha256(key).hexdigest()):
            raise ValueError
        brand = {"ANF0S01": "anf", "HCO0S01": "hco"}[scope["store_id"]]
        service.stop_signers = {brand: (scope["brand_id"], issued["key_id"], key)}
    except Exception:
        raise ValueError("ANF_TASK_CREDENTIAL_UNAVAILABLE") from None


def run_review_employee(start_url, *, portal_origin, root, local_token, stop,
                        browser_open=webbrowser.open, transport=None, run=None,
                        browser_factory=None, startup_timeout=10, shutdown_timeout=10,
                        login_poll_interval=1, approved_verifier=None):
    """The installation/calling client supplies origin, storage and existing token.

    Test hooks replace merchant/browser work, never the owned HTTP listener.
    No origin, local service address, credential or command is accepted in the link.
    """
    scope = parse_start_url(start_url)
    if scope['application_id'] != 'p4-anf-hco-review':
        raise ValueError('UNSUPPORTED_P4_REVIEW_SCOPE')
    portal = https_origin(portal_origin)
    if not isinstance(local_token, str) or not local_token or any(not 33 <= ord(c) <= 126 for c in local_token):
        raise ValueError('P4_LOCAL_TOOL_CONFIGURATION_REQUIRED')
    root = Path(root)
    if not root.is_absolute() or root.is_symlink():
        raise ValueError('REVIEW_PROFILE_UNTRUSTED')
    if stop.is_set():
        raise ValueError('PILOT_DEVICE_STOPPING')
    if startup_timeout <= 0 or shutdown_timeout <= 0 or login_poll_interval <= 0:
        raise ValueError('INVALID_REVIEW_LIFECYCLE_TIMEOUT')
    profile = root / scope['brand_id']
    if profile.is_symlink():
        raise ValueError('REVIEW_PROFILE_UNTRUSTED')

    from .tools.anf.anf.app import create_review_app
    from .tools.anf.anf.service import Settings

    with ExitStack() as setup, socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        setup.enter_context(_profile_lock(profile))
        # Reserve and retain our own socket; never connect to a pre-existing tool.
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        listener.bind(('127.0.0.1', 0))
        local_origin = 'http://127.0.0.1:' + str(listener.getsockname()[1])
        settings = Settings(profile / 'data', profile / 'profile', profile / 'reviews')
        app = create_review_app(settings, browser_factory, archive_token=local_token)
        failures = []
        original_lifespan = app.router.lifespan_context

        @asynccontextmanager
        async def checked_lifespan(application):
            context = original_lifespan(application)
            state = await context.__aenter__()
            try:
                yield state
            finally:
                try:
                    await context.__aexit__(None, None, None)
                except Exception:
                    # Report UNKNOWN below without logging browser exception payloads.
                    failures.append('LIFESPAN_CLOSE_FAILED')

        app.router.lifespan_context = checked_lifespan

        @app.middleware('http')
        async def owned_tool_authority(request, call_next):
            expected = ('Bearer ' + local_token).encode()
            if not hmac.compare_digest(request.headers.get('authorization', '').encode(), expected):
                return JSONResponse({'detail': 'LOCAL_REVIEW_AUTH_REQUIRED'}, status_code=401)
            return await call_next(request)

        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level='error',
                                              lifespan='on', timeout_graceful_shutdown=2))
        # The service thread retains the profile lock even if shutdown is UNKNOWN.
        # A subsequent invocation must not reuse a still-running browser profile.
        lifetime = setup.pop_all()

        def serve():
            try:
                server.run(sockets=[listener])
            except BaseException as error:
                failures.append(type(error).__name__)
            finally:
                if failures or getattr(getattr(server, 'lifespan', None), 'shutdown_failed', False):
                    failures.append('SHUTDOWN_UNCONFIRMED')
                    try:
                        with (profile / '.review-stop-unknown').open('x', encoding='utf-8') as marker:
                            marker.write('LOCAL_REVIEW_STOP_UNKNOWN\n')
                            marker.flush()
                            os.fsync(marker.fileno())
                    except OSError:
                        # If persistent quarantine fails, retain the actual OS lock.
                        _unconfirmed_lifetimes.append(lifetime)
                        return
                lifetime.close()

        thread = Thread(target=serve, name='ops-p4-owned-review', daemon=True)
        try:
            thread.start()
        except BaseException:
            app.state.service.close()
            lifetime.close()
            raise
        grant = []
        try:
            deadline = monotonic() + startup_timeout
            while not server.started:
                if not thread.is_alive() or monotonic() >= deadline or stop.is_set():
                    raise ValueError('LOCAL_REVIEW_START_FAILED')
                sleep(.01)

            def on_tool_grant(verifier, resource, generation, bearer):
                grant[:] = [verifier, resource, generation, bearer]

            def prepare_signer(context):
                _prepare_tool_signer(app.state.service, portal, scope, grant, context, transport)

            def authorized_run(root, origin, approved_stop, *, config, task_id, expires_at):
                _prepare_merchant(scope, portal, origin, local_token, approved_stop,
                                  config, expires_at, transport, login_poll_interval)
                from .pilot_worker import serve_pilot_device
                return (run or serve_pilot_device)(root, origin, approved_stop, config=config,
                                                   task_id=task_id, expires_at=expires_at,
                                                   **({} if run else {'prepare_signer': prepare_signer}))
            options = {'browser_open': browser_open, 'transport': transport, 'run': authorized_run}
            options['on_tool_grant'] = on_tool_grant
            if approved_verifier is not None:
                options['approved_verifier'] = approved_verifier
            start_portable_review(scope, portal, profile / 'worker', local_origin,
                                  local_token, stop, **options)
        finally:
            # Let the original browser/engine finish its own controlled shutdown.
            stopping = getattr(app.state.service.browser, 'stopping', None)
            if stopping is not None:
                stopping.set()
            grant.clear()
            server.should_exit = True
            thread.join(shutdown_timeout)
            if not thread.is_alive():
                app.state.service.stop_signers.clear()
            if thread.is_alive():
                raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
            if 'SHUTDOWN_UNCONFIRMED' in failures:
                raise ValueError('LOCAL_REVIEW_STOP_UNKNOWN')
        if failures:
            raise ValueError('LOCAL_REVIEW_SERVER_FAILED')


def main():
    parser = argparse.ArgumentParser(description='Start the authorized AF/HCO employee review tool')
    parser.add_argument('--portal-origin', required=True, help='Trusted HTTPS origin from installation')
    parser.add_argument('--root', type=Path, required=True, help='Private application storage from installation')
    parser.add_argument('start_url')
    args = parser.parse_args()
    stop = Event()
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    try:
        run_review_employee(args.start_url, portal_origin=args.portal_origin, root=args.root,
                            local_token=os.environ.get('P4_ANF_LOCAL_TOOL_BEARER', ''), stop=stop)
    except Exception as error:
        # Never expose response bodies, raw links, configuration or credentials.
        if type(error) is ValueError and str(error).isidentifier() and str(error).isupper():
            parser.exit(1, f'复查助手未完成（{error}）\n')
        parser.exit(1, '复查助手未完成，请核对安装配置或运行记录。\n')


if __name__ == '__main__':
    main()
