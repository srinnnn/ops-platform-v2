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
    def test_legacy_protocol_preserves_only_the_exact_same_executable(self):
        class Handle(str):
            def __enter__(self): return self
            def __exit__(self, *args): pass
        key = r'Software\Classes\ops-p4-review\shell\open\command'
        executable = 'C:/synthetic/agent.exe'
        for command, accepted in [('"'+executable+'" --review-url "%1"', True),
                                  ('"C:/other/agent.exe" --review-url "%1"', False),
                                  ('"'+executable+'" --other "%1"', False)]:
            with self.subTest(command=command), tempfile.TemporaryDirectory() as folder:
                root = Path(folder); collectors = root / 'collectors'
                data = root / 'OpsPlatformAgent/data'; data.mkdir(parents=True)
                for tool, ident in [('rapido','a'*32),('columbia','b'*32),('rituals','c'*32)]:
                    target = collectors / tool; target.mkdir(parents=True)
                    (target / 'collector-manifest.json').write_text(json.dumps({'extension_id':ident}))
                protocol= r'Software\Classes\ops-p4-review'
                saved = {key:command,protocol:'URL:OPS AF/HCO Review'}
                untouched_root=saved[protocol]
                def opened(hive, path):
                    if path not in saved: raise FileNotFoundError()
                    return Handle(path)
                registry = SimpleNamespace(HKEY_CURRENT_USER=1, REG_SZ=1, OpenKey=opened,
                    QueryValueEx=lambda handle,name:(saved[str(handle)],1), CreateKey=lambda hive,path:Handle(path),
                    SetValueEx=lambda handle,name,reserved,kind,value:saved.__setitem__(str(handle),value) if name=='' else None)
                with patch.dict(sys.modules,{'winreg':registry,'private_data':SimpleNamespace(ensure_private_data_dir=lambda *a,**kw:data)}), patch.dict(
                        p4_components.os.environ,{'LOCALAPPDATA':str(root)}), patch.object(p4_components.sys,'executable',executable), patch.object(
                        p4_components,'prepare_collectors',return_value=collectors), patch.object(p4_components,'collector_browser') as browser:
                    if accepted:
                        p4_components.setup_integration()
                        browser.return_value.start.assert_called_once()
                        self.assertEqual(saved[key],command)
                        self.assertEqual(saved[protocol],untouched_root)
                        # A supported upgrade accepts precisely the old pair, never a foreign path.
                        paths = [data / 'p4-native.json', data / 'p4-native-host.json']
                        installed = [path.read_bytes() for path in paths]
                        cfg, host = map(json.loads, installed)
                        del cfg['origins']['chrome-extension://' + 'c'*32 + '/']
                        del cfg['collector_channels']['rituals']
                        host['allowed_origins'].pop()
                        for path, value in zip(paths, (cfg,host)):
                            path.write_bytes((json.dumps(value,ensure_ascii=False,indent=2)+'\n').encode())
                        old = [path.read_bytes() for path in paths]
                        active = data / 'p4-sessions' / 'rapido-collector.json'
                        active.write_text('active')
                        with self.assertRaises(RuntimeError):
                            p4_components.setup_integration()
                        self.assertEqual(old,[path.read_bytes() for path in paths])
                        active.unlink()
                        p4_components.setup_integration()
                        self.assertEqual(installed,[path.read_bytes() for path in paths])
                        paths[1].write_bytes(b'{}')
                        with self.assertRaises(RuntimeError):
                            p4_components.setup_integration()
                        self.assertEqual(paths[1].read_bytes(),b'{}')
                    else:
                        with self.assertRaisesRegex(RuntimeError,'已有其他采集入口'):
                            p4_components.setup_integration()
                        browser.assert_not_called()
                        self.assertEqual(saved[key],command)

    def test_prepare_exit_codes_exclude_private_exception_text(self):
        for code in range(41,48):
            def fail(progress):
                progress(code)
                raise ValueError('sensitive-name')
            with patch.object(sys, 'argv', ['agent.exe','--p4-prepare']), patch.object(p4_components,'setup_integration',fail):
                self.assertEqual(app.main(), code)

    def test_exact_host_case_only_and_immutable_metadata(self):
        import json
        with tempfile.TemporaryDirectory() as folder:
            exe=Path(folder)/'Agent.exe'
            exe.write_bytes(b'fixture')
            expected={'path':str(exe),'allowed_origins':['chrome-extension://abc/'],'type':'stdio'}
            def check(**changes):
                raw=(json.dumps(dict(expected, **changes),indent=2)+'\n').encode()
                return p4_components._matches_configuration(raw, expected)
            self.assertTrue(check())
            if sys.platform=='win32':
                self.assertTrue(check(path=str(exe).lower()))
            for bad in (str(exe.parent)+r'\.\Agent.exe',str(exe)+' ',str(exe)+' --other',
                        str(exe)+'\n',str(exe.with_name('other.exe')),str(exe).replace('Agent','AGENT~1')):
                self.assertFalse(check(path=bad))
            self.assertFalse(check(allowed_origins=['chrome-extension://ABC/']))
            self.assertFalse(check(type='STDIO'))
            self.assertFalse(check(extra=True))

    def test_invalid_review_scope_never_starts_a_browser(self):
        with patch.object(p4_components,'collector_browser',side_effect=AssertionError('Chrome must not start')):
            with self.assertRaises(ValueError):
                p4_components.start_review('ops-p4-review://start?brand_id=wrong&application_id=p4-rapido-review&task_id=task')

    def test_af_scope_cannot_enter_parent_collector_or_open_browser(self):
        link="ops-p4-review://start?brand_id=e4df136a99874a164cf5910e8f8921c9&application_id=p4-anf-hco-review&task_id=synthetic"
        with patch("browser_control.BrowserControl") as browser,self.assertRaises(ValueError):p4_components.start_review(link)
        browser.assert_not_called()

    def test_portable_control_is_explicitly_passed_in_the_same_process(self):
        control = object()
        entry = SimpleNamespace(main=lambda **kw:kw)
        with patch.object(p4_components.importlib,'import_module',return_value=entry), patch.object(p4_components.sys,'argv',[]), patch.object(
                p4_components.sys,'path',list(sys.path)), patch.object(p4_components.runpy,'run_module') as child:
            result = p4_components.run_component('portable',[],collector_control=control)
            self.assertIs(result['collector_control'],control)
            child.assert_not_called()

    def test_journal_only_start_does_not_open_new_chrome(self):
        from p4.collector_stop_receipts import SCOPES
        application='p4-rapido-review'; brand,store,_=SCOPES[application]
        link='ops-p4-review://start?brand_id='+brand+'&application_id='+application+'&task_id=synthetic-task'
        with tempfile.TemporaryDirectory() as folder:
            data=Path(folder)
            with patch.dict(sys.modules,{'private_data':SimpleNamespace(ensure_private_data_dir=lambda *a,**kw:data)}), patch.object(
                    p4_components,'prepare_collectors',return_value=data), patch.object(p4_components,'collector_browser') as factory, patch(
                    'p4.collector_stop_receipts.configured_tool_signer',return_value=((brand,application,store),'synthetic',b'z'*32)), patch.object(
                    p4_components,'run_component') as run:
                browser=factory.return_value; browser.context=None; browser.playwright=None
                def resume(*args,**kwargs):
                    self.assertIsNotNone(kwargs['collector_control'])
                    self.assertTrue(kwargs['collector_control'].close_browser())
                run.side_effect=resume
                p4_components.start_review(link)
                browser.start.assert_not_called()

    def test_task_grant_uses_existing_current_user_dpapi_without_identity_overwrite(self):
        from device_identity import _dpapi
        from p4.collector_stop_receipts import CollectorStopControl, SCOPES
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); application='p4-rapido-review'; brand,store,_=SCOPES[application]
            scope={'brand_id':brand,'application_id':application,'task_id':'synthetic-task'}
            grant={'device_bearer':'synthetic-private-value','resource_id':'synthetic-resource'}
            control=CollectorStopControl(root,((brand,application,store),'synthetic',b'z'*32),lambda:True,lambda:None,
                                         root/'channel.json',crypt=_dpapi)
            control.save_grant(scope,'https://synthetic.invalid',grant)
            self.assertNotIn(grant['device_bearer'].encode(),control.grant_path.read_bytes())
            self.assertEqual(control.load_grant(scope,'https://synthetic.invalid'),grant)
            self.assertEqual(len(list(root.iterdir())),1)
            control.completed();self.assertFalse(control.grant_path.exists())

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
        self.assertNotIn('p4/runtime.py', files)
        self.assertIn('p4/collector_transport.py', files)
        self.assertIn('p4/brand_capture_bridge.py', files)
        for path in files:
            self.assertNotIn('/original/', path)
            self.assertNotIn('brand_engines', path)
            self.assertFalse(path.endswith('.zip'))
        pinned = json.loads(files['component-manifest.json'])['files']
        for path, expected in pinned.items():
            self.assertEqual(hashlib.sha256(files[path]).hexdigest(), expected)

    def test_every_parent_python_file_matches_the_fixed_shared_closure(self):
        files=build.p4_assets()
        self.assertEqual({p for p in files if p.startswith('p4/') and p.endswith('.py')},p4_components.collector_python_files())
        for denied in ('platform','agent','adapters','runtime','collection_schema','review_result_schema','web_authority','web_employee','bape_stop_receipts'):
            self.assertNotIn('p4/'+denied+'.py',files)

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


