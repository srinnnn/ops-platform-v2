"""Synthetic Chrome RPC tests; never connects to a merchant or external service."""
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1] / "tools" / "rapido" / "coupon"


def test_coupon_capture_completeness_and_original_review_fingerprints():
    script = r'''
      import assert from 'node:assert/strict';
      const {assertCompleteCapture,couponReviewPacket,sameRawRecords}=await import(process.argv[1]);
      const row={url:'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=12'};
      const job={mode:'done',records:[row],issues:[],queue:[],retryQueue:null,nextUrl:null,visited:['page1'],paginationComplete:true,total:1,discovered:['12']};
      assert.deepEqual(assertCompleteCapture(job,['12']).records,[row]);
      assert.equal(sameRawRecords([{fields:{b:'2',a:'1'}}],[{fields:{a:'1',b:'2'}}]),true);
      assert.equal(sameRawRecords([{fields:{b:'2',a:'1'}}],[{fields:{a:'changed',b:'2'}}]),false);
      for(const change of [{issues:[{error:'failed'}]},{queue:[row]},{nextUrl:'page2'},{visited:[]},{paginationComplete:false},{records:[row,row]},{records:[]},{total:2},{mode:'paused'}])assert.throws(()=>assertCompleteCapture({...job,...change},['12']));
      const context={standard_sha256:'a'.repeat(64),coupon_state:{capture_sha256:'b'.repeat(64),revision:3,records:[{key:'12',data:'original-data',rules:'original-rules'}]}};
      const msg={key:'12',status:'passed',note:'人工确认',data:'original-data',rules:'original-rules',expected_revision:3};
      assert.equal(couponReviewPacket(context,msg).expected_revision,3);
      for(const change of [{data:'changed'},{rules:'changed'},{expected_revision:2},{status:'PASS'},{key:'other'},{note:'x'.repeat(501)}])assert.throws(()=>couponReviewPacket(context,{...msg,...change}));
    '''
    subprocess.run(["node", "--input-type=module", "-e", script, (ROOT / "collector.js").as_uri()], check=True, capture_output=True)


