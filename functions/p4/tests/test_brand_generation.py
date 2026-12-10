"""冻结原表的可选生成：真实原函数、HTTP任务归属及原复核入口。"""
import base64
from hashlib import sha256
from io import BytesIO
import json
import subprocess

from openpyxl import load_workbook
import pytest

from p4 import brand_generation
from p4.brand_engines import ROOT, _sheets, generate_rapido_products
from p4.integration import three_brand_http as fixture
from p4.integration.test_three_brand_http import real_core
from p4.integration.test_rapido_business_http import materials as existing_rapido_materials
from p4.platform import digest
from p4.tests.test_brand_review import setup, WRITE


def materials():
    return {
        'original':fixture.workbook({'三列表':[['商品编码','标题','吊牌价'],['INVALID','SYNTHETIC',80]]}),
        'rules':fixture.workbook({'颜色编码&规格值':[[''],[''],['规则']],
                                 '尺码编码&规格值':[[''],[''],[''],['规则']],
                                 '商品所属分类id':[[''],[''],['规则']]})}


@pytest.mark.parametrize('size_mode', ['old','new'])
def test_generation_calls_unchanged_original_and_preserves_issues(size_mode):
    files = materials()
    actual = generate_rapido_products(files, {'size_mode':size_mode})
    program = "import {generateProducts} from './tools/rapido/product-generator.js';import {toRuleRecords,validateRules} from './tools/rapido/rules-reader.js';let text='';for await(const part of process.stdin)text+=part;const x=JSON.parse(text);process.stdout.write(JSON.stringify(generateProducts({sheets:x.original,ruleSheets:validateRules(toRuleRecords(x.rules)),sizeMode:x.size_mode})));"
    direct = subprocess.run(['node','--input-type=module','-e',program],cwd=ROOT,
        input=json.dumps({**{key:_sheets(value,preserve_errors=True) for key,value in files.items()},'size_mode':size_mode}),
        capture_output=True,text=True,encoding='utf-8',check=True)
    assert actual == json.loads(direct.stdout)
    assert actual['count'] == 1 and actual['sizeMode'] == size_mode and actual['issues']
    assert len(actual['sheets'][0]['rows'][0]) == 12


def test_generation_workbook_keeps_text_and_enforces_original_size_limit(monkeypatch):
    files = materials()
    frozen = {'files':{key:fixture.encoded(key,value) for key,value in files.items()}}
    generated = {'sheets':[{'name':'生成商品信息','rows':[['标题'],['=SYNTHETIC()']]}], 'issues':[], 'sizeMode':'new'}
    packet = brand_generation.processed_workbook(generated,frozen,files)
    with BytesIO(base64.b64decode(packet['base64'])) as content:
        book=load_workbook(content)
        assert book.sheetnames == ['生成商品信息','待确认明细','生成依据']
        assert book.worksheets[0]['A2'].value == '=SYNTHETIC()' and book.worksheets[0]['A2'].data_type == 's'
        book.close()
    monkeypatch.setattr(brand_generation,'MAX_FILE_BYTES',1)
    with pytest.raises(brand_generation.HTTPException) as failure:
        brand_generation.processed_workbook(generated,frozen,files)
    assert failure.value.status_code == 413


def test_generation_execute_without_download_denied_before_reading_source(setup,monkeypatch):
    # 既有权限传输夹具不含 file.download；不能仅凭 execute 返回完整加工文件。
    app,client,_,_=setup
    body={'brand_id':'rapido','application_id':'p4-rapido-review','shop_id':'rapido-shop',
          'standard':{'operation':'listing_before','files':{
              key:fixture.encoded(key,value) for key,value in materials().items()}}}
    task=fixture.json_result(client.post('/api/p4/v1/rapido/tasks',json=body,headers=WRITE),(201,))
    before=app.state.pilot.state.get(task['task_id'])
    def forbidden_read(*args,**kwargs):
        raise AssertionError('无下载权限时不得读取原表或执行生成')
    monkeypatch.setattr(app.state.brand_reviews,'load',forbidden_read)
    monkeypatch.setattr(brand_generation,'generate_rapido_products',forbidden_read)
    response=client.post('/api/p4/v1/rapido/tasks/'+task['task_id']+'/generate-products',
        json={'standard_sha256':task['standard_sha256']},headers=WRITE)
    assert response.status_code == 403 and response.json()['detail'] == 'PERMISSION_DENIED'
    assert app.state.pilot.state.get(task['task_id']) == before


