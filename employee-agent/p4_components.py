"""Internal P4 entry points in the existing employee executable, without new identity."""
import hashlib
import importlib
import json
import os
from pathlib import Path
import runpy
import re
import sys

COMPONENTS = {'worker': 'p4.pilot_worker', 'portable': 'p4.portable_review', 'native-host': 'p4.native_host'}


# One parent-only closure, shared by assembly and both source/frozen checks.
COLLECTOR_MODULES = (
    'pilot_worker', 'portable_review', 'native_host', 'core_files', 'file_archive',
    'web_device_worker', 'brand_capture_bridge', 'bape_employee', 'bape_client_runtime',
    'bape_collector', 'bape_stop_protocol', 'aape_scope', 'collector_transport', 'collector_stop_receipts',
    'stop_proof', 'core_service_files', 'rituals_device', 'biore_device', 'nespresso_device',
)
COLLECTOR_TOOL_FILES = ('__init__.py','catalog_export_browser.py','catalog_exports.py','domain.py',
                        'browser_session.py','price_browser.py','source-sha256.json')
PARENT_FORBIDDEN = ('fastapi','starlette','uvicorn','pydantic','pydantic_core','openpyxl','pandas',
    'p4.platform','p4.agent','p4.adapters','p4.runtime','p4.collection_schema','p4.review_result_schema',
    'p4.web_authority','p4.web_employee','p4.anf_archive','p4.tools.anf','p4.external_archive','p4.rituals_archive')


def collector_python_files():
    return {'p4/__init__.py', *('p4/'+name+'.py' for name in COLLECTOR_MODULES),
            *('p4/tools/bape/client_collector/'+name for name in COLLECTOR_TOOL_FILES if name.endswith('.py'))}


def check_components():
    root = resource_root()
    sys.path.insert(0, str(root))
    if getattr(sys, 'frozen', False):
        manifest = json.loads((root / 'component-manifest.json').read_text(encoding='utf-8'))
        python_files={path for path in manifest['files'] if path.startswith('p4/') and path.endswith('.py')}
        if python_files!=collector_python_files():raise RuntimeError('员工采集组件超出固定父闭包')
        names=[path[:-3].replace('/','.') for path in sorted(python_files) if not path.endswith('/__init__.py')]
    else:
        names=['p4.'+name for name in COLLECTOR_MODULES]
    for name in names:
        importlib.import_module(name)
    return True


def prepare_collectors(*, progress=None):
    """Materialize internal browser assets; never register permissions or a new product."""
    from private_data import ensure_private_data_dir
    from browser_control import _reject_reparse
    local = os.environ.get('LOCALAPPDATA')
    if not local:
        raise RuntimeError('找不到本机应用数据目录')
    if progress:
        progress(42)
    data = ensure_private_data_dir(Path(local) / 'OpsPlatformAgent' / 'data', **({'acl_timeout':6} if progress else {}))
    if progress:
        progress(43)
    source = resource_root()
    manifest = json.loads((source / 'component-manifest.json').read_text(encoding='utf-8'))
    assets = {path: value for path, value in manifest['files'].items() if path.startswith('collectors/')}
    fingerprint = hashlib.sha256(json.dumps(assets, sort_keys=True).encode()).hexdigest()
    destination = _reject_reparse(data / 'collectors')
    destination.mkdir(exist_ok=True)
    destination = _reject_reparse(destination / fingerprint)
    destination.mkdir(exist_ok=True)
    for path, digest in assets.items():
        relative = Path(path).relative_to('collectors')
        if '..' in relative.parts or relative.is_absolute():
            raise RuntimeError('采集资源路径无效')
        raw = source.joinpath(path).read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise RuntimeError('采集资源校验失败')
        target = destination
        for part in relative.parts[:-1]:
            target = _reject_reparse(target / part)
            target.mkdir(exist_ok=True)
        target = _reject_reparse(target / relative.name)
        if target.exists():
            if not target.is_file() or target.stat().st_nlink != 1 or target.read_bytes() != raw:
                raise RuntimeError('已有采集资源不一致，已保留原文件')
        else:
            with target.open('xb') as stream:
                stream.write(raw)
    return destination


