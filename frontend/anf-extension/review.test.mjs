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

function rules(kind) {
  return kind===0 ? [
    {conditions:[{key:0,value:'600.00',unit:4}],rewards:[{key:1,value:'120.00',unit:4,limit:100000,baseValue:0}],rank:0},
    {conditions:[{key:0,value:'900.00',unit:4}],rewards:[{key:1,value:'180.50',unit:4,limit:100000,baseValue:0}],rank:1}
  ] : [{conditions:[{key:1,value:'2',unit:2}],rewards:[{key:2,value:'7.5',limit:100000,baseValue:0}],rank:0}];
}

function run({brand='HCO', change=()=>{},peerCategory,signal,onProgress,
  now=()=>Date.parse('2028-05-31T16:00:00.750Z')}={}) {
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
  class Clock extends Date {static now(){return now();}}
  const context = {AbortController,DOMException,queueMicrotask,TextEncoder,Date:Clock,pioneerAPI:shop=>{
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
  assert.deepEqual(calls,['list','P1','a0','P2','a100','a0','a100','list','P1','P2']);
  const common={start:'2028-06-01 00:00:00',end:'2028-06-05 23:59:59',label:'合成标签',sharable:true,shareType:'SAMPLE'};
  const {elapsed_ms,scan,checked_at,...rest}=capture.evidence;
  assert.equal(checked_at,'2028-06-01 00:00:00');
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

for (const brand of ['ANF','HCO']) test(brand+' 满减和折扣同类、跨类双向核对，只提取已核实的优惠规则',async()=>{
  const offers={0:'满 600 元减 120 元，满 900 元减 180.5 元',2:'满 2 件打 7.5 折'};
  for(const target of [0,2]) for(const peer of [0,2]) {
    const {capture,calls}=await run({brand,peerCategory:'a',change:(id,d)=>{
      if(id==='list') {
        d[0].promotionType=target;
        d[1].promotionType=peer;
      } else {
        const kind=id==='P1'?target:peer;
        d.baseInfo.promotionType=kind;
        d.preferentialLimit={rules:rules(kind)};
      }
    }});
    assert.equal(capture.evidence.target.offer,offers[target]);
    assert.deepEqual(capture.evidence.peers.map(p=>[p.id,p.kind,p.offer]),[['P2',peer,offers[peer]]]);
    assert.deepEqual(capture.evidence.peers[0].codes,capture.pages.flatMap(p=>p.codes));
    assert.equal(calls.filter(x=>x==='a0').length,2);
  }
});

for (const brand of ['ANF','HCO']) test(brand+' 同一商品的满赠、买赠和其他同期促销不受目标类型限制',async()=>{
  // Labels are synthetic. Never infer the meaning of a Pioneer type from the label.
  const forms = [
    ['ITEM_ACTIVITY',2,'合成折扣'], ['ITEM_ACTIVITY',3,'合成满赠'], ['ITEM_ACTIVITY',0,'合成满减'],
    ['BINDING_ACTIVITY',2,'合成买赠'], ['FULL_FREE_ACTIVITY',0,'合成活动'],
    ['OPTIONALLY_ACTIVITY',1,'合成活动'], ['EXCHANGE_ACTIVITY',3,'合成活动'],
    ['SINGLE_PRODUCT_ACTIVITY',6,'合成活动'], ['LINEATION_ACTIVITY',7,'合成活动']
  ];
  for(const first of [0,1,2,3]){
    const order = [...forms.slice(first), ...forms.slice(0,first)];
    const {capture,calls}=await run({brand,peerCategory:'a',change:(id,d)=>{
      if(id==='list'){
        const row=d[0];
        d.splice(0,d.length,...order.map(([subType,promotionType],i)=>
          ({...row,bizId:'P'+(i+1),subType,promotionType})));
        return;
      }
      const [subType,promotionType,displayTag]=order[Number(id.slice(1))-1];
      Object.assign(d.baseInfo,{subType,promotionType,displayTag});
      d.preferentialLimit={rules:rules(promotionType)};
    }});
    const {target,peers,scan}=capture.evidence;
    assert.equal(peers.length,order.length-1);
    assert.deepEqual(scan.map(row=>[row.sub_type,row.kind]),order.map(([type,kind])=>[type,kind]));
    const codes=capture.pages.flatMap(page=>page.codes);
    for(const [i,p] of [target,...peers].entries()){
      const [subType,kind,label]=order[i];
      assert.equal(p.id,'P'+(i+1));
      assert.equal(p.kind,kind);
      assert.equal(p.label,label);
      assert.equal('offer' in p,subType==='ITEM_ACTIVITY' && [0,2].includes(kind));
      if(i>0)assert.deepEqual(p.codes,codes);
      assert.equal(calls.filter(x=>x===p.id).length,2);
    }
    assert.equal(calls.filter(x=>x==='a0').length,2);
  }
});

test('保留同类满赠和其他类型同类核对，不从标签或相似规则猜测优惠',async()=>{
  for(const subType of ['ITEM_ACTIVITY','BINDING_ACTIVITY']){
    const fields={subType,promotionType:3};
    const {capture}=await run({change:(id,d)=>{
      if(id==='list'){
        for(const row of d.slice(0,2))Object.assign(row,fields);
      }else{
        Object.assign(d.baseInfo,fields,{displayTag:'满 600 元减 120 元'});
        d.preferentialLimit={rules:rules(0)};
      }
    }});
    assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2']);
    assert.equal('offer' in capture.evidence.target,false);
    assert.equal('offer' in capture.evidence.peers[0],false);
  }
});

test('跨类型商品范围或规则不能确认时保留待核，不影响已核实活动，不推断全店',async()=>{
  for(const peerCategory of [undefined,'b']) for(const edit of [
    d=>{delete d.baseInfo.sharable;}, d=>{d.baseInfo.shareType='';}, d=>{delete d.baseInfo.displayTag;},
    d=>{delete d.baseInfo.lastModifyTime;}, d=>{d.baseInfo.lastModifyTime='2028-02-31 00:00:00 +0800';},
    d=>{delete d.baseLimit.limitAll;}, d=>{d.baseLimit.itemPools=[{id:'other'}];},
    d=>{d.baseLimit.displayRange=['specify_product'];}, d=>{d.baseLimit.excludeSpu=true;}
  ]){
    const other={subType:'FULL_FREE_ACTIVITY',promotionType:3,status:2};
    const {capture,calls}=await run({peerCategory,change:(id,d)=>{
      if(id==='list'){
        Object.assign(d[2],other);
        Object.assign(d[3],other,{finalStatus:6,promotionType:null});
      }
      if(id==='P3'){
        Object.assign(d.baseInfo,other);
        edit(d);
      }
    }});
    assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2']);
    assert.equal(capture.evidence.scan[2].sub_type,other.subType);
    assert.equal(capture.evidence.scan[3].kind,null);
    assert.equal(calls.includes('P4'),false);
  }
});

test('跨类型全店促销也要验证范围，过期、已终止和下一秒接档的不取详情',async()=>{
  const other={subType:'BINDING_ACTIVITY',promotionType:3};
  const {capture,calls}=await run({change:(id,d)=>{
    if(id==='list'){
      for(const row of d.slice(1))Object.assign(row,other);
      Object.assign(d[3],{beginTime:'2028-06-06 00:00:00 +0800',endTime:'2028-06-07 00:00:00 +0800',finalStatus:2});
    } else if (id==='P2')Object.assign(d.baseInfo,other);
  }});
  assert.deepEqual(capture.evidence.peers.map(p=>[p.id,p.all_products]),[['P2',true]]);
  assert.equal(calls.some(id=>['P3','P4','P5'].includes(id)),false);
});

test('审核中可作目标和同期活动，不依赖 runningState，采集跨秒仍沿用开始时刻',async()=>{
  let clock=Date.parse('2028-06-05T15:59:59.500Z');
  const {capture,calls}=await run({now:()=>clock,change:(id,d,n)=>{
    if(id==='list'){
      Object.assign(d[0],{status:1,finalStatus:20});
      Object.assign(d[1],{status:20,finalStatus:20});
      Object.assign(d[2],{status:2,finalStatus:6});
      d[3].finalStatus=1;
      for(const row of d)row.runningState=n===1?undefined:true;
      clock=Date.parse('2028-06-05T16:00:01.500Z');
    } else if (id==='P1') d.baseInfo.status=1;
    else if (id==='P2') d.baseInfo.status=20;
  }});
  assert.equal(capture.evidence.checked_at,'2028-06-05 23:59:59');
  assert.equal(capture.evidence.elapsed_ms,2000);
  assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2','P3']);
  assert.equal(calls.includes('P4'),false);
});

test('过期、终止、待审核和状态不明的对照只保留清单，时间与状态不一致不取详情',async()=>{
  for(const change of [
    {endTime:'2028-06-02 23:59:59 +0800'}, {beginTime:'2028-06-03 00:00:01 +0800'},
    {status:4}, {status:0,finalStatus:20}, {status:3,finalStatus:20}, {status:undefined,finalStatus:20},
    ...[0,1,2,3,4,9,10,20,21,99].map(finalStatus=>({finalStatus}))
  ]){
    const {capture,calls}=await run({now:()=>Date.parse('2028-06-02T16:00:00Z'),change:(id,d)=>{
      if(id==='list')Object.assign(d[1],change);
    }});
    assert.deepEqual(capture.evidence.peers,[]);
    assert.equal(calls.includes('P2'),false);
    assert.equal(capture.evidence.scan.length,5);
    const row=capture.evidence.scan[1];
    assert.equal(row.id,'P2');
    assert.equal(row.status,'status' in change ? change.status ?? null : 2);
    assert.equal(row.final_status,change.finalStatus ?? 6);
  }
});

test('目标过期、终止或状态与时间不符时在列表阶段停止',async()=>{
  for(const change of [{status:4},{finalStatus:9},{finalStatus:10},{finalStatus:21},{finalStatus:2},{finalStatus:99},
    {beginTime:'2028-06-01 00:00:01 +0800'},
    {beginTime:'2028-05-30 00:00:00 +0800',endTime:'2028-05-31 23:59:59 +0800'}]){
    await assert.rejects(run({change:(id,d)=>{
      assert.equal(id,'list');
      Object.assign(d[0],change);
    }}),/审核中、待生效或生效中/);
  }
});

test('规则未知、含控制符、部分阶梯不完整或全文超限时不传 offer，不能从标签猜测',async()=>{
  for(const edit of [
    rs=>{rs[0].conditions[0].value='2\n';}, rs=>{rs[0].rewards[0].value='7.5折';},
    rs=>{rs[0].conditions[0].unit=4;}, rs=>{rs[0].rewards[0].key=1;},
    rs=>{rs[0].rewards.push({});}, rs=>{rs.push({});}, rs=>{rs.push(...Array(20).fill(rs[0]));}
  ]){
    const {capture}=await run({change:(id,d)=>{
      if(id==='P1'||id==='P2'){
        d.baseInfo.displayTag='满 2 件打 7.5 折';
        d.preferentialLimit={rules:rules(2)};
        edit(d.preferentialLimit.rules);
      }
    }});
    assert.equal('offer' in capture.evidence.target,false);
    assert.equal('offer' in capture.evidence.peers[0],false);
  }
});

test('采集期间优惠力度变化不能提交',async()=>{
  for(const selected of ['P1','P2']){
    await assert.rejects(run({change:(id,d,n)=>{
      if(id!==selected)return;
      d.preferentialLimit={rules:rules(2)};
      if(n===2)d.preferentialLimit.rules[0].rewards[0].value='8';
    }}),/变化/);
  }
});

test('同期缺少规则统一待核，目标缺规则或时间不一致仍阻断',async()=>{
  await assert.rejects(run({change:(id,data)=>{
    if(id==='P2') data.baseInfo.beginTime='2028-06-01 01:00:00';
  }}),/有效期/);
  for(const change of [
    d=>{d.baseInfo.shareType='  ';},
    d=>{delete d.baseInfo.displayTag;},
    d=>{delete d.baseInfo.sharable;}
  ]) {
    await assert.rejects(run({change:(id,data)=>{if(id==='P1') change(data);}}),/排除|有效期|规则/);
    const {capture}=await run({change:(id,data)=>{if(id==='P2') change(data);}});
    assert.equal(capture.evidence.peers.length,0);
    assert.equal(capture.evidence.scan[1].id,'P2');
  }
});

test('上报超限时不截断商品，保留完整清单供中台核实缺失的同期活动',async()=>{
  const {capture}=await run({change:(id,d)=>{
    if (id==='list') d[2].status=2;
    else if (id==='P2') d.baseInfo.displayTag='测'.repeat(1400000);
  }});
  assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P3']);
  assert.equal(capture.evidence.scan.length,5);
  assert.equal(capture.total,101);
  assert.ok(Buffer.byteLength(JSON.stringify(capture))<4*1024*1024);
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

for (const brand of ['ANF','HCO']) test(brand+' 已排期的目标与同期满折按秒比较，采集同期满减，排除运费活动、运费满减和运费满折',async()=>{
  const {capture,calls}=await run({brand,now:()=>Date.parse('2028-05-31T15:59:59Z'),change:(id,d)=>{
    if(id==='list'){
      d[0].finalStatus=d[1].finalStatus=2;
      d[1].beginTime=d[0].endTime;
      d[2].status=2; d[2].finalStatus=2; d[2].promotionType=6;
      d[3].finalStatus=2; d[3].promotionType=0;
      d[4].subType='CARRIAGE_ACTIVITY';d[4].endTime=d[0].endTime;
      d.push({...d[2],bizId:'P6',promotionType:7});
    }else if(id==='P2')d.baseInfo.beginTime=d.baseInfo.endTime;
    else if(id==='P4')d.baseInfo.promotionType=0;
  }});
  assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2','P4']);
  assert.equal(capture.evidence.scan[3].kind,0);
  assert.equal(capture.evidence.scan[0].final_status,2);
  assert.equal(capture.evidence.scan[5].kind,7);
  assert.equal(calls.some(x=>['P3','P5','P6'].includes(x)),false);
});

test('运费优惠和缺少类型的目标活动在读取详情前停止',async()=>{
  for(const change of [{subType:'CARRIAGE_ACTIVITY'},{promotionType:6},{promotionType:7},{promotionType:null}]){
    await assert.rejects(run({change:(id,d)=>{
      assert.equal(id,'list');
      Object.assign(d[0],change);
    }}),/目标商品优惠类型/);
  }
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
    for (const field of ['status','finalStatus','limitAll','detailStatus']) {
      const {capture}=await run({brand,change:(id,d)=>{
        if(id==='list') {
          d[3].finalStatus=6;
          if(field in d[3]) delete d[3][field];
        }
        if(id==='P4' && field==='limitAll')delete d.baseLimit.limitAll;
        if(id==='P4' && field==='detailStatus')delete d.baseInfo.status;
      }});
      assert.deepEqual(capture.evidence.peers.map(p=>p.id),['P2']);
      const row=capture.evidence.scan.find(r=>r.id==='P4');
      assert.ok(row);
      if(field==='status')assert.equal(row.status,null);
      if(field==='finalStatus')assert.equal(row.final_status,null);
    }
    await assert.rejects(run({brand,change:(id,d)=>{if(id==='list')delete d[0].status;}}),/状态/);
  });
}
