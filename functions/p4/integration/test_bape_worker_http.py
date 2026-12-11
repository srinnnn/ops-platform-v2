"""③：原Worker与真实Core/Functions；只有商家Backend、签名材料为合成。"""
from base64 import urlsafe_b64encode
from contextlib import ExitStack
import csv
from hashlib import sha256
from io import BytesIO, StringIO
import json
import secrets
import time
from zipfile import ZipFile

import httpx

from p4.bape_client_runtime import BapeClientRuntime, serve_bape_client
from p4.bape_employee import run_bape_assignment
from p4.integration import three_brand_http as http_fixture
from p4.integration.test_three_brand_http import real_core
from p4.platform import digest
from p4.stop_proof import StopProofVerifier, TrustedSigner
from p4.tests.test_bape_client_runtime import Backend, contract
from p4.tools.bape.client_collector.catalog_exports import CatalogExportFile, CatalogExportIntent
from p4.web_device_worker import Worker, portable_stop_context


class SyntheticMerchant(Backend):
    """The original collector receives valid raw ZIP bytes; no local price parsing."""
    def __init__(self, root, content):
        super().__init__(root)
        self.content = content

    def prepare_catalog_export(self, ident, directory):
        self.record('prepare')
        return CatalogExportIntent(ident, 'BAPE', self.store_name, '22', '1',
            '2026-12-09T00:00:00Z', 1, 2, 1, (), 'synthetic-v1', 'ZIP', True)

    def download_catalog_export(self, intent, part, directory):
        self.record('download')
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / '123.zip'
        path.write_bytes(self.content)
        return CatalogExportFile('123', 'catalog.zip', path, sha256(self.content).hexdigest(), len(self.content),
            '2026-12-09T00:00:01Z', '2026-12-09T00:00:02Z', workbook_count=1)


def sample(case):
    code = 'SYNTHETIC0001'
    grain = 'SKU' if case == 'sku_pass' else 'PLU'
    target = code + '01' if grain == 'SKU' else code
    standard = http_fixture.workbook({'Prices': [[grain, '目标价'], [target, '12.30']]})
    header, product = [None] * 24, [None] * 24
    for index, value in {0:'商品编码', 1:'商品ID', 13:'价格类型', 23:'状态'}.items(): header[index] = value
    for index, value in {0:code, 1:'1', 13:'标准价格', 23:'销售中'}.items(): product[index] = value
    workbook = http_fixture.workbook({'SPU信息': [[], header, product], 'SKU信息': [[],
        ['商品编码', 'SKU编码', 'SKU ID', None, '销售价', '吊牌价', '是否禁用'],
        [code, code+'01', '2', None, '12.30', '100', '否'],
        [code, code+'02', '3', None, '12.31', '100', '是' if case == 'disabled_incomplete' else '否']]})
    output = BytesIO()
    with ZipFile(output, 'w') as archive: archive.writestr('synthetic-catalog.xlsx', workbook)
    mapping = {'sheet':'Prices', 'header_row':1, 'code_column':1, 'price_column':2, 'grain':grain}
    return standard, mapping, output.getvalue()


def approve_only(core, manifest, pilot, task):
    """Employee bootstrap only; Worker itself must perform claims and renewals."""
    verifier = urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip('=')
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip('=')
    http_fixture.json_result(core.post('/api/core/v1/automation/my-review-session-grants', json={
        'brand_id':pilot['brand_id'], 'application_id':pilot['application_id'],
        'task_id':task['task_id'], 'code_challenge':challenge}))
    with httpx.Client(base_url=manifest['core_url'], trust_env=False) as client:
        return http_fixture.json_result(client.post('/api/core/v1/automation/review-session-grants/redeem',
                                                    json={'code_verifier':verifier}))


def downloaded(employee, task, item):
    base = '/api/p4/v1/tasks/' + task['task_id'] + '/files/' + item['file_id']
    grant = http_fixture.json_result(employee.post(base + '/access-authorizations'))
    response = employee.get(base, params={'authorization_id':grant['authorization_id']})
    assert response.status_code == 200
    assert len(response.content) == item['size'] and sha256(response.content).hexdigest() == item['sha256']
    return response.content


