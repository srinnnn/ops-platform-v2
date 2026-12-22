import {mock,test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {readRituals} from '../extension/rituals-reader.mjs';

const wx='wx'+'c'.repeat(16);
const sites=['https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary','https://store.weixin.qq.com/shop/goods/list'];
const fields=({captures:[a,b]})=>({
  mini_program:{captured_at:a.captured_at,rows:[[0,0,0]]},
  wechat_shop:{captured_at:b.captured_at,details:[[0,0]],before:[[0,0,0,0,0]],after:[[0,0,0,0,0]]}
});
const expected=code=>error=>error.code===code&&error.message===code;

// Execute the actual serialized page function without access to the test's
// globals. Neither realm has a network connection or any real merchant data.
const realTimeout=globalThis.setTimeout;
let gaps=[],simulated=0;
mock.method(performance,'now',()=>simulated);
mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
  if(ms<1000||ms>3000)return realTimeout(fn,ms,...args);
  gaps.push(ms);
  queueMicrotask(()=>fn(...args));
});
function fixture(options={}){
  gaps=[];
  const task={task_id:'a'.repeat(32),execution_id:'ex-1',codes:['000001'],
    standard_sha256:'b'.repeat(64),confirmation_sha256:'c'.repeat(64),
    channel_shops:{mini_program:'9911',wechat_shop:wx}};
  const pageCalls=[],actions=[];
  let checks=0,miniReads=0,shopReads=0;
  const products=Array.from({length:options.miniCount??1},(_,i)=>({id:i+1,code:'item'+i,status:3,skuIdList:[i+7]}));
  const wechat=Array.from({length:options.wechatCount??1},(_,i)=>({
    productId:3+i,title:i?'unselected':'WxName',status:5,skuIdList:{skuIds:[6,9]},
    skuList:[{skuId:6,skuSnapId:'a',price:2551},{skuId:9,skuSnapId:'b',price:838383}]
  }));
  function data(name,payload){
    const {page,skuCode}=payload;
    if(name==='ShopInformation/queryShopDetails')return {id:options.shop??9911,status:1,name:'mini'};
    if(name==='user/fetchUserInfo')return {id:options.user??11};
    if(name==='property/getGoodsList'){
      if(page===1)miniReads++;
      assert.equal(payload.listStatus,'2');
      const list=structuredClone(products.slice((page-1)*100,page*100));
      if(options.changedItem&&miniReads===2)list[0].code='swap';
      if(options.shortPage&&page===2)list.pop();
      return {paginator:{page,totalCount:products.length,totalPages:Math.ceil(products.length/100)},list};
    }
    assert.equal(name,'goods/fetchGoodsPriceList');
    assert.equal(skuCode,'000001');
    const list=[{skuId:7,skuCode,skuStatus:1,itemId:1,itemCode:'item0',itemName:'MiniName',storeSalePrice:'25.50'},
      {skuId:8,skuCode:'000002',skuStatus:1,itemId:1,itemCode:'item0',itemName:'unselected',storeSalePrice:'838383'}];
    if(options.duplicate)list[1]=list[0];
    if(options.priceChange&&miniReads===2)list[0].storeSalePrice='87.00';
    return {paginator:{page,totalCount:2,totalPages:1},list};
  }
  const models=['ShopInformation/queryShopDetails','user/fetchUserInfo','property/getGoodsList','goods/fetchGoodsPriceList']
    .map(name=>({namespace:name.split('/')[0],effects:{[name]:function*({payload},{call,select}){
      if(name==='user/fetchUserInfo'){yield select();payload={appId:'demo'};}
      yield call(input=>options.mallDenied?{status:403}:({statusCode:'100010',data:data(name,input)}),payload);
      throw Error('The application view must never be updated');
    }}}));
  const response=value=>({ok:true,status:200,json:async()=>structuredClone(value)});
  async function fetch(path,init){
    assert.equal(init.credentials,'same-origin');
    assert.equal(init.redirect,'error');
    assert.equal(init.cache,'no-store');
    if(options.limit&&(options.race||path.includes('getProductSkusPreview')))
      return {status:429,headers:{get:key=>key==='Retry-After'?options.limit:null}};
    if(options.denied)return {status:403,headers:{get:()=>options.retry}};
    if(options.loggedOut)return {status:401};
    if(path==='/shop-faas/mmecnodelogin/session/getShopSwitchList?token=&lang=zh_CN'){
      assert.equal(init.method,'GET');
      const item={appid:wx,nickname:'shop'};
      return response({code:0,list:options.multiple?[item,item]:[item]});
    }
    assert.equal(init.method,'POST');
    const body=JSON.parse(init.body);
    if(path==='/shop-faas/mmchannelstradeproductcore/cgi/goods/scanProductPreview?token=&lang=zh_CN'){
      const {pageNum:n}=body;
      if(n===1)shopReads++;
      if(n>1)assert.equal(body.nextKey,'p'+n);
      const productList=structuredClone(wechat.slice((n-1)*20,n*20));
      if(options.changedSku&&shopReads===2)productList[0].skuList[0].skuSnapId='c';
      return response({ret:0,success:true,totalNum:wechat.length,productList,nextKey:options.noCursor?'':'p'+(n+1)});
    }
    assert.equal(path,'/shop-faas/mmecnodeproductlist/cgi/goods/getProductSkusPreview?token=&lang=zh_CN');
    const skus=body.skuSnapKeys.map(({skuId,snapId})=>({
      skuKey:{skuId,skuSnapId:options.stale?'old':snapId,productKey:{productId:body.productId}},status:5,
      productSkuInfo:{skuCode:body.productId===3&&skuId===6?'000001':'000003',salePrice:skuId===6?2551:838383}
    }));
    if(options.incomplete)skus.pop();
    return response({code:0,skus});
  }
  const controller=new AbortController();
  const browser={
    permissions:{contains:async grant=>grant.permissions[0]==='scripting'&&!options.revoked},
    tabs:{query:async({url})=>sites.flatMap((site,id)=>site.startsWith(url.slice(0,-1))&&options.missing!==id?
      [{url:site,id,status:'complete'}]:[])},
    scripting:{executeScript:async({args,world,target,func})=>{
      const i=target.tabId;
      if(i){
        options.active=(options.active??0)+1;
        options.maximum=Math.max(options.maximum??0,options.active);
        options.starts??=[];
        options.starts.push(gaps.length);
        simulated+=options.latencies?.shift()??0;
      }
      assert.equal(world,i?'ISOLATED':'MAIN');
      const documentId='doc'+i;
      if(target.documentIds)assert.deepEqual(target.documentIds,[documentId]);
      else assert.deepEqual(target.frameIds,[0]);
      actions.push(args[1]);
      pageCalls.push([args[0],args[1],args[2]?.page]);
      const realm={location:{href:sites[i]},AbortSignal,args,...(i?{fetch}:{g_app:{_models:models}})};
      const result=await runInNewContext('('+func.toString()+')(...args)',realm);
      if(options.race&&args[1]==='identity'){
        if(!i)result.error=options.mallDenied?'ACCESS':'LOGIN';
        else await new Promise(resolve=>realTimeout(resolve,5));
      }
      if(options.extra&&args[1]==='products')result.data.rows[0].unrequested='unexpected';
      if(options.revokeDuringRead&&args[1]==='details')options.revoked=true;
      if(i)options.active--;
      return [{frameId:0,documentId:options.moved?'changed':documentId,result:structuredClone(result)}];
    }}
  };
  return {task,pageCalls,actions,abort:()=>controller.abort(),checks:()=>checks,
    run:()=>readRituals({browser,task,signal:controller.signal,checkpoint:async()=>{checks++;}})};
}