def test_generation_frozen_task_real_http_and_existing_processed_capture(tmp_path,monkeypatch):
    monkeypatch.setenv('P4_HTTP_FIXTURE_SCOPE','rapido')
    standard, _, _ = existing_rapido_materials('listing_before')
    files={key:base64.b64decode(value['base64']) for key,value in standard['files'].items()}
    with real_core(tmp_path) as manifest:
        pilot=manifest['pilots'][0]
        with fixture.functions_server(manifest) as (origin,transport), fixture.session_client(
                origin,manifest['sessions']['user']) as employee, fixture.session_client(
                origin,manifest['sessions']['outsider']) as outsider:
            body={key:pilot[key] for key in ('brand_id','application_id','shop_id')}
            body['standard']={'operation':'listing_before','size_mode':'new',
                'files':{key:fixture.encoded(key,value) for key,value in files.items()}}
            create=fixture.PREFIX+'/rapido/tasks'
            task=fixture.json_result(employee.post(create,json=body,headers={'Idempotency-Key':'node4-generate'}),(201,))
            path=create+'/'+task['task_id']+'/generate-products'
            request={'standard_sha256':task['standard_sha256']}
            assert outsider.post(path,json=request).status_code in (403,404)
            assert employee.post(path,json=request,headers={'X-CSRF-Token':'wrong'}).status_code == 403
            assert employee.post(path,json={**request,'files':{}}).status_code == 422
            assert employee.post(path,json={'standard_sha256':'0'*64}).status_code == 409
            before=fixture.json_result(employee.get(fixture.PREFIX+'/tasks/'+task['task_id']))
            response=fixture.json_result(employee.post(path,json=request))
            assert set(response) == {'task_id','standard_sha256','generated','processed'}
            assert response['task_id'] == task['task_id'] and response['standard_sha256'] == task['standard_sha256']
            assert response['generated'] == generate_rapido_products(files,{'size_mode':'new'})
            # 纯预览不创建另一个任务，不写结果、不替换原表或任务状态。
            same=fixture.json_result(employee.get(fixture.PREFIX+'/tasks/'+task['task_id']))
            assert same == before
            content=base64.b64decode(response['processed']['base64'])
            book=load_workbook(BytesIO(content))
            assert book.sheetnames == ['生成商品信息','待确认明细','生成依据']
            assert list(book.worksheets[0].values) == [tuple(None if value == '' else value for value in row) for row in response['generated']['sheets'][0]['rows']]
            assert book['待确认明细'].max_row == len(response['generated']['issues'])+1
            assert book['生成依据']['B4'].value == sha256(files['rules']).hexdigest()
            book.close()
            final=fixture.json_result(employee.post(create+'/'+task['task_id']+'/captures',json={
                **request,'task_id':task['task_id'],'operation':'listing_before','collection_complete':True,
                'files':{'processed':response['processed']}}))
            assert final['task_id'] == task['task_id'] and final['result']['sizeMode'] == 'new'
            assert final['result']['results'] and final['review_outcome'] == 'PASS'
            assert not response['generated']['issues']
            assert response['generated']['sheets'][0]['rows'][1][:4] == ['CN0021123A095','CN0021123','A','藏蓝']
            assert final['review_result']['result_sha256'] == digest(final['result'])
            assert final['file_archive']['state'] == 'VERIFIED'
            without=body.copy();without['standard']={**body['standard'],'files':{'rules':body['standard']['files']['rules']}}
            missing=fixture.json_result(employee.post(create,json=without,headers={'Idempotency-Key':'node4-no-generation-source'}),(201,))
            refused=employee.post(create+'/'+missing['task_id']+'/generate-products',json={'standard_sha256':missing['standard_sha256']})
            assert refused.status_code == 422 and refused.json()['detail'] == 'GENERATION_ORIGINAL_REQUIRED'
            (tmp_path/'generation-http-evidence.json').write_text(json.dumps({'scope':'SYNTHETIC_NODE_4_GENERATION',
                'task_id':task['task_id'],'standard_sha256':task['standard_sha256'],'result_sha256':final['review_result']['result_sha256'],
                'generated_count':response['generated']['count'],'issues':len(response['generated']['issues']),
                'merchant_access':'NOT_RUN','worker_native_client_executed':False,'actual_core_http_requests':transport.request_count},indent=2))
