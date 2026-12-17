import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';

const scripts = ['activity-scope', 'activity-list', 'product-query', 'async-verify', 'review']
  .map(name=>readFileSync(new URL('./extension/'+name+'.js',import.meta.url),'utf8')).join('\n');

function activity(storeCode, bizId, category) {
  const excludeItems = {excludeBrandSkuCode:[],excludeExternalSkuCode:[],excludeOriginSpuCode:[],excludeSpuCode:[]};
  const baseInfo = {
    storeCode, bizId, beginTime:'2028-06-01 00:00:00', endTime:'2028-06-05 23:59:59',
    lastModifyTime:'2028-05-01 12:10:00 +0800', displayTag:'合成标签', sharable:true, shareType:'SAMPLE',
    promotionType:2, subType:'ITEM_ACTIVITY', status:2,
    extensionInfo:JSON.stringify(!category?{rangeType:'ALL',filterExcludeSpu:false}:{...excludeItems,rangeType:'SELECTOR',showExcludeFilter:false,
      filterExcludeSpu:false,selectedExcludeSpuCode:[]})
  };
  const baseLimit = {storeCode, stores:[{storeCode}], limitStoreCode:true, limitAll:!category,
    displayRange:['all_product'], limitCategory:false, excludeItems:{}};
  if (category) Object.assign(baseLimit,{
    displayRange:['specify_category'], categories:[{categoryCode:category.repeat(24)}],
    limitCategory:true, excludeItems, excludeSku:false, excludeSpu:false, excludePlatformSku:false,
    excludeCategory:false, excludeAttribute:false, excludeLabel:false, limitProduct:false, limitSpu:false,
    limitPlatformSku:false, limitAttribute:false, limitLabel:false, limitPriceSchema:false, skus:[], spus:[],
    products:[], itemPools:[], platformSkus:[], labels:[], priceSchemas:[], uploadOssKey:'',catalogValue:'',
    fullSeniorAttributes:'{"conditionType":"0","condiGroups":[],"queryInfo":{}}'
  });
  return {tenantCode:'ANF',baseInfo,baseLimit,extra:'omit'};
}

function run({brand='HCO', change=()=>{},peerCategory,signal,onProgress}={}) {
  const store = brand+'0S01';
  const calls=[], progress=[];
  let lists=0, targets=0;
  const api = {
    async detail(id, stop) {
      stop.throwIfAborted();
      calls.push(id);
      if(id==='P1') targets++;
      const data=activity(store,id,id==='P1'?'a':peerCategory);
      change(id,data,targets);
      return data;
    },
    async request(url,body,stop) {
      stop.throwIfAborted();
      if(url.endsWith('/promotion/list')) {
        calls.push('list');
        const content=[1,2,3,4,5].map(n=>({
          bizId:'P'+n, beginTime:'2028-06-01 00:00:00 +0800', endTime:'2028-06-05 23:59:59 +0800',
          status:n===3?4:2, runningState:false, finalStatus:n===4?1:6, limitStoreCodes:[store],
          subType:'ITEM_ACTIVITY', promotionType:2
        }));
        content[4].beginTime='2028-01-01 00:00:00 +0800';
        content[4].endTime='2028-05-31 23:59:59 +0800';
        change('list',content,++lists);
        return {success:true,data:{total:content.length,content}};
      }
      assert.ok(url.endsWith('/products/search-list'));
      const key = body.conditionRoot.conditions[0].conditions[0].conditions[0].value[0];
      calls.push(key+body.offset);
      const count=key==='a'?101:2;
      const results=Array.from({length:Math.min(100,count-body.offset)},(_,i)=>({spuCode:key+(body.offset+i)}));
      return {success:true,data:{count,results}};
    }
  };
  const context = {AbortController,DOMException,queueMicrotask,pioneerAPI:shop=>{
    assert.equal(shop,store);
    return api;
  }};
  runInNewContext(scripts,context);
  return context.collectReview({brand,activityId:'P1',signal,onProgress:p=>{
    progress.push(structuredClone(p));
    onProgress?.(p);
  }}).then(capture=>({capture:structuredClone(capture),calls,progress}));
}

