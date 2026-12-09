"""Internal collector resources belong to the existing client, with no engine payload."""
import ast
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import build
import p4_components
import app
import sys
import importlib.util
from types import SimpleNamespace
from browser_control import BrowserControl


class TestP4Components(unittest.TestCase):
    def test_default_device_window_does_not_prepare_task_collectors(self):
        with patch.object(app.sys,'frozen',True,create=True),patch.object(app.sys,'executable','C:/synthetic/agent.exe'),patch.object(app.sys,'argv',['agent.exe']),patch.object(p4_components,'prepare_collectors',side_effect=AssertionError('Task work delayed the device window')),patch.dict(sys.modules,{'sit_window':SimpleNamespace(run_sit_window=lambda:None)}):
            self.assertEqual(app.main(),0)
    def test_same_binary_routes_setup_and_cached_uninstaller_to_original_ui(self):
        spec=importlib.util.spec_from_file_location('installer',Path(__file__).parent/'packaging/installer.py')
        installer=importlib.util.module_from_spec(spec);spec.loader.exec_module(installer)
        for executable,args in [('C:/synthetic/OpsEmployeeAgentSetup.exe',[]),('C:/synthetic/uninstaller-123.exe',['uninstall'])]:
            with patch.dict(sys.modules,{'installer':installer}),patch.object(app.sys,'frozen',True,create=True),patch.object(app.sys,'executable',executable),patch.object(app.sys,'argv',[executable,*args]),patch.object(installer,'main',return_value=0) as run:
                self.assertEqual(app.main(),0)
                run.assert_called_once_with(payload_source=Path(executable))
    @unittest.skipUnless((Path('C:/Program Files/Google/Chrome/Application/chrome.exe')).is_file(), 'Chrome unavailable')
    def test_internal_extensions_load_in_isolated_browser_and_keep_coupon_images(self):
        with tempfile.TemporaryDirectory(prefix='p4-collector-browser-') as folder:
            base=Path(folder);extensions=base/'internal'
            for name,raw in build.p4_assets().items():
                if name.startswith('collectors/'):
                    target=extensions/name.removeprefix('collectors/');target.parent.mkdir(parents=True,exist_ok=True);target.write_bytes(raw)
            controller=BrowserControl(base/'isolated',collectors={'elpelebimjpllllbjgjmbifbgpggbhbn':extensions/'rapido','bkelninghhoijkmonjhhddegpdonleco':extensions/'columbia'})
            try:
                context=controller.start()
                self.assertFalse((controller.profile/'DevToolsActivePort').exists())
                page=context.new_page();page.route('https://**/*',lambda route:route.abort())
                page.goto('chrome-extension://elpelebimjpllllbjgjmbifbgpggbhbn/collector.html')
                result=page.evaluate('''async()=>{
                  const {renderCouponReview}=await import('./coupon/collector-view.js');
                  const container=document.createElement('section');document.body.append(container);
                  const record={fields:{'优惠券名称':'合成券','分享图片':{kind:'images',items:[{url:'https://innoimage.innourl.cn/synthetic.png',caption:'合成图'},{url:'https://example.com/rejected.png'}]}},pageSchema:[{label:'优惠券名称'},{label:'分享图片'}],warnings:['合成采集提示'],publicationStatus:'合成发布状态'};
                  renderCouponReview(container,{platform:{coupon_state:{records:[{key:'123',record,checks:[]}]}}},()=>{});
                  return {images:container.querySelectorAll('img').length,source:container.querySelector('img').src,text:container.textContent};
                }''')
                self.assertEqual(result['images'],1)
                self.assertIn('innoimage.innourl.cn',result['source'])
                self.assertIn('合成采集提示',result['text'])
                self.assertIn('合成发布状态',result['text'])
                self.assertNotIn('[object Object]',result['text'])
            finally:controller.close()
    def test_internal_component_imports_resolve_without_business_engine(self):
        with patch.object(p4_components.sys, 'path', list(p4_components.sys.path)):
            self.assertTrue(p4_components.check_components())
    def test_resource_closure_is_small_and_computation_free(self):
        files = build.p4_assets()
        self.assertLess(sum(map(len, files.values())), 1_000_000)
        self.assertIn('p4/native_host.py', files)
        self.assertIn('p4/runtime.py', files)
        self.assertIn('p4/brand_capture_bridge.py', files)
        for path in files:
            self.assertNotIn('/original/', path)
            self.assertNotIn('brand_engines', path)
            self.assertFalse(path.endswith('.zip'))
        pinned = json.loads(files['component-manifest.json'])['files']
        for path, expected in pinned.items():
            self.assertEqual(hashlib.sha256(files[path]).hexdigest(), expected)

    def test_every_p4_relative_import_is_packaged(self):
        files = build.p4_assets()
        for path, raw in files.items():
            if path.startswith('p4/') and path.endswith('.py'):
                for node in ast.walk(ast.parse(raw)):
                    if isinstance(node, ast.ImportFrom) and node.level == 1 and node.module:
                        if path.startswith('p4/tools/'):
                            self.assertIn(str(Path(path).parent / (node.module.split('.')[0] + '.py')).replace('\\','/'),files)
                            continue
                        if node.module.startswith('tools.bape.client_collector.'):
                            self.assertIn('p4/' + node.module.replace('.', '/') + '.py', files)
                            continue
                        self.assertIn('p4/' + node.module.split('.')[0] + '.py', files)

    def test_invocation_reuses_worker_without_creating_identity(self):
        with patch.object(p4_components.runpy, 'run_module') as run, patch.object(p4_components.sys, 'argv', []), patch.object(p4_components.sys, 'path', []):
            p4_components.run_component('worker', [])
            run.assert_called_once_with('p4.pilot_worker', run_name='__main__', alter_sys=True)

    def test_frozen_tamper_stops_before_execution(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'component.py').write_bytes(b'tampered')
            (root / 'component-manifest.json').write_text(json.dumps({'files': {'component.py': '0'*64}}))
            with patch.object(p4_components, 'resource_root', return_value=root), patch.object(p4_components.sys, 'frozen', True, create=True), patch.object(p4_components.runpy, 'run_module') as run:
                with self.assertRaisesRegex(RuntimeError, '校验失败'):
                    p4_components.run_component('worker', [])
                run.assert_not_called()

    def test_existing_executable_preserves_component_arguments(self):
        with patch.object(app.sys, 'argv', ['agent.exe', '--p4-component', 'worker', '--journal', 'synthetic.db']), patch.object(p4_components, 'run_component') as run:
            self.assertEqual(app.main(), 0)
            run.assert_called_once_with('worker', ['--journal', 'synthetic.db'])

    def test_browser_origin_routes_to_same_executable_without_new_identity(self):
        origin = 'chrome-extension://' + 'a'*32 + '/'
        with patch.dict(p4_components.os.environ, {'LOCALAPPDATA': 'C:/synthetic'}), patch.object(p4_components, 'run_component') as run:
            self.assertTrue(p4_components.browser_entry([origin, '--parent-window=0']))
            run.assert_called_once_with('native-host', ['--config', str(Path('C:/synthetic') / 'OpsPlatformAgent/data/p4-native.json'), origin])


if __name__ == '__main__':
    unittest.main()
