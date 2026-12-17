import json,os,secrets,subprocess
from pathlib import Path
import pytest,httpx

@pytest.fixture
def core(tmp_path):
    exe=os.environ.get('P4_CORE_HARNESS')
    if not exe:pytest.fail('P4_CORE_HARNESS must name the built fixed-SHA fixture')
    token=secrets.token_hex(32)
    p=subprocess.Popen([exe,'-root',str(tmp_path),'-token',token,'-operation-receipts'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    try:
        line=p.stdout.readline()
        if not line:raise RuntimeError(p.stderr.read())
        url=json.loads(line)['url']
        with httpx.Client(base_url=url,timeout=10) as h:
            def req(method,path,actor='admin',expect=200,**kw):
                headers={'X-Synthetic-Identity':actor,'Idempotency-Key':secrets.token_hex(16),**kw.pop('headers',{})}
                r=h.request(method,'/api/core/v1'+path,headers=headers,**kw)
                assert r.status_code==expect,(r.status_code,r.text)
                return r.json()
            def control(op,**kw):
                r=h.post('/fixture/control',headers={'X-Fixture-Token':token},json={'Op':op,**kw});r.raise_for_status();return r.json()
            b=req('POST','/brands',expect=201,json={'name':'P4 Synthetic Brand'})['brand_id']
            req('PATCH','/brands/'+b,json={'status':'ACTIVE','expected_revision':1,'reason':'synthetic setup'})
            actions=['view','execute','file.upload','file.download','file.metadata.read','file.metadata.create']
            req('POST','/applications',expect=201,json={'application_id':'p4-review','module_id':'P4','name':'P4 Review','actions':actions})
            req('PUT',f'/brands/{b}/applications/p4-review',json={'module_id':'P4','enabled':True,'expected_revision':0,'reason':'synthetic setup'})
            for suffix in ('','/modules/P4'):
                req('PUT',f'/employees/user/brands/{b}{suffix}',json={'active':True,'expected_revision':0,'expected_brand_epoch':1,'reason':'synthetic setup'})
            g=req('POST','/employees/user/grants',expect=201,json={'brand_id':b,'module_id':'P4','application_id':'p4-review','actions':actions,'role_id':None,'starts_at':'2020-01-01T00:00:00Z','expires_at':None,'expected_revision':1,'reason':'synthetic setup'})
            yield {'url':url,'req':req,'control':control,'brand':b,'grant':g}
    finally:
        p.terminate()
        try:p.wait(timeout=10)
        except subprocess.TimeoutExpired:p.kill();p.wait()