test('微信身份、两轮分页、逐件规格和最终复核均串行，逐次至少等待一秒',async()=>{
  const options={wechatCount:21},f=fixture(options),reader=await f.run();
  await reader.select(fields(reader.index));
  const calls=f.pageCalls.filter(([ch])=>ch==='wechat_shop');
  assert.equal(calls.filter(([,action])=>action==='details').length,21);
  assert.equal(calls.filter(([,action])=>action==='products').length,4);
  assert.equal(options.maximum,1);
  assert.deepEqual(options.starts,Array.from({length:calls.length},(_,i)=>i+1));
  assert.equal(gaps.length,calls.length);
});
test('等待时间随上一条响应耗时增加，介于一秒和三秒之间',async()=>{
  const f=fixture({latencies:[210,1380,2700,0,80]});
  const reader=await f.run();await reader.select(fields(reader.index));
  assert.deepEqual(gaps.slice(0,6),[1000,1210,2380,3000,1000,1080]);
});
test('真实耗时超出证据有效期时暂停而不自动从头重读',async t=>{
  const f=fixture(),reader=await f.run();
  const later=Date.now()+601000;
  t.mock.method(Date,'now',()=>later);
  await assert.rejects(reader.select(fields(reader.index)),expected('CAPACITY'));
});
test('微信规格限流后立即停读，保留平台指定的等待期限，不提交部分结果',async()=>{
  for(const limit of ['120',new Date(Date.now()+300000).toUTCString(),'unknown']){
    const f=fixture({wechatCount:6,limit}),before=Date.now();
    await assert.rejects(f.run(),err=>err.code==='LIMIT'&&
      (limit==='unknown'?err.retryAt===null:limit==='120'?err.retryAt>=before+120000:err.retryAt===Date.parse(limit)));
    assert.equal(f.actions.filter(a=>a==='details').length,1);
  }
});
test('另一渠道中断时保留在途微信限流和拒绝访问的等待期限',async()=>{
  for(const options of [{limit:'300',race:true},{denied:true,retry:'300'}]){
    const f=fixture(options),before=Date.now();
    await assert.rejects(f.run(),err=>err.code===(options.denied?'ACCESS':'LIMIT')&&err.retryAt>=before+300000);
    assert.equal(f.actions.filter(a=>a==='details').length,0);
  }
});
test('两站同时拒绝时保留微信等待期限和小程序原页',async()=>{
  const before=Date.now(),f=fixture({race:true,mallDenied:true,denied:true,retry:'300'});
  await assert.rejects(f.run(),err=>err.code==='ACCESS'&&err.channel==='wechat_shop'&&err.retryAt>=before+300000&&
    err.otherPage?.code==='ACCESS'&&err.otherPage.channel==='mini_program');
});
test('预估超过十分钟有效期时只读微信首屏，不反复扫全店',async()=>{
  const f=fixture({wechatCount:600});
  await assert.rejects(f.run(),expected('CAPACITY'));
  assert.equal(f.pageCalls.filter(([ch,a])=>ch==='wechat_shop'&&a==='products').length,1);
  assert.equal(f.actions.filter(a=>a==='details').length,0);
});