def verify_reports(case, content, original, capture, task):
    with ZipFile(BytesIO(content)) as package:
        assert set(package.namelist()) == {'capture.zip', 'capture.json', 'summary.json', 'details.csv', 'differences.csv', 'exceptions.csv'}
        assert package.read('capture.zip') == capture
        metadata = json.loads(package.read('capture.json'))
        assert metadata['file']['sha256'] == sha256(capture).hexdigest()
        assert metadata['intent']['run_id'] == task['task_id'] and metadata['intent']['expected_skus'] == 2
        summary = json.loads(package.read('summary.json'))
        tables = {name:list(csv.DictReader(StringIO(package.read(name+'.csv').decode('utf-8-sig'))))
                  for name in ('details', 'differences', 'exceptions')}
    assert summary['source_hash'] == sha256(original).hexdigest()
    assert summary['catalog_products'] == 1 and summary['catalog_skus'] == 2
    assert summary['run_id'] == summary['batch_id'] == task['task_id']
    rows = {row['sku_code']:row for row in tables['details']}
    assert rows['SYNTHETIC000101']['current_price'] == rows['SYNTHETIC000101']['target_price'] == '12.30'
    assert rows['SYNTHETIC000101']['state'] == 'MATCHED'
    if case == 'plu_difference':
        assert summary['result'] == 'DIFFERENCES' and summary['matched_skus'] == summary['different_skus'] == 1
        assert summary['compared_skus'] == 2 and summary['issues'] == 0
        row = rows['SYNTHETIC000102']
        assert row['current_price'] == '12.31' and row['target_price'] == '12.30' and row['state'] == 'MISMATCH'
        assert len(tables['differences']) == 1 and not tables['exceptions']
    elif case == 'sku_pass':
        assert summary['result'] == 'PASS' and summary['compared_skus'] == summary['matched_skus'] == 1
        assert summary['different_skus'] == summary['issues'] == 0 and len(rows) == 1
        assert not tables['differences'] and not tables['exceptions']
    else:
        assert summary['result'] == 'INCOMPLETE' and summary['issues'] == 1
        assert summary['compared_skus'] == summary['matched_skus'] == 1
        row = rows['SYNTHETIC000102']
        assert row['state'] == 'INCOMPLETE' and row['reason'] == 'SKU_STATUS_OR_PRICE_TYPE_UNSUPPORTED'
        assert not tables['differences'] and len(tables['exceptions']) == 1
        assert tables['exceptions'][0]['code'] == 'SYNTHETIC000102'
    return summary, metadata