@pytest.mark.parametrize("scenario", ["success", "issues", "missing", "loop", "unknown", "scope"])
def test_collector_worker_pages_checkpoints_upload_and_manual_revision(scenario):
    script = r'''
      import assert from 'node:assert/strict';
      const scenario=process.argv[2],listeners=[],stored={},tabs=new Map(),calls=[];
      const prefix='chrome-extension://synthetic/';
      let nextId=1,completed=false,revision=0,detailFailed=false;
      const record={url:'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=12',number:'',fields:{'优惠券名称':'合成券'},publicationStatus:'',warnings:[],pageSchema:[]};
      const row={key:'12',record,data:JSON.stringify([record.fields,record.pageSchema]),rules:'[]',status:'pending',checks:[]};
      const context=()=>({task_id:'task',tool:'rapido',application_id:'p4-rapido-review',shop_id:'sit-rapido-review',operation:'coupon',execution_id:'exec',standard_sha256:'a'.repeat(64),coupon_ids:['12'],coupon_state:{revision,capture_sha256:completed?'b'.repeat(64):null,records:completed?[row]:[],rules:completed?{}:null,reviews:revision?{'12':{status:'passed'}}:{}}});
      const realTimeout=setTimeout;globalThis.setTimeout=(fn,ms,...args)=>realTimeout(fn,Math.min(ms,2),...args);
      globalThis.chrome={
        runtime:{id:'synthetic',getURL:p=>prefix+p,onMessage:{addListener:f=>listeners.push(f)},sendNativeMessage(host,msg,reply){
          calls.push(msg);
          if(msg.op==='collector_context')return reply({ok:true,result:context()});
          if(msg.op==='collector_capture'){
            assert.equal(msg.packet.records.length,1);assert.deepEqual(msg.packet.records[0],record);assert.equal(msg.packet.collection_complete,true);assert.equal(msg.packet.outcome,undefined);assert.equal(msg.packet.platform_identity.subject,'三星法绅');assert.equal(msg.packet.platform_identity.coupon_shop_scope,'UNKNOWN');assert.equal(msg.packet.platform_identity.coupon_brand_scope,'UNKNOWN');
            if(scenario==='unknown')return reply({ok:false,error:'synthetic unknown'});
            completed=true;return reply({ok:true,result:{...context(),result:{outcome:'UNKNOWN'},review_result:{producer:'FUNCTIONS'}}});
          }
          if(msg.op==='collector_coupon_review'){
            assert.equal(msg.packet.expected_revision,revision);assert.equal(msg.packet.reviews[0].status,'passed');revision++;
            return reply({ok:true,result:{...context(),coupon_review_revision:revision,capture_sha256:'b'.repeat(64),result:{outcome:'UNKNOWN'},coupon_review_result:{outcome:'UNKNOWN'},review_result:{producer:'FUNCTIONS'}}});
          }
          if(msg.op==='collector_finish')return reply({ok:true,result:{finished:true}});
          throw Error('Unexpected native RPC: '+msg.op);
        }},
        storage:{local:{async get(keys){return Object.fromEntries(keys.filter(k=>k in stored).map(k=>[k,structuredClone(stored[k])]));},async set(values){Object.assign(stored,structuredClone(values));}}},
        tabs:{async create({url}){const t={id:nextId++,url,status:'complete'};tabs.set(t.id,t);return t;},async get(id){return tabs.get(id);},async update(id,{url}){const t={id,url,status:'complete'};tabs.set(id,t);return t;}},
        scripting:{async executeScript(options){
          if(options.func&&!options.args&&options.func.toString().includes('.login_brand')){
            globalThis.document={querySelectorAll(selector){assert.equal(selector,'.login_brand');return [{getClientRects:()=>[{}],textContent:'三星法绅'}];}};
            Object.defineProperty(document,'cookie',{get(){throw Error('CREDENTIAL_READ_FORBIDDEN');}});
            globalThis.getComputedStyle=()=>({visibility:'visible'});globalThis.location={href:tabs.get(options.target.tabId).url};
            return [{result:options.func()}];
          }
          if(options.files||!options.args)return [];
          if(options.args[0]==='extractForm'){
            if(scenario==='issues'&&!detailFailed){detailFailed=true;return [{result:{error:'synthetic form failure'}}];}
            return [{result:{fields:record.fields,pageSchema:[],warnings:[]}}];
          }
          const url=tabs.get(options.target.tabId).url;
          const page2=url.includes('page=2');
          if(!page2)return [{result:{entries:[{url:record.url.replace('12','99')}],next:'https://innoadmin.innourl.cn/inno/bonus.php?page=2',total:2}}];
          return [{result:{entries:[{url:scenario==='missing'?record.url.replace('12','98'):record.url}],next:scenario==='loop'?'https://innoadmin.innourl.cn/inno/bonus.php?from=pre':null,total:2}}];
        }},
        alarms:{onAlarm:{addListener(){}},async create(){},async clear(){}}
      };
      await import(process.argv[1]);
      const sender={id:'synthetic',url:prefix+'collector.html?p4_task=task'};
      async function send(type,extra={}){return new Promise(resolve=>{assert.equal(listeners[0]({target:'p4-collector',task_id:'task',type,...extra},sender,resolve),true);});}
      if(scenario==='scope'){assert.equal((await send('START',{task_id:'wrong'})).ok,false);assert.equal(calls.length,0);process.exit(0);}
      assert.equal((await send('START')).ok,true);
      let state;
      for(let i=0;i<150;i++){await new Promise(r=>realTimeout(r,5));const r=await send('STATE');assert.equal(r.ok,true,r.error);state=r.value;if(!state.busy&&state.mode!=='running')break;}
      assert.equal(state.busy,false);
      if(scenario==='success'){
        assert.equal(completed,true);assert.equal(state.visited.length,2);assert.deepEqual(state.discovered,['99','12']);
        assert.equal(state.records.length,1);assert.equal(state.uploadState,'VERIFIED');
        const stale=await send('SAVE_REVIEW',{key:'12',status:'passed',note:'人工确认',data:row.data,rules:row.rules,expected_revision:9});assert.equal(stale.ok,false);
        const saved=await send('SAVE_REVIEW',{key:'12',status:'passed',note:'人工确认',data:row.data,rules:row.rules,expected_revision:0});assert.equal(saved.ok,true,saved.error);assert.equal(revision,1);assert.equal((await send('STATE')).value.finished,true);
        assert.equal((await send('SAVE_REVIEW',{key:'12',status:'passed',note:'旧页面',data:row.data,rules:row.rules,expected_revision:0})).ok,false);
      }else if(scenario==='unknown'){
        assert.equal(state.uploadState,'UNKNOWN');assert.equal((await send('RESUME')).ok,false);
        assert.equal(calls.filter(x=>x.op==='collector_capture').length,1);
      }else{
        assert.equal(completed,false);assert.equal(calls.filter(x=>x.op==='collector_capture').length,0);
        if(scenario==='issues'){
          assert.equal(state.issues.length,1);assert.equal((await send('RETRY')).ok,true);
          for(let i=0;i<150&&!completed;i++)await new Promise(r=>realTimeout(r,5));assert.equal(completed,true);
        }
      }
      const checkpoint=stored['coupon:platform:task'];assert.ok(checkpoint);assert.equal(checkpoint.platform.task_id,'task');
    '''
    result = subprocess.run(["node", "--input-type=module", "-e", script, (ROOT / "collector-worker.js").as_uri(), scenario], capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")