test('双渠道先提交无价目录，再仅按原款号和中台计划回传名称及售价',async()=>{
  const f=fixture({miniCount:101,wechatCount:21});
  const {index,select,dispose}=await f.run();
  assert.equal(index.format,'rituals-source-index-v1');
  const [a,b]=index.captures;
  assert.equal(a.after[1].rows.length,1);
  assert.equal(b.before[1].rows.length,1);
  assert.equal(b.details.length,21);
  assert.equal(f.pageCalls.filter(([,action,n])=>action==='products'&&n===2).length,4);
  const masked=JSON.stringify(index);
  assert.doesNotMatch(masked,/MiniName|WxName|25\.50|unselected|838383/);
  assert.equal(a.queries[0].pages[0].rows[0].store_sale_price,null);
  assert.equal(b.before[0].rows[0].quotes[0].list_price,null);
  assert.equal(b.details[0].rows[0].detail_price,null);
  const plan=fields(index);
  const result=await select(plan);
  const [m,w]=result.captures;
  assert.equal(result.task_id,f.task.task_id);
  assert.equal(m.queries[0].pages[0].rows[0].store_sale_price,'25.50');
  assert.equal(w.details[0].rows[0].detail_price,2551);
  assert.equal(w.after[0].rows[0].quotes[0].list_price,2551);
  assert.equal(w.before[0].rows[0].name,'WxName');
  assert.doesNotMatch(JSON.stringify(result),/838383|unselected|operator/);
  assert.equal(JSON.stringify(index),masked);
  assert.ok(f.checks()>=4);
  await assert.rejects(select(plan),expected('INVALID'));
  dispose();dispose();
});