def _same_local_path(actual, expected):
    if actual == expected:
        return True
    if not isinstance(actual, str) or not re.fullmatch(re.escape(expected), actual, re.ASCII | re.I):
        return False
    try:
        return os.path.samefile(actual, expected)
    except OSError:
        return False


def _matches_configuration(raw, expected):
    # Apart from the local path, retain byte-for-byte checks including origins and channel names.
    try:
        saved = json.loads(raw)
        if not isinstance(saved, dict):
            return False
        adjusted = expected.copy()
        if 'path' in expected:
            if not _same_local_path(saved.get('path'), expected['path']):
                return False
            adjusted['path'] = saved['path']
        else:
            adjusted['collector_channels'] = {}
            for tool, path in expected['collector_channels'].items():
                previous = saved['collector_channels'][tool]
                if not isinstance(previous,str) or not previous.endswith(os.sep + Path(path).name):
                    return False
                if previous != os.path.join(os.path.dirname(previous), Path(path).name) or not _same_local_path(os.path.dirname(previous),os.path.dirname(path)):
                    return False
                adjusted['collector_channels'][tool] = previous
        return raw == (json.dumps(adjusted, ensure_ascii=False, indent=2) + '\n').encode()
    except (ValueError, KeyError, TypeError, RecursionError):
        return False


