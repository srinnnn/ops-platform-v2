"""Assemble internal employee-client collectors; this does not publish a client."""
import base64
from hashlib import sha256
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = Path(__file__).with_name('collector-extension')
FILES = {
    'rapido': ('brand-capture.js', 'app.css', 'coupon/collector.js',
               'coupon/collector-worker.js', 'coupon/reader.js', 'coupon/storage.js', 'coupon/collector-view.js', 'coupon/fields.js'),
    'columbia': ('brand-capture.js', 'app.css', 'collector.js', 'content.js', 'platform-checkpoint.js'),
}


def extension_id(key):
    digest = sha256(base64.b64decode(key, validate=True)).hexdigest()[:32]
    return ''.join(chr(ord('a') + int(c, 16)) for c in digest)


def collect(tool, read):
    if tool not in FILES:
        raise ValueError('Unsupported collector brand')
    prefix = f'p4/tools/{tool}/'
    original = json.loads(read(prefix + 'manifest.json'))
    manifest = {key: original[key] for key in ('manifest_version', 'version', 'key', 'host_permissions')}
    manifest.update(name=('RAPIDO' if tool == 'rapido' else '哥伦比亚') + '任务采集',
                    description='仅执行中台已派发的采集任务，复核计算与结果由中台提供。',
                    permissions=['storage', 'scripting', 'nativeMessaging'] + (['alarms'] if tool == 'rapido' else []),
                    action={'default_title': '请从中台任务打开采集页'},
                    background={'service_worker': 'background.js', 'type': 'module'},
                    content_security_policy={'extension_pages': "script-src 'self'; object-src 'none'; connect-src 'none'"})
    files = {name: read(prefix + name) for name in FILES[tool]}
    for name in ('collector.html', 'collector-page.js'):
        files[name] = read('delivery/p4/collector-extension/' + name)
    worker = "import './coupon/collector-worker.js';\n" if tool == 'rapido' else ''
    files['background.js'] = (worker + "chrome.action.onClicked.addListener(()=>chrome.tabs.create({url:chrome.runtime.getURL('collector.html')}));\n").encode()
    files['collector-brand.js'] = ('export const TOOL=' + json.dumps(tool) + ';\n').encode()
    files['collector-source.js'] = ("export {PlatformCapture} from './platform-checkpoint.js';\n" if tool == 'columbia' else "export class PlatformCapture {constructor(){throw Error('本任务仅上传后台导出文件');}}\n").encode()
    files['collector-view.js'] = ("export {renderCouponReview} from './coupon/collector-view.js';\n" if tool == 'rapido' else "export function renderCouponReview(){}\n").encode()
    files['manifest.json'] = (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode()
    eid = extension_id(original['key'])
    return files, eid


def internal_assets(read):
    assets = {}
    for tool in FILES:
        files, eid = collect(tool, read)
        files['collector-manifest.json'] = (json.dumps({'mode': 'COLLECTOR_ONLY_V1', 'tool': tool,
            'extension_id': eid, 'launch_url': f'chrome-extension://{eid}/collector.html',
            'files': [{'path': p, 'bytes': len(b), 'sha256': sha256(b).hexdigest()} for p,b in sorted(files.items())]}, indent=2) + '\n').encode()
        assets.update({f'collectors/{tool}/{path}': data for path,data in files.items()})
    return assets