for(const brand of ['ANF','HCO']) test(brand+' 按批核验，排除已终止及不重叠活动，同类全店优惠无需商品清单',async()=>{
  const {capture,calls,progress}=await run({brand});
  assert.equal(capture.shop_id,brand+'0S01');
  assert.equal(capture.pages.length,2);
  assert.deepEqual(progress,[{read:100,total:101},{read:101,total:101}]);
  assert.deepEqual(calls,['P1','list','a0','P2','a100','a0','a100','P1','list','P2']);
  const common={start:'2028-06-01 00:00:00',end:'2028-06-05 23:59:59',label:'合成标签',sharable:true,shareType:'SAMPLE'};
  const {elapsed_ms,scan,...rest}=capture.evidence;
  assert.equal(scan.length,5);
  assert.deepEqual(scan[0],{id:'P1',shop:brand+'0S01',sub_type:'ITEM_ACTIVITY',kind:2,
    start:'2028-06-01 00:00:00',end:'2028-06-05 23:59:59',status:2,final_status:6});
  assert.ok(Number.isInteger(elapsed_ms)&&elapsed_ms>=0);
  assert.deepEqual(rest,{list_total:5,target:{...common,id:'P1',kind:2,all_products:false},
    peers:[{...common,id:'P2',kind:2,all_products:true}]});
});

test('同期分类独立取数，同范围复用，主任务进度只记录目标活动',async()=>{
  for(const peerCategory of ['a','b']){
    const {capture,calls,progress}=await run({peerCategory});
    assert.deepEqual(capture.evidence.peers[0].codes,
      peerCategory==='a'?capture.pages.flatMap(p=>p.codes):['b0','b1']);
    assert.equal(calls.filter(x=>x==='a0').length,2);
    assert.equal(progress.length,2);
  }
});

test('有效期不一致和规则缺失均中止核对',async()=>{
  for(const change of [
    d=>{d.baseInfo.shareType='  ';},
    d=>{d.baseInfo.beginTime='2028-06-01 01:00:00';},
    d=>{delete d.baseInfo.sharable;}
  ]) {
    await assert.rejects(run({change:(id,data)=>{if(id==='P2') change(data);}}),/排除|有效期|规则/);
  }
});

test('全商品配置必须明确没有排除项',async()=>{
  for (const value of [undefined, '{}', 'bad', '{"rangeType":"ALL","filterExcludeSpu":true}',
    '{"rangeType":"ALL","filterExcludeSpu":false,"extra":true}',
    '{"rangeType":"SELECTOR","filterExcludeSpu":false}']) {
    const {capture}=await run({change:(id,d)=>{if(id==='P2')d.baseInfo.extensionInfo=value;}});
    assert.equal(capture.evidence.peers.length,0);
    assert.equal(capture.evidence.scan[1].id,'P2');
  }
});

test('排除条件未能还原时保留列表供中台标明待核，目标活动则禁止提交',async()=>{
  for(const peerCategory of [undefined,'b']){
    const {capture}=await run({peerCategory,change:(id,d)=>{
      if(id==='P2')d.baseLimit.excludeItems.excludeSpuCode=['abc'];
    }});
    assert.deepEqual(capture.evidence.peers,[]);
    assert.equal(capture.evidence.scan[1].id,'P2');
    assert.equal(capture.total,101);
  }
  await assert.rejects(run({change:(id,d)=>{if(id==='P1')d.baseLimit.excludeSpu=true;}}),/排除/);
});

for (const brand of ['ANF','HCO']) test(brand+' 已排期的目标与同期满折按秒比较，满减和两种运费记录不采集',async()=>{
  const {capture,calls}=await run({brand,change:(id,d)=>{
    if(id==='list'){
      d[0].finalStatus=d[1].finalStatus=2;
      d[1].beginTime=d[0].endTime;
      d[2].status=2; d[2].promotionType=6;
      d[3].finalStatus=6; d[3].promotionType=0;
      d[4].subType='CARRIAGE_ACTIVITY';d[4].endTime=d[0].endTime;
    }else if(id==='P2')d.baseInfo.beginTime=d.baseInfo.endTime;
  }});
  assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2']);
  assert.equal(capture.evidence.scan[3].kind,0);
  assert.equal(capture.evidence.scan[0].final_status,2);
  assert.equal(calls.some(x=>['P3','P4','P5'].includes(x)),false);
});