def test_bape_original_worker_real_core_functions_http(tmp_path, monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE', 'bape')
    records = []
    with real_core(tmp_path) as manifest:
        assert len(manifest['pilots']) == 1 and manifest['pilots'][0]['tool'] == 'bape'
        pilot = manifest['pilots'][0]
        # Isolated synthetic signer only. No installed, company or AF keys are opened.
        signer = (pilot['brand_id'], 'synthetic-bape-worker', b's' * 32)
        verifier = StopProofVerifier({signer[1]:TrustedSigner(
            (pilot['brand_id'], pilot['application_id'], pilot['shop_id']), signer[2])})
        factory = http_fixture.create_pilot_app
        def configured_app(*args, **kwargs):
            return factory(*args, **kwargs, stop_proof_verifier=verifier)
        monkeypatch.setattr(http_fixture, 'create_pilot_app', configured_app)
        with http_fixture.functions_server(manifest) as (origin, transport), http_fixture.session_client(
                origin, manifest['sessions']['user']) as employee, http_fixture.session_client(
                manifest['core_url'], manifest['sessions']['user']) as core:
            for case, outcome in (('plu_difference','FAIL'), ('sku_pass','PASS'), ('disabled_incomplete','UNKNOWN')):
                directory = tmp_path / case; directory.mkdir()
                original, mapping, capture = sample(case)
                form = {key:pilot[key] for key in ('brand_id','application_id','shop_id')}
                form['mapping'] = json.dumps(mapping)
                task = http_fixture.json_result(employee.post('/api/p4/v1/bape/price-verifications',
                    data=form, files={'file':('synthetic-standard.xlsx',original)},
                    headers={'Idempotency-Key':'node3-'+case}), (202,))
                grant = approve_only(core, manifest, pilot, task)
                runtime_root = directory / 'synthetic-client'; runtime_root.mkdir(); contract(runtime_root)
                backend = SyntheticMerchant(runtime_root, capture)
                calls = []
                def observe(request): calls.append((request.method, request.url.path))
                with ExitStack() as stack:
                    core_device = stack.enter_context(httpx.Client(base_url=manifest['core_url']+'/api/core/v1/automation/',
                        headers={'Authorization':'Bearer '+grant['device_bearer']}, event_hooks={'request':[observe]}, trust_env=False))
                    remote = stack.enter_context(httpx.Client(base_url=origin, trust_env=False, timeout=60,
                        headers={'Authorization':'Bearer '+grant['device_bearer'], 'X-P4-Resource-Id':grant['resource_id'],
                                 'X-P4-Resource-Generation':str(grant['resource_generation'])}, event_hooks={'request':[observe]}))
                    def runner(remote, local, assignment, *, verify_lease):
                        verify_lease()
                        current = http_fixture.json_result(remote.get('/api/p4/v1/tasks/'+task['task_id']+'/input',
                                                                      headers=Worker.lease_headers(assignment)))
                        scope = portable_stop_context(remote, assignment, current)
                        runtime = BapeClientRuntime(runtime_root, scope, backend.store_name, signer,
                                                    verify_private_root=lambda:None, backend=backend)
                        local_origin = stack.enter_context(serve_bape_client(runtime, 't'*40))
                        local = stack.enter_context(httpx.Client(base_url=local_origin,
                            headers={'Authorization':'Bearer '+'t'*40}, trust_env=False, timeout=60))
                        worker.local = local
                        return run_bape_assignment(remote, local, assignment, verify_lease=verify_lease,
                                                   portable=True, wait=lambda _:None)
                    journal = directory / 'worker.json'
                    worker = Worker(core_device, remote, None, grant['resource_id'], grant['resource_generation'], journal,
                        scope=(pilot['brand_id'], pilot['application_id']), task_id=task['task_id'], runner=runner, online=lambda _:True)
                    deadline = time.monotonic() + 5
                    while True:
                        try:
                            assert worker.step() is True
                            break
                        except RuntimeError as exc:
                            # The original stop endpoint closes on its existing
                            # single-worker queue. Resume this same durable step.
                            if str(exc) != 'P4_STOP_NOT_CONFIRMED' or time.monotonic() >= deadline:
                                raise
                            time.sleep(.01)
                    assert not journal.exists()
                    closure = json.loads((directory/('closure-'+task['execution_id']+'.json')).read_text())
                    assert closure['closure_state'] == 'RECEIVED' and closure['dispatch_state'] == 'EXECUTION_COMPLETED'
                assert sum(path.endswith('/claims') for _,path in calls) == 1
                assert any(path.endswith('/lease-renewals') for _,path in calls)
                assert any(path.endswith('/stop-proof') for _,path in calls)
                assert backend.calls.count('submit') == backend.calls.count('download') == 1
                assert backend.context is backend.page is backend._pw is backend._lock is None
                final = http_fixture.json_result(employee.get('/api/p4/v1/tasks/'+task['task_id']))
                assert final['review_outcome'] == outcome and final['review_result']['producer'] == 'FUNCTIONS'
                assert final['review_result']['result_sha256'] == digest(final['result'])
                assert final['file_archive']['state'] == 'VERIFIED'
                assert downloaded(employee,final,final['file_archive']['inputs']['files'][0]) == original
                output = downloaded(employee,final,final['file_archive']['output']['files'][0])
                summary, metadata = verify_reports(case, output, original, capture, final)
                for name,data in (('standard.xlsx',original),('capture.zip',capture),('result.zip',output)):
                    (directory/name).write_bytes(data)
                for name,data in (('mapping.json',mapping),('capture-metadata.json',metadata),('task-receipt.json',final),
                                  ('worker-closure.json',closure)):
                    (directory/name).write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf-8')
                records.append({'case':case,'task_id':task['task_id'],'execution_id':task['execution_id'],
                    'outcome':outcome,'original_result':summary['result'],'closure_state':'RECEIVED',
                    'standard_sha256':sha256(original).hexdigest(),'capture_sha256':sha256(capture).hexdigest(),
                    'result_zip_sha256':sha256(output).hexdigest(),'worker_http_calls':len(calls)})
            report = {'scope':'SYNTHETIC_NODE_3_BAPE_WORKER_HTTP','worker':'ORIGINAL_WORKER_STEP_HTTP',
                      'worker_executed':True,'installed_binary_executed':False,
                      'merchant_backend':'SYNTHETIC','signer':'SYNTHETIC','actual_merchant_access':'NOT_RUN',
                      'actual_chrome_closed':'NOT_VERIFIED','core_functions_responses':'REAL_HTTP',
                      'functions_algorithm':'ORIGINAL','samples':records}
            (tmp_path/'node3-bape-evidence.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
