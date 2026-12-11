"""Synthetic DOM identity metadata; no merchant records, credentials or network."""
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1] / "tools/rapido/coupon"


def run_node(script, *args):
    result = subprocess.run(["node", "--input-type=module", "-e", script, *args], capture_output=True, timeout=15)
    assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")


def test_coupon_identity_requires_live_merchant_and_keeps_shop_brand_unknown():
    script = r'''
      import assert from 'node:assert/strict';
      const {assertRapidoCouponIdentity}=await import(process.argv[1]);
      const context={tool:'rapido',operation:'coupon',application_id:'p4-rapido-review',shop_id:'sit-rapido-review',coupon_ids:['12']};
      const observed={source:'LIVE_COUPON_DOM',source_url:'https://innoadmin.innourl.cn/inno/bonus.php',subject_count:1,subject:'三星法绅'};
      const verified=assertRapidoCouponIdentity(context,observed);
      assert.equal(verified.context_kind,'MERCHANT_GLOBAL');
      assert.deepEqual(verified.expected_shop,{internal_scope:'sit-rapido-review',code:'GG01',native_id:'19507',name:'微信小程序RD BP'});
      assert.equal(verified.coupon_shop_scope,'UNKNOWN');assert.equal(verified.coupon_brand_scope,'UNKNOWN');
      assert.equal(verified.current,undefined);assert.deepEqual(verified.coupon_ids,['12']);
      assert.throws(()=>assertRapidoCouponIdentity(context));
      assert.throws(()=>assertRapidoCouponIdentity(context,context));
      for(const change of [{source:'TASK_SCOPE'},{source_url:'https://wrong.invalid/'},{source_url:'https://user:password@innoadmin.innourl.cn/inno/bonus.php'},{source_url:'https://innoadmin.innourl.cn/inno2/#/store/store-list'},{subject:'其他主体'},{subject_count:0},{subject_count:2},{subject_count:'1'},{source_url:'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=13'}])assert.throws(()=>assertRapidoCouponIdentity(context,{...observed,...change}));
      for(const change of [{shop_id:'GG01'},{shop_id:'19507'},{shop_id:'other'},{tool:'columbia'},{application_id:'p4-columbia-review'},{operation:'price'},{coupon_ids:[]},{coupon_ids:['12','12']}])assert.throws(()=>assertRapidoCouponIdentity({...context,...change},observed));
      // Default binding concerns registration, and product brand metadata is not coupon applicability.
      for(const extra of [{current:true,is_default_bind:'1'},{product_brand_id:'190'},{product_brand_id:'156'}]){
        const result=assertRapidoCouponIdentity(context,{...observed,...extra});
        assert.equal(result.coupon_shop_scope,'UNKNOWN');assert.equal(result.coupon_brand_scope,'UNKNOWN');assert.equal(result.current,undefined);
      }
    '''
    run_node(script, (ROOT / "collector.js").as_uri())


