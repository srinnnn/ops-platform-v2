import hashlib,io,os,sys
from datetime import datetime,timedelta,timezone
from pathlib import Path
import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook
from p4.adapters import LocalHttpReview

ROOT=Path(__file__).resolve().parents[1]
for p in [ROOT/'tools/anf',ROOT/'tools/biore/app/backend',Path(os.environ.get('P4_ORIGINALS',r'C:\Users\ws\Desktop\P4'))/'ANF056/ANF/payload/runtime/Lib/site-packages']:
    sys.path.append(str(p))
deps=ROOT/'work/deps';dll=None
if os.name=='nt' and (deps/'pywin32_system32').exists():
    dll=os.add_dll_directory(str(deps/'pywin32_system32'))
    sys.path.extend([str(deps/'win32'),str(deps/'win32/lib')])

@pytest.mark.parametrize('tool,key',[('anf','workbook_id'),('biore','plan_id')])
def test_standard_must_identify_the_input_actually_executed(tool,key):
    class NoCalls:
        def get(self,*a,**k):pytest.fail('mismatched input must not contact tool')
        def post(self,*a,**k):pytest.fail('mismatched input must not create run')
    with pytest.raises(ValueError,match='INPUT_BINDING'):
        LocalHttpReview(tool,NoCalls(),'checked-standard',{key:'different-input'})({'tool':tool})

@pytest.mark.parametrize('changed',[False,True])
def test_anf_original_api_and_immutable_workbook(tmp_path,changed):
    from anf.app import create_app
    from anf.service import Settings
    from anf.domain import Activity,SHANGHAI,store_for_brand
    from anf.pioneer import ProductPage
    class Browser:
        def __init__(self,p):self.evidence=[];self.product_progress={};self.stage='synthetic'
        def begin(self,*a):pass
        def set_brand(self,b):self.brand=b
        def collect_products(self,aid,progress,source,on_page):
            at=datetime.now(SHANGHAI)
            activity=Activity(aid,'SYNTHETIC','生效中',at-timedelta(hours=1),at+timedelta(hours=1),'SYNTHETIC',(store_for_brand('ANF'),))
            on_page(ProductPage(1,1,('SYNTHETIC01',),source,'a'*64,0,at.isoformat(),aid,store_for_brand('ANF')))
            return activity,['SYNTHETIC01']
        def collect_activities(self,*a):return []
        def close(self):pass
    app=create_app(Settings(tmp_path/'app',tmp_path/'profile',tmp_path/'reviews'),Browser)
    with TestClient(app) as c:
        book=Workbook();book.active.title='standard';book.active.append(['Brand','Price Flag','商品编号']);book.active.append(['ANF','RL','SYNTHETIC01']);out=io.BytesIO();book.save(out)
        response=c.post('/api/workbooks',files={'file':('synthetic.xlsx',out.getvalue(),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')});assert response.status_code==200,response.text
        local=response.json()['workbook_id']
        task={'task_id':'synthetic','tool':'anf','standard_sha256':'0'*64 if changed else hashlib.sha256(out.getvalue()).hexdigest()}
        adapter=LocalHttpReview('anf',c,local,{'workbook_id':local,'sheets':['standard'],'activity_id':'P123','brand':'ANF'},timeout=5)
        if changed:
            with pytest.raises(ValueError,match='STANDARD'):adapter(task)
            assert c.get('/api/reviews').json()['total']==0
        else:
            result=adapter(task);assert result['outcome']=='PASS' and result['complete'],result
            assert result['details']['file_sha256']==task['standard_sha256']

def test_biore_original_api_frozen_plan_and_actual_report(tmp_path):
    from biore_review.api import create_app
    app=create_app(tmp_path/'biore','testtoken',background=False,minimum_free=0)
    with TestClient(app) as c:
        c.headers.update({'Authorization':'Bearer testtoken'})
        now=datetime.now(timezone.utc)
        body={'title':'SYNTHETIC','shop_name':'SYNTHETIC','phase':'现货','phase_start':(now-timedelta(hours=1)).isoformat(),'phase_end':(now+timedelta(hours=1)).isoformat(),'modules':['calculation'],'buyer_scene':'SYNTHETIC','confirmed':True,'entries':[{'id':'row','item_id':'123456','activity_price':'100','target_price':'100','calculation_confirmed':True}]}
        plan=c.post('/api/v1/plans',json=body);assert plan.status_code==200,plan.text
        pid=plan.json()['id'];meta=c.get('/api/v1/p4-standards/'+pid);assert meta.status_code==200,meta.text
        class Collector:
            def get(self,*a,**k):return c.get(*a,**k)
            def post(self,*a,**k):
                result=c.post(*a,**k)
                if a[0]=='/api/v1/runs' and result.status_code==200:
                    finished=c.post('/api/v1/runs/'+result.json()['id']+'/finish');assert finished.status_code==200,finished.text
                return result
        task={'task_id':'synthetic','tool':'biore','standard_sha256':meta.json()['standard_sha256']}
        result=LocalHttpReview('biore',Collector(),pid,{'plan_id':pid,'auto_collect':False},timeout=5)(task)
        assert result['outcome']=='PASS' and result['complete']
        with pytest.raises(ValueError):LocalHttpReview('biore',Collector(),pid,{'plan_id':pid},timeout=5)({**task,'standard_sha256':'0'*64})