for(const [label,options,code] of [
  ['商家页未开',{missing:1},'LOGIN'],['登录失效',{loggedOut:true},'LOGIN'],['微信拒绝访问',{denied:true},'ACCESS'],['商城拒绝访问',{mallDenied:true},'ACCESS'],
  ['错店',{shop:9912},'SHOP'],['微信多店',{multiple:true},'SHOP'],
  ['缺页',{miniCount:101,shortPage:true},'INVALID'],['游标丢失',{wechatCount:21,noCursor:true},'INVALID'],
  ['目录不变但售价已改',{priceChange:true},'INVALID'],['同量换品',{changedItem:true},'INVALID'],['同量换规格快照',{changedSku:true},'INVALID'],
  ['重复规格',{duplicate:true},'INVALID'],['缺少规格',{incomplete:true},'INVALID'],['详情过期',{stale:true},'INVALID'],
  ['未获批准的原件字段',{extra:true},'INVALID'],['读取中撤权',{revokeDuringRead:true},'PERMISSION']
])test('拒绝'+label,async()=>{
  const f=fixture(options);
  await assert.rejects(f.run(),expected(code));
  if(['LOGIN','SHOP','ACCESS'].includes(code))assert.ok(f.actions.every(a=>a==='identity'));
});

test('重复款号、缺少确认版本或多余渠道不读取任何商家资料',async()=>{
  for(const mutate of [t=>t.codes.push(t.codes[0]),t=>delete t.confirmation_sha256,t=>t.channel_shops.other='x']){
    const f=fixture();
    mutate(f.task);
    await assert.rejects(f.run(),expected('INVALID'));
    assert.equal(f.actions.length,0);
  }
});

for(const [label,change,code='INVALID'] of [
  ['计划越权',({plan})=>plan.wechat_shop.details.push([0,1])],
  ['漏掉一项',({plan})=>plan.mini_program.rows.pop()],
  ['混用旧采集',({plan})=>plan.wechat_shop.captured_at--],
  ['原文档更换',({options})=>options.moved=true,'LOGIN'],
  ['原操作人改变',({options})=>options.user=12,'SHOP'],
  ['撤权',({options})=>options.revoked=true,'PERMISSION'],
  ['原标准改变',({f})=>f.task.standard_sha256='e'.repeat(64)],
  ['中断',({f})=>f.abort(),'LOGIN'],
  ['释放后回传',({reader})=>reader.dispose()]
])test('已取目录后仍拒绝'+label,async()=>{
  const options={},f=fixture(options),reader=await f.run(),plan=fields(reader.index);
  change({options,f,reader,plan});
  await assert.rejects(reader.select(plan),expected(code));
  reader.dispose();
});

test('只读执行，不获取商家登录凭据，不操作标签或点击页面',()=>{
  for(const file of ['rituals-reader.mjs','rituals-page.mjs']){
    const text=readFileSync(new URL('../extension/'+file,import.meta.url),'utf8');
    assert.doesNotMatch(text,/localStorage|sessionStorage|document\.cookie|Authorization|Bearer |\.click\(|querySelector|tabs\.(create|update)|XMLHttpRequest|exportGoods/);
  }
});
