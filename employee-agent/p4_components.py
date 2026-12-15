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
    'bape_collector', 'bape_stop_protocol', 'collector_transport', 'collector_stop_receipts',
    'stop_proof', 'core_service_files', 'rituals_device',
)
COLLECTOR_TOOL_FILES = ('__init__.py','catalog_export_browser.py','catalog_exports.py','domain.py',
                        'browser_session.py','price_browser.py','source-sha256.json')
PARENT_FORBIDDEN = ('fastapi','starlette','uvicorn','pydantic','pydantic_core','openpyxl','pandas',
    'p4.platform','p4.agent','p4.adapters','p4.runtime','p4.collection_schema','p4.review_result_schema',
    'p4.web_authority','p4.web_employee','p4.anf_archive','p4.external_archive','p4.rituals_archive')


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


def prepare_collectors():
    """Materialize internal browser assets; never register permissions or a new product."""
    from private_data import ensure_private_data_dir
    from browser_control import _reject_reparse
    local = os.environ.get('LOCALAPPDATA')
    if not local:
        raise RuntimeError('找不到本机应用数据目录')
    data = ensure_private_data_dir(Path(local) / 'OpsPlatformAgent' / 'data')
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


def setup_integration():
    """Register only the existing client and fixed collector origins for this user."""
    import winreg
    from private_data import ensure_private_data_dir
    from browser_control import _reject_reparse
    collectors = prepare_collectors()
    local = Path(os.environ['LOCALAPPDATA'])
    data = ensure_private_data_dir(local / 'OpsPlatformAgent/data', allow_create=False)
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
    native_manifest = {'name': 'com.ops.p4.agent', 'description': '员工机客户端受控采集桥',
                       'path': sys.executable, 'type': 'stdio', 'allowed_origins': list(origins)}
    protocol_command = '"' + sys.executable + '" "%1"'
    entries = {r'Software\Classes\ops-p4-review\shell\open\command': protocol_command,
               r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent': str(data / 'p4-native-host.json')}
    # Existing handlers may serve another active worktree. Never replace them.
    preserve_review_protocol = False
    for key, expected in entries.items():
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
                current = winreg.QueryValueEx(handle, '')[0]
        except FileNotFoundError:
            continue
        legacy = '"' + sys.executable + '" --review-url "%1"'
        if key == r'Software\Classes\ops-p4-review\shell\open\command' and current == legacy:
            entries[key] = current
            preserve_review_protocol = True
        elif current != expected:
            raise RuntimeError('已有其他采集入口，已保留；请由管理员核对集成范围')
    browser = collector_browser(collectors)
    try:
        browser.start()
    finally:
        browser.close()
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
            if before == raw:
                continue
            if before != (json.dumps(legacy, ensure_ascii=False, indent=2) + '\n').encode() or any(sessions.glob('*-collector.json')):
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
    if not preserve_review_protocol:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, r'Software\Classes\ops-p4-review') as key:
            winreg.SetValueEx(key, '', 0, winreg.REG_SZ, 'URL:员工机复核任务')
            winreg.SetValueEx(key, 'URL Protocol', 0, winreg.REG_SZ, '')
    for key, value in entries.items():
        if preserve_review_protocol and key == r'Software\Classes\ops-p4-review\shell\open\command':continue
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as handle:
            winreg.SetValueEx(handle, '', 0, winreg.REG_SZ, value)
    return collectors


def collector_browser(collectors):
    from browser_control import BrowserControl
    from private_data import ensure_private_data_dir
    data = ensure_private_data_dir(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data', allow_create=False)
    loaded = {}
    for tool in ('rapido', 'columbia', 'rituals'):
        manifest = json.loads((collectors / tool / 'collector-manifest.json').read_text(encoding='utf-8'))
        loaded[manifest['extension_id']] = collectors / tool
    return BrowserControl(data, collectors=loaded, verify_data=lambda: ensure_private_data_dir(data, allow_create=False))


def _bape_configuration(data):
    """Read existing scoped references and evidence; never provision private data."""
    from private_data import ensure_private_data_dir
    from browser_control import _reject_reparse
    from p4.bape_stop_protocol import configured_signer
    from p4.tools.bape.client_collector.catalog_export_browser import CatalogExportBrowser
    from types import SimpleNamespace
    import secrets
    try:
        # A protected root nested in BASE data would violate its original child ACL guard.
        owned = _reject_reparse(data.parent / 'bape-collector')
        ensure_private_data_dir(owned, allow_create=False)
        folder = data / 'collector-stop-signers' / 'bape'
        path = _reject_reparse(folder / 'signer.json')
        if not path.is_file() or path.stat().st_nlink != 1 or path.stat().st_size > 4096:
            raise ValueError()
        raw = path.read_text(encoding='utf-8')
        value = json.loads(raw)
        if (set(value) != {'brand_id','store_id','key_id','key_file'} or
                (value['brand_id'], value['store_id']) != ('b3fcfcc319ba669fae2a92780cc62601','22')):
            raise ValueError()
        key = _reject_reparse(Path(value['key_file']))
        if not key.is_absolute() or not key.is_relative_to(folder) or configured_signer(raw,'22','') is None:
            raise ValueError()
    except (ValueError, KeyError, TypeError, OSError, RuntimeError):
        raise ValueError('BAPE_CLIENT_CONFIGURATION_REQUIRED') from None
    try:
        contract = CatalogExportBrowser(SimpleNamespace(runtime=owned,brand_code='BAPE',store_name='Bape商城'))._contract()
        if contract['store_id'] != '22' or contract.get('container_format') != 'ZIP' or contract.get('exclusive_operator') is not True:
            raise ValueError()
    except Exception:
        raise ValueError('BAPE_EXPORT_CONTRACT_REQUIRED') from None
    return {'P4_BAPE_COLLECTOR_ROOT':str(owned), 'P4_BAPE_STOP_SIGNER_JSON':raw,
            'P4_LOCAL_TOOL_BEARER':secrets.token_urlsafe(32)}


def start_review(start_url):
    # Validate the original task scope before any Chrome process is launched.
    root = _checked_component_root()
    sys.path.insert(0, str(root))
    from p4.portable_review import parse_start_url
    scope = parse_start_url(start_url)
    if scope['application_id'] not in ('p4-bape-price-verification','p4-rapido-review','p4-columbia-review','rituals-price-audit'):
        raise ValueError('AF_HCO_REQUIRES_ISOLATED_REVIEW_CHILD')
    from private_data import ensure_private_data_dir
    data = ensure_private_data_dir(Path(os.environ['LOCALAPPDATA']) / 'OpsPlatformAgent/data', allow_create=False)
    bape_config = _bape_configuration(data) if scope['application_id'] == 'p4-bape-price-verification' else None
    collectors = prepare_collectors()
    browser = collector_browser(collectors)
    control = None
    if scope['application_id'] in ('p4-rapido-review', 'p4-columbia-review', 'rituals-price-audit'):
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
