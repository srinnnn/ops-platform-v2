"""Build only the files referenced by the current Chrome manifest."""
import hashlib
import io
import json
from pathlib import Path
import sys
from zipfile import ZipFile, ZipInfo

frontend = Path(__file__).resolve().parents[1]
source = frontend / 'anf-extension' / 'extension'
destination = frontend / 'frontend' / 'public' / 'assets' / 'anf-review'
manifest = json.loads((source / 'manifest.json').read_text('utf-8'))
names = {'manifest.json', manifest['background']['service_worker'],
         manifest['action']['default_popup'], 'popup.js', 'popup.css',
         'background.js', 'bape-browser.js'}
if (manifest['background']['service_worker'] != 'worker.js'
        or (source / 'worker.js').read_text('utf-8').strip() !=
        "'use strict';\nimportScripts('background.js', 'bape-browser.js');"
        or manifest['host_permissions'] != ['https://pioneer.baozun.com/*']
        or any(key in manifest for key in ('optional_host_permissions', 'permissions',
                                           'optional_permissions', 'externally_connectable'))):
    raise SystemExit('请核对插件的正式权限和后台脚本，禁止分发测试环境设置。')
for script in manifest['content_scripts']:
    if script['matches'] not in (['https://rscsiyu-sit.baozun.com/*'], ['https://pioneer.baozun.com/*'],
                                  ['https://weisas-admin.baozun.com/newframe/*']):
        raise SystemExit('插件仅允许业务清单中的工作台和商家页面。')
    names.update(script['js'])
if names.intersection({'jobs.js','pioneer.js','portal.js','relay.js'}):
    raise SystemExit('不允许将页面自动化脚本打包到后台复查插件。')
result = io.BytesIO()
with ZipFile(result, 'w') as archive:
    for name in sorted(names):
        path = (source / name).resolve()
        if path.parent != source or path.name != name:
            raise SystemExit('插件文件必须在扩展目录内。')
        data = path.read_text('utf-8').encode('utf-8')
        info = ZipInfo(name)
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, data)
content = result.getvalue()
sha = hashlib.sha256(content).hexdigest()
filename = 'Workspace-SIT-' + manifest['version'] + '-' + sha[:12] + '.zip'
target = destination / filename
if sys.argv[1:] == ['--check']:
    if not target.is_file() or target.read_bytes() != content:
        raise SystemExit('请重新生成插件包，并同步下载地址和摘要。')
    portal = (frontend / 'frontend/src/downloads/EmployeeClientDownload.tsx').read_text('utf-8')
    if filename not in portal or sha not in portal or ('插件 ' + manifest['version']) not in portal:
        raise SystemExit('门户下载地址或校验值与当前插件包不符。')
elif len(sys.argv) != 1:
    raise SystemExit('仅支持 --check 或不带参数。')
elif not target.exists():
    with target.open('xb') as out:
        out.write(content)
elif target.read_bytes() != content:
    raise SystemExit('同名文件内容不一致，停止生成。')
print(filename, sha, len(content))