class TestBapeLocalWiring(unittest.TestCase):
    def setUp(self):
        before=list(sys.path)
        sys.path.insert(0,str(Path(__file__).resolve().parent.parent / "functions"))
        self.addCleanup(lambda:sys.path.__setitem__(slice(None),before))

    def prepare(self, root):
        from base64 import urlsafe_b64encode
        from p4.tools.bape.client_collector.catalog_export_browser import CATALOG_EXPORT_CHECKS
        data=root/'data'; data.mkdir()
        owned=root/'bape-collector'; owned.mkdir()
        directory=data/'collector-stop-signers'/'bape'; directory.mkdir(parents=True)
        key=directory/'proof.key'; key.write_bytes(urlsafe_b64encode(b's'*32).rstrip(b'='))
        meta=dict(brand_id='b3fcfcc319ba669fae2a92780cc62601',store_id='22',key_id='synthetic',key_file=str(key))
        (directory/'signer.json').write_text(json.dumps(meta),encoding='utf-8')
        contract=dict(version='synthetic',brand_code='BAPE',store_name='Bape商城',store_id='22',operator_id='1',
            identity_encoding='SHA256_NAMES_V1',operator_name_sha256='a'*64,operator_display_name_sha256='b'*64,
            event_type='1',evidence_file='evidence.json',all_goods_query={'type':2,'storeId':'22'},
            record_status_values={'pending':['0','1','2'],'complete':['3'],'failed':[]},container_format='ZIP',
            exclusive_operator=True,binding_window_seconds=120,record_status_rule='GOODS_COUNTS_V1')
        proof={**contract,'kind':'CATALOG_EXPORT_CONTRACT_EVIDENCE','checks':{k:True for k in
            (*CATALOG_EXPORT_CHECKS,'zip_container_members','exclusive_operator_confirmed','record_scope_normalization')}}
        raw=json.dumps(proof).encode();(owned/'evidence.json').write_bytes(raw)
        contract['evidence_sha256']=hashlib.sha256(raw).hexdigest()
        (owned/'catalog-export-contract.json').write_text(json.dumps(contract),encoding='utf-8')
        return data,owned,directory

    def test_read_only_bape_preflight_checks_current_config_and_prior_task_without_minting_credentials(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'OpsPlatformAgent'
            root.mkdir()
            data, owned, directory = self.prepare(root)
            def verify(path, **options):
                self.assertFalse(options['allow_create'])
                self.assertIn(path, (owned, data))
                return path
            guard = SimpleNamespace(ensure_private_data_dir=verify)
            p4_components._pickup_components.cache_clear()
            self.addCleanup(p4_components._pickup_components.cache_clear)
            with patch.dict(sys.modules, {'private_data': guard}), \
                    patch.dict(p4_components.os.environ, {'LOCALAPPDATA': folder}), \
                    patch.object(p4_components, '_checked_component_root', wraps=p4_components._checked_component_root) as check, \
                    patch('secrets.token_urlsafe', side_effect=AssertionError('no bearer while polling')):
                before = {p:p.read_bytes() for p in root.rglob('*') if p.is_file()}
                self.assertIsNone(p4_components.bape_pickup_issue())
                self.assertIsNone(p4_components.bape_pickup_issue())
                check.assert_called_once()
                self.assertFalse((owned/'stop-receipts').exists())
                self.assertEqual(before, {p:p.read_bytes() for p in root.rglob('*') if p.is_file()})
                receipts = owned/'stop-receipts'
                receipts.mkdir()
                pending = receipts/'old.json'
                pending.write_text('{}')
                self.assertEqual(p4_components.bape_pickup_issue(), 'bape_prior')
                pending.unlink()
                self.assertIsNone(p4_components.bape_pickup_issue())
                (owned/'evidence.json').unlink()
                self.assertEqual(p4_components.bape_pickup_issue(), 'bape_contract')
                (directory/'signer.json').unlink()
                self.assertEqual(p4_components.bape_pickup_issue(), 'bape_signer')

    def test_bape_preflight_requires_installed_components_and_local_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            guard = SimpleNamespace(ensure_private_data_dir=lambda path, **kwargs: path)
            with patch.dict(sys.modules, {'private_data': guard}), \
                    patch.dict(p4_components.os.environ, {'LOCALAPPDATA':folder}), \
                    patch.object(p4_components, 'resource_root', return_value=Path(folder)):
                self.assertEqual(p4_components.bape_pickup_issue(), 'bape_folder')
                self.assertEqual(list(Path(folder).iterdir()), [])
                (Path(folder)/'OpsPlatformAgent'/'bape-collector').mkdir(parents=True)
                self.assertEqual(p4_components.bape_pickup_issue(), 'bape_component')

    def test_existing_contract_and_signer_pass_explicitly_without_environment_or_nested_acl(self):
        with tempfile.TemporaryDirectory() as folder:
            data,owned,directory=self.prepare(Path(folder))
            calls=[]
            guard=SimpleNamespace(ensure_private_data_dir=lambda path,**kw:calls.append((path,kw)))
            before=dict(p4_components.os.environ)
            with patch.dict(sys.modules,{'private_data':guard}):
                first=p4_components._bape_configuration(data);second=p4_components._bape_configuration(data)
            self.assertEqual(first['P4_BAPE_COLLECTOR_ROOT'],str(owned))
            self.assertTrue(all(path==owned and kw=={'allow_create':False} for path,kw in calls))
            self.assertNotEqual(first['P4_LOCAL_TOOL_BEARER'],second['P4_LOCAL_TOOL_BEARER'])
            self.assertGreaterEqual(len(first['P4_LOCAL_TOOL_BEARER']),32)
            self.assertEqual(before,dict(p4_components.os.environ))

    def test_prior_unconfirmed_stop_blocks_bape_before_approval(self):
        with tempfile.TemporaryDirectory() as folder:
            data,owned,_=self.prepare(Path(folder))
            receipts=owned/'stop-receipts'
            receipts.mkdir()
            pending=receipts/'old.json'
            pending.write_text('{}')
            guard=SimpleNamespace(ensure_private_data_dir=lambda path,**kw:path)
            with patch.dict(sys.modules,{'private_data':guard}), self.assertRaisesRegex(ValueError,'BAPE_STOP_PRIOR_EXECUTION_UNKNOWN'):
                p4_components._bape_configuration(data)
            self.assertEqual(pending.read_text(),'{}')

    def test_missing_or_wrong_signer_and_evidence_reject_before_collectors_or_browser(self):
        link='ops-p4-review://start?brand_id=b3fcfcc319ba669fae2a92780cc62601&application_id=p4-bape-price-verification&task_id=synthetic'
        for failure in ('signer-missing','wrong-scope','evidence-missing','evidence-tampered','unchecked-contract'):
            with self.subTest(failure=failure),tempfile.TemporaryDirectory() as folder:
                data,owned,directory=self.prepare(Path(folder))
                if failure=='signer-missing':(directory/'signer.json').unlink()
                if failure=='wrong-scope':
                    p=directory/'signer.json';value=json.loads(p.read_text());value['store_id']='other';p.write_text(json.dumps(value))
                if failure=='evidence-missing':(owned/'evidence.json').unlink()
                if failure=='evidence-tampered':(owned/'evidence.json').write_text('{}')
                if failure=='unchecked-contract':
                    p=owned/'evidence.json';proof=json.loads(p.read_text());proof['checks']['all_goods_scope']=False;raw=json.dumps(proof).encode();p.write_bytes(raw)
                    p=owned/'catalog-export-contract.json';contract=json.loads(p.read_text());contract['evidence_sha256']=hashlib.sha256(raw).hexdigest();p.write_text(json.dumps(contract))
                guard=SimpleNamespace(ensure_private_data_dir=lambda path,**kw:path)
                with patch.dict(sys.modules,{'private_data':guard}),patch.dict(p4_components.os.environ,{'LOCALAPPDATA':str(data.parent.parent)}),patch.object(p4_components,'prepare_collectors') as prepare,patch.object(p4_components,'collector_browser') as browser:
                    # start_review uses its fixed BASE path; only redirect that first guard to the synthetic BASE.
                    guard.ensure_private_data_dir=lambda path,**kw:data if Path(path).name=='data' else path
                    with self.assertRaises(ValueError) as error:p4_components.start_review(link)
                    self.assertNotIn('ssss',str(error.exception));prepare.assert_not_called();browser.assert_not_called()

    def test_actual_start_review_validates_then_passes_bape_settings_without_browser_start(self):
        link='ops-p4-review://start?brand_id=b3fcfcc319ba669fae2a92780cc62601&application_id=p4-bape-price-verification&task_id=synthetic'
        with tempfile.TemporaryDirectory() as folder:
            data,owned,directory=self.prepare(Path(folder))
            guard=SimpleNamespace(ensure_private_data_dir=lambda path,**kw:data if Path(path).name=='data' else path)
            with patch.dict(sys.modules,{'private_data':guard}),patch.object(p4_components,'prepare_collectors',return_value=Path(folder)),patch.object(p4_components,'collector_browser') as factory,patch.object(p4_components,'run_component') as run:
                before=dict(p4_components.os.environ)
                p4_components.start_review(link)
                args,kwargs=run.call_args
                self.assertEqual(args[0],'portable');self.assertEqual(kwargs['bape_config']['P4_BAPE_COLLECTOR_ROOT'],str(owned))
                self.assertGreaterEqual(len(kwargs['bape_config']['P4_LOCAL_TOOL_BEARER']),32)
                factory.return_value.start.assert_not_called();factory.return_value.close.assert_called_once()
                self.assertEqual(before,dict(p4_components.os.environ))

    def test_bape_config_reaches_portable_main_as_local_argument(self):
        config={'synthetic':'reference'}
        entry=SimpleNamespace(main=lambda **kw:kw)
        with patch.object(p4_components.importlib,'import_module',return_value=entry),patch.object(p4_components.sys,'argv',[]),patch.object(p4_components.sys,'path',list(sys.path)),patch.object(p4_components.runpy,'run_module') as child:
            result=p4_components.run_component('portable',[],bape_config=config)
            self.assertIs(result['bape_config'],config);child.assert_not_called()


if __name__ == '__main__':
    unittest.main()