def setup_integration(progress=lambda code: None):
    """Register only the existing client and three fixed collector origins for this user."""
    import winreg
    from browser_control import _reject_reparse
    collectors = prepare_collectors(progress=progress)
    data = _reject_reparse(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data')
    progress(44)
    sessions = _reject_reparse(data / 'p4-sessions')
    sessions.mkdir(exist_ok=True)
    origins = {}
    for tool in ('rapido', 'columbia', 'rituals'):
        manifest = json.loads((collectors / tool / 'collector-manifest.json').read_text(encoding='utf-8'))
        origins['chrome-extension://' + manifest['extension_id'] + '/'] = tool
    if len(origins) != 3:
        raise RuntimeError('采集扩展身份重复')
    config = {'mode': 'device_collector', 'origins': origins,
              'collector_channels': {tool: str(sessions / (tool + '-collector.json')) for tool in origins.values()}}
    # Match the installer's rollback digest even when the bootloader changes path case.
    executable = sys.executable
    if getattr(sys, 'frozen', False):
        installed = str(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/app/agent.exe')
        if not _same_local_path(executable, installed):
            raise RuntimeError('程序位置与安装记录不一致')
        executable = installed
    native_manifest = {'name': 'com.ops.p4.agent', 'description': '员工机客户端受控采集桥',
                       'path': executable, 'type': 'stdio', 'allowed_origins': list(origins)}
    protocol_command = '"' + executable + '" "%1"'
    entries = {r'Software\Classes\ops-p4-review\shell\open\command': protocol_command,
               r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent': str(data / 'p4-native-host.json')}
    # Existing handlers may serve another active worktree. Never replace them.
    preserved = set()
    for key, expected in entries.items():
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
                current, kind = winreg.QueryValueEx(handle, '')
        except FileNotFoundError:
            continue
        owned = False
        if kind == winreg.REG_SZ and isinstance(current, str):
            if key == r'Software\Classes\ops-p4-review\shell\open\command':
                match = re.fullmatch(r'"([^"]+)" (?:--review-url )?"%1"', current)
                owned = match and _same_local_path(match[1], sys.executable)
            else:
                owned = _same_local_path(current, expected)
        if not owned:
            raise RuntimeError('已有其他采集入口，已保留；请由管理员核对集成范围')
        preserved.add(key)
    progress(45)
    browser = collector_browser(collectors, prepared_data=data, progress=progress)
    try:
        browser.start(timeout=8, extension_load_ms=5000)
    finally:
        browser.close()
    progress(46)
    # Upgrade only the exact two-collector configuration owned by this executable.
    previous = {origin: tool for origin, tool in origins.items() if tool != 'rituals'}
    old_config = {**config, 'origins': previous, 'collector_channels':
                  {tool: config['collector_channels'][tool] for tool in previous.values()}}
    old_host = {**native_manifest, 'allowed_origins': list(previous)}
    changes = []
    for name, value, legacy in [('p4-native.json', config, old_config), ('p4-native-host.json', native_manifest, old_host)]:
        target = _reject_reparse(data / name)
        raw = (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()
        if target.exists():
            if not target.is_file() or target.stat().st_nlink != 1 or target.stat().st_size > 65536:
                raise RuntimeError('已有采集配置不同，已保留原文件')
            before = target.read_bytes()
            if _matches_configuration(before, value):
                continue
            if not _matches_configuration(before, legacy) or any(sessions.glob('*-collector.json')):
                raise RuntimeError('已有采集配置不同或仍有任务，已保留原文件')
            changes.append((target, before, raw))
        else:
            changes.append((target, None, raw))
    for target, before, raw in changes:
        if before is None:
            with target.open('xb') as stream:
                stream.write(raw)
        else:
            import tempfile
            with tempfile.NamedTemporaryFile(dir=data, delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(raw)
            try:
                if _reject_reparse(target).read_bytes() != before:
                    raise RuntimeError('采集配置已变更，已保留原文件')
                os.replace(temporary, target)
            finally:
                temporary.unlink(missing_ok=True)
    progress(47)
    if r'Software\Classes\ops-p4-review\shell\open\command' not in preserved:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\ops-p4-review') as key:
            winreg.SetValueEx(key, '', 0, winreg.REG_SZ, 'URL:员工机复核任务')
            winreg.SetValueEx(key, 'URL Protocol', 0, winreg.REG_SZ, '')
    for key, value in entries.items():
        if key in preserved:continue
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as handle:
            winreg.SetValueEx(handle, '', 0, winreg.REG_SZ, value)
    return collectors


def collector_browser(collectors, *, prepared_data=None, progress=None):
    from browser_control import BrowserControl
    from private_data import ensure_private_data_dir
    data = prepared_data if prepared_data is not None else ensure_private_data_dir(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data', allow_create=False)
    loaded = {}
    for tool in ('rapido', 'columbia', 'rituals'):
        manifest = json.loads((collectors / tool / 'collector-manifest.json').read_text(encoding='utf-8'))
        loaded[manifest['extension_id']] = collectors / tool
    def verify():
        if progress:
            progress(42)
        verified = ensure_private_data_dir(data, allow_create=False, **({'acl_timeout':6} if prepared_data is not None else {}))
        if progress:
            progress(45)
        return verified
    return BrowserControl(data, collectors=loaded, verify_data=verify)


def _bape_configuration(data, *, aape=False, check_only=False):
    """Read existing scoped references and evidence; never provision private data."""
    from private_data import ensure_private_data_dir
    from browser_control import _reject_reparse
    from p4.bape_stop_protocol import configured_signer
    from p4.tools.bape.client_collector.catalog_export_browser import CatalogExportBrowser
    from types import SimpleNamespace
    import secrets
    if aape:
        from p4.aape_scope import registration
        brand_id, shop = registration()
        brand = 'AAPE'
    else:
        brand_id, shop, brand = 'b3fcfcc319ba669fae2a92780cc62601', '22', 'BAPE'
    try:
        # A protected root nested in BASE data would violate its original child ACL guard.
        owned = _reject_reparse(data.parent / (brand.lower() + '-collector'))
        ensure_private_data_dir(owned, allow_create=False)
        folder = data / 'collector-stop-signers' / brand.lower()
        path = _reject_reparse(folder / 'signer.json')
        if not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > 4096:
            raise ValueError()
        raw = path.read_text(encoding='utf-8')
        value = json.loads(raw)
        if (set(value) != {'brand_id','store_id','key_id','key_file'} or
                (value['brand_id'], value['store_id']) != (brand_id,shop)):
            raise ValueError()
        key = _reject_reparse(Path(value['key_file']))
        if not key.is_absolute() or not key.is_relative_to(folder) or configured_signer(raw,shop,'') is None:
            raise ValueError()
    except (ValueError, KeyError, TypeError, OSError, RuntimeError):
        raise ValueError(brand + '_CLIENT_CONFIGURATION_REQUIRED') from None
    try:
        name = 'Bape商城'
        if aape:
            evidence = _reject_reparse(owned / 'catalog-export-contract.json')
            if evidence.stat().st_nlink != 1 or evidence.stat().st_size > 65536:
                raise ValueError()
            name = json.loads(evidence.read_text(encoding='utf-8'))['store_name']
        contract = CatalogExportBrowser(SimpleNamespace(runtime=owned,brand_code=brand,store_name=name))._contract()
        if contract['store_id'] != shop or contract.get('container_format') != 'ZIP' or contract.get('exclusive_operator') is not True:
            raise ValueError()
    except Exception:
        raise ValueError(brand + '_EXPORT_CONTRACT_REQUIRED') from None
    if check_only:
        return
    return {f'P4_{brand}_COLLECTOR_ROOT':str(owned), f'P4_{brand}_STOP_SIGNER_JSON':raw,
            'P4_LOCAL_TOOL_BEARER':secrets.token_urlsafe(32)}


def verify_pickup_configuration(app):
    """Do not offer an execution to a machine missing its private enrollment."""
    from private_data import ensure_private_data_dir
    root = _checked_component_root()
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    data = ensure_private_data_dir(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data', allow_create=False)
    if app == 'p4-aape-price-verification':
        _bape_configuration(data, aape=True, check_only=True)
    else:
        from p4.collector_stop_receipts import configured_tool_signer
        configured_tool_signer(data, app, lambda: ensure_private_data_dir(data, allow_create=False))


def start_review(start_url, *, approved_verifier=None, stop=None, reservation=None, attempts=None, bound_grant=None):
    if approved_verifier is None:
        return _start_review(start_url)
    from review_adapter import _dispatch_owner
    from sit_device_client import _valid_proof
    from review_link import validate_dispatch_link, COLLECTOR_BRANDS
    scope = validate_dispatch_link(start_url)
    if (scope['application_id'] not in (*COLLECTOR_BRANDS, 'p4-aape-price-verification') or not _valid_proof(approved_verifier)
            or stop is None or stop.is_set() or reservation is None):
        raise ValueError('INVALID_DEVICE_REVIEW_PROOF')
    logs = Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/p4-review/launches'
    with _dispatch_owner(logs, reservation):
        return _start_review(start_url, approved_verifier=approved_verifier, stop=stop, attempts=attempts, bound_grant=bound_grant)


def _start_review(start_url, *, approved_verifier=None, stop=None, attempts=None, bound_grant=None):
    # Validate the original task scope before any Chrome process is launched.
    root = attempts.attempt(_checked_component_root) if attempts else _checked_component_root()
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    from p4.portable_review import parse_start_url
    scope = parse_start_url(start_url)
    if scope['application_id'] not in ('p4-aape-price-verification', 'p4-bape-price-verification',
            'p4-rapido-review', 'p4-columbia-review', 'rituals-price-audit', 'p4-nespresso-price-review', 'p4-biore-review'):
        raise ValueError('AF_HCO_REQUIRES_ISOLATED_REVIEW_CHILD')
    from private_data import ensure_private_data_dir
    data = ensure_private_data_dir(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data', allow_create=False)
    nespresso = scope["application_id"] == "p4-nespresso-price-review"
    if nespresso and approved_verifier is None:
        raise ValueError("NESPRESSO_MANAGED_DEVICE_REQUIRED")
    bape_config = _bape_configuration(data) if scope['application_id'] == 'p4-bape-price-verification' else None
    if scope['application_id'] == 'p4-aape-price-verification':
        if approved_verifier is None:
            raise ValueError('AAPE_MANAGED_DEVICE_REQUIRED')
        bape_config = _bape_configuration(data, aape=True)
    biore = scope['application_id'] == 'p4-biore-review'
    if biore and approved_verifier is None:
        raise ValueError('BIORE_MANAGED_DEVICE_REQUIRED')
    if biore or nespresso or scope['application_id'] == 'p4-aape-price-verification':
        from browser_control import BrowserControl
        browser = BrowserControl(data, verify_data=lambda:ensure_private_data_dir(data, allow_create=False),
                                 managed_extension=nespresso)
    else:
        browser = collector_browser(prepare_collectors())
    control = None
    if biore or nespresso or scope['application_id'] in ('p4-rapido-review', 'p4-columbia-review', 'rituals-price-audit'):
        from p4.collector_stop_receipts import CollectorStopControl, configured_tool_signer, SCOPES
        from device_identity import _dpapi
        def verify_private():
            ensure_private_data_dir(data, allow_create=False)
        signer = configured_tool_signer(data, scope['application_id'], verify_private)
        def close_collector():
            browser.close()
            if browser.context is not None or browser.playwright is not None:
                raise ValueError('COLLECTOR_BROWSER_STOP_UNCONFIRMED')
            return True
        tool = SCOPES[scope['application_id']][2]
        control = CollectorStopControl(data / 'p4-stop-receipts', signer, close_collector, verify_private,
                                       data / 'p4-sessions' / (tool + '-collector.json'), crypt=_dpapi)
    import webbrowser
    original = webbrowser.open
    def open_page(url, *args, **kwargs):
        context = browser.context if browser.context is not None else browser.start()
        context.new_page().goto(url, wait_until='domcontentloaded')
        return True
    if approved_verifier is not None:
        from threading import Event
        from review_link import PORTAL
        from p4.portable_review import start_portable_review
        try:
            sessions = data / 'p4-sessions'
            options = {'bound_grant':bound_grant} if bound_grant is not None else {}
            if nespresso:
                from p4.nespresso_device import browse
                collectors = prepare_collectors()
                options.update(collector_channel=sessions / "nespresso-collector.json",
                               collector_launch_url="https://work.taobao.com/",
                               collector_launch=lambda task, check: browse(browser, collectors, task, check))
            elif biore:
                from p4.biore_device import browser_capture
                if stop is None:
                    stop = Event()
                def capture(packet, verify):
                    scripts = ((root / 'biore-reads.json').read_bytes() if getattr(sys, 'frozen', False) else
                               runpy.run_path(str(Path(__file__).with_name('build.py')))['biore_reads'](root))
                    return browser_capture(browser, scripts, packet, verify)
                options.update(collector_launch=capture)
            elif control is not None:
                if tool == 'rituals':
                    from p4.rituals_device import EXTENSION_ID as extension
                else:
                    extension = {'rapido': 'elpelebimjpllllbjgjmbifbgpggbhbn',
                                 'columbia': 'bkelninghhoijkmonjhhddegpdonleco'}[tool]
                launch_url = f'chrome-extension://{extension}/collector.html'
                def launch(url):
                    if stop.is_set() or url != launch_url + '?p4_task=' + scope['task_id']:
                        raise ValueError('INVALID_COLLECTOR_LAUNCH')
                    return open_page(url)
                options.update(collector_channel=sessions / (tool + '-collector.json'),
                               collector_launch_url=launch_url, collector_launch=launch)
            if stop.is_set():
                raise ValueError('PILOT_DEVICE_STOPPING')
            start_portable_review(scope, PORTAL, sessions, 'http://127.0.0.1:18769', '', stop,
                                  approved_verifier=approved_verifier,
                                  browser_open=open_page if approved_verifier is None else lambda *_: False,
                                  collector_control=control, bape_config=bape_config, **options)
        finally:
            browser.close()
        if browser.context is not None or browser.playwright is not None:
            raise ValueError('COLLECTOR_BROWSER_STOP_UNCONFIRMED')
        return 0
    webbrowser.open = open_page
    try:
        options = {'collector_control': control} if control is not None else {}
        if bape_config is not None: options['bape_config'] = bape_config
        run_component('portable', ['--portal-origin', 'https://rscsiyu-sit.baozun.com', '--root', str(data / 'p4-sessions'), start_url], **options)
    finally:
        webbrowser.open = original
        browser.close()


def browser_entry(arguments):
    """Chrome's fixed native-host invocation routes through this same executable."""
    if not arguments or not arguments[0].startswith('chrome-extension://'):
        return False
    if len(arguments) > 2 or len(arguments) == 2 and not re.fullmatch(r'--parent-window=[0-9]+', arguments[1]):
        raise ValueError('采集桥启动参数无效')
    local = os.environ.get('LOCALAPPDATA')
    if not local:
        raise RuntimeError('找不到本机应用数据目录')
    config = Path(local) / 'OpsPlatformAgent' / 'data' / 'p4-native.json'
    run_component('native-host', ['--config', str(config), arguments[0]])
    return True


def resource_root():
    if getattr(sys, 'frozen', False):
        return Path(sys._MEIPASS) / 'p4-components'
    return Path(__file__).resolve().parent.parent / 'functions'


def _checked_component_root():
    root = resource_root()
    if getattr(sys, 'frozen', False):
        manifest = json.loads((root / 'component-manifest.json').read_text(encoding='utf-8'))
        for path, digest in manifest['files'].items():
            file = root.joinpath(path)
            if not file.resolve().is_relative_to(root.resolve()) or hashlib.sha256(file.read_bytes()).hexdigest() != digest:
                raise RuntimeError('采集组件文件校验失败')
    return root


def run_component(name, arguments, *, collector_control=None, bape_config=None):
    if name not in COMPONENTS:
        raise ValueError('不支持的采集组件')
    root = _checked_component_root()
    if name == 'native-host':
        _native_streams()
    sys.path.insert(0, str(root))
    sys.argv = [COMPONENTS[name], *arguments]
    if name == 'portable' and (collector_control is not None or bape_config is not None):
        options = {'collector_control':collector_control} if collector_control is not None else {}
        if bape_config is not None: options['bape_config'] = bape_config
        return importlib.import_module(COMPONENTS[name]).main(**options)
    runpy.run_module(COMPONENTS[name], run_name='__main__', alter_sys=True)


def _native_streams():
    """Chrome supplies inherited pipes even when launching the windowed executable."""
    if sys.stdin is not None and sys.stdout is not None:
        return
    if os.name != 'nt':
        raise RuntimeError('采集桥需要浏览器提供输入输出通道')
    import ctypes
    from ctypes import wintypes
    import io
    import msvcrt
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetStdHandle.argtypes = [wintypes.DWORD]
    kernel.GetStdHandle.restype = wintypes.HANDLE
    for attribute, code, flags, mode in [('stdin', -10, os.O_RDONLY, 'rb'), ('stdout', -11, os.O_WRONLY, 'wb')]:
        if getattr(sys, attribute) is None:
            handle = kernel.GetStdHandle(code & 0xffffffff)
            if handle in (None, 0, ctypes.c_void_p(-1).value):
                raise RuntimeError('采集桥输入输出通道未确认')
            fd = msvcrt.open_osfhandle(handle, flags | os.O_BINARY)
            setattr(sys, attribute, io.TextIOWrapper(os.fdopen(fd, mode, buffering=0), encoding='utf-8'))