test('同店同期缺少类型留待核实，不能把未知值当成满减',async()=>{
  const {capture}=await run({change:(id,d)=>{if(id==='list')delete d[1].promotionType;}});
  assert.equal(capture.evidence.scan[1].kind,null);
  assert.deepEqual(capture.evidence.peers,[]);
});

test('列表和详情的状态、类型有冲突，或列表复读改变必须拒绝',async()=>{
  for (const edit of [{promotionType:0},{subType:'CARRIAGE_ACTIVITY'},{status:4}]){
    await assert.rejects(run({change:(id,d)=>{if(id==='P2')Object.assign(d.baseInfo,edit);}}),/发生变化/);
  }
  await assert.rejects(run({change:(id,d,n)=>{if(id==='list'&&n===2)d[3].finalStatus=2;}}),/发生变化/);
});

test('结束前复核同期详情，修改时间、优惠规则和分类范围变化均拒绝提交',async()=>{
  for (const [peerCategory,modify] of [
    [undefined,d=>{d.baseInfo.lastModifyTime='2028-05-01 12:10:01 +0800';}],
    [undefined,d=>{d.baseInfo.sharable=false;}],
    [undefined,d=>{d.baseInfo.shareType='OTHER';}],
    ['b',d=>{d.baseLimit.categories[0].categoryCode='c'.repeat(24);}]
  ]) {
    await assert.rejects(run({peerCategory,change:(id,d,n)=>{if(id==='P2'&&n===2)modify(d);}}),/同期活动.*变化/);
  }
});

test('结束前目标版本、类型或同期集合变化均拒绝完成，列表顺序变化不影响结论',async()=>{
  await assert.rejects(run({change:(id,d,n)=>{if(id==='P1'&&n===2)d.baseInfo.lastModifyTime='2028-05-02 12:10:00 +0800';}}),/发生变化/);
  await assert.rejects(run({change:(id,d,n)=>{if(id==='P1'&&n===2)d.baseInfo.promotionType=3;}}),/发生变化/);
  await assert.rejects(run({change:(id,d,n)=>{if(id==='list'&&n===2)d[1].status=4;}}),/发生变化/);
  await run({change:(id,d,n)=>{if(id==='list'&&n===2)d.reverse();}});
});

test('取消中断商品及同期核验，不返回部分结果',async()=>{
  const controller = new AbortController();
  await assert.rejects(run({signal:controller.signal,onProgress:()=>controller.abort()}),{name:'AbortError'});
});

for (const brand of ['ANF','HCO']) {
  test(brand+' 全商品活动也必须绑定当前店铺并排除额外条件',async()=>{
    for (const edit of [{storeCode:brand==='HCO'?'ANF0S01':'HCO0S01'},{limitStoreCode:false}]) {
      await assert.rejects(run({brand,change:(id,d)=>{
        if(id==='P2')Object.assign(d.baseLimit,edit);
      }}),/店铺/);
    }
    for (const edit of [{uploadOssKey:'list'},{catalogValue:'A'},{extraFilter:true},
      {fullSeniorAttributes:'{"conditionType":"0","condiGroups":[1],"queryInfo":{}}'},
      {categories:[{}]},{limitCategory:true},{limitSpu:true}]) {
      const {capture}=await run({brand,change:(id,d)=>{
        if(id==='P2')Object.assign(d.baseLimit,edit);
      }});
      assert.deepEqual(capture.evidence.peers,[]);
      assert.equal(capture.evidence.scan[1].id,'P2');
    }
  });
  test(brand+' 单个同期活动待核不影响已确认的其他同类活动',async()=>{
    for (const field of ['status','finalStatus','runningState','limitAll','detailStatus']) {
      const {capture}=await run({brand,change:(id,d)=>{
        if(id==='list') {
          d[3].finalStatus=2;
          if(field in d[3]) delete d[3][field];
        }
        if(id==='P4' && field==='limitAll')delete d.baseLimit.limitAll;
        if(id==='P4' && field==='detailStatus')delete d.baseInfo.status;
      }});
      assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2']);
      const row=capture.evidence.scan.find(r=>r.id==='P4');
      assert.ok(row);
      if(field==='status')assert.equal(row.status,null);
      if(['finalStatus','runningState'].includes(field))assert.equal(row.final_status,null);
    }
    await assert.rejects(run({brand,change:(id,d)=>{if(id==='list')delete d[0].status;}}),/状态/);
  });
}