@pytest.mark.parametrize("scenario", ["success", "wrong_subject", "missing_subject", "ambiguous_subject", "scope", "changed_subject", "closed_detail"])
def test_worker_checks_actual_dom_before_any_coupon_read(scenario):
    script = r'''
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      import {pathToFileURL} from 'node:url';
      import {dirname,join} from 'node:path';
      const scenario=process.argv[2],listeners=[],stored={},tabs=new Map(),captures=[];
      let nextId=1,identityReads=0,businessReads=0,completed=false;
      const context={task_id:'task',tool:'rapido',operation:'coupon',execution_id:'exec',application_id:'p4-rapido-review',shop_id:scenario==='scope'?'other':'sit-rapido-review',standard_sha256:'a'.repeat(64),coupon_ids:['12'],coupon_state:{revision:0,records:[],reviews:{}}};
      const record={url:'https://innoadmin.innourl.cn/inno/bonus.php?act=edit&type_id=12',number:'',fields:{'优惠券名称':'合成券'},publicationStatus:'',warnings:[],pageSchema:[]};
      globalThis.__bridge={async collectorContext(){return structuredClone(context);},async submitCapture(ctx,raw){captures.push(structuredClone(raw));completed=true;return {...ctx,result:{outcome:'UNKNOWN'}};},async submitCouponReview(){throw Error('NOT_REQUESTED');},async finishCollector(){throw Error('NOT_REQUESTED');}};
      const stub='export const {collectorContext,submitCapture,submitCouponReview,finishCollector}=globalThis.__bridge;';
      const stubURL='data:text/javascript;base64,'+Buffer.from(stub).toString('base64');
      let source=readFileSync(process.argv[1],'utf8');
      source=source.replace("'../brand-capture.js'",JSON.stringify(stubURL));
      for(const name of ['collector.js','storage.js'])source=source.replace("'./"+name+"'",JSON.stringify(pathToFileURL(join(dirname(process.argv[1]),name)).href));
      const realTimeout=setTimeout;globalThis.setTimeout=(fn,ms,...args)=>realTimeout(fn,Math.min(ms,2),...args);
      globalThis.fetch=()=>{throw Error('NETWORK_FORBIDDEN');};
      globalThis.chrome={runtime:{id:'synthetic',getURL:p=>'chrome-extension://synthetic/'+p,onMessage:{addListener:fn=>listeners.push(fn)}},storage:{local:{async get(keys){return Object.fromEntries(keys.filter(k=>k in stored).map(k=>[k,structuredClone(stored[k])]));},async set(value){Object.assign(stored,structuredClone(value));}}},tabs:{async create({url}){const tab={id:nextId++,url,status:'complete'};tabs.set(tab.id,tab);return tab;},async get(id){return tabs.get(id);},async update(id,{url}){const tab={id,url,status:'complete'};tabs.set(id,tab);return tab;}},alarms:{onAlarm:{addListener(){}},async create(){},async clear(){}},scripting:{async executeScript(options){
        if(options.func&&!options.args&&options.func.toString().includes('.login_brand')){
          identityReads++;
          const count=scenario==='missing_subject'?0:scenario==='ambiguous_subject'?2:1;
          const subject=scenario==='wrong_subject'||scenario==='changed_subject'&&identityReads>1?'其他主体':'三星法绅';
          globalThis.document={querySelectorAll(selector){assert.equal(selector,'.login_brand');return Array.from({length:count},()=>({getClientRects:()=>[{}],textContent:subject}));}};
          Object.defineProperty(document,'cookie',{get(){throw Error('CREDENTIAL_READ_FORBIDDEN');}});
          globalThis.getComputedStyle=()=>({visibility:'visible'});globalThis.location={href:tabs.get(options.target.tabId).url};
          return [{result:options.func()}];
        }
        if(options.files){businessReads++;return [];}
        if(!options.args)return [];
        if(options.args[0]==='extractForm'){if(scenario==='closed_detail')tabs.delete(options.target.tabId);return [{result:{fields:record.fields,pageSchema:[],warnings:[]}}];}
        return [{result:{entries:[{url:record.url}],next:null,total:1}}];
      }}};
      await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
      const sender={id:'synthetic',url:'chrome-extension://synthetic/collector.html?p4_task=task'};
      const send=type=>new Promise(resolve=>{assert.equal(listeners[0]({target:'p4-collector',task_id:'task',type},sender,resolve),true);});
      assert.equal((await send('START')).ok,true);
      let state;
      for(let i=0;i<150;i++){await new Promise(r=>realTimeout(r,5));const reply=await send('STATE');assert.equal(reply.ok,true,reply.error);state=reply.value;if(!state.busy&&state.mode!=='running')break;}
      assert.equal(state.busy,false);
      if(scenario==='success'||scenario==='closed_detail'){
        assert.equal(completed,true);assert.equal(captures.length,1);assert.ok(identityReads>=3);
        const raw=captures[0];assert.deepEqual(raw.records,[record]);assert.equal(raw.platform_identity.subject,'三星法绅');
        assert.equal(raw.platform_identity.context_kind,'MERCHANT_GLOBAL');assert.equal(raw.platform_identity.coupon_shop_scope,'UNKNOWN');assert.equal(raw.platform_identity.coupon_brand_scope,'UNKNOWN');assert.equal(raw.platform_identity.current,undefined);
      }else{
        assert.equal(completed,false);assert.equal(captures.length,0);assert.equal(state.mode,'paused');
        assert.equal(businessReads,scenario==='changed_subject'?1:0);assert.equal(state.platform_identity,null);
      }
    '''
    run_node(script, str(ROOT / "collector-worker.js"), scenario)
