import {mock,test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {readFileSync} from 'node:fs';
import {readRituals} from '../extension/rituals-reader.mjs';
import {ritualsPage} from '../extension/rituals-page.mjs';

const wx='wx'+'c'.repeat(16);
const sites=['https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary','https://store.weixin.qq.com/shop/goods/list'];
const fields=({captures:[a,b]})=>({
  mini_program:{captured_at:a.captured_at,rows:[[0,0,0]]},
  wechat_shop:{captured_at:b.captured_at,details:b.details.map((_,i)=>[i,0]),
    before:b.details.map((_,i)=>[Math.floor(i/20),i%20,0,i,0]),after:b.details.map((_,i)=>[Math.floor(i/20),i%20,0,i,0])}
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
    productId:3+i,title:'WxName'+i,status:5,skuIdList:{skuIds:[6,9]},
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
    if(skuCode!=='000001')return {paginator:{page,totalCount:0,totalPages:0},list:[]};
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
    if(options.refused&&path.includes(options.refused))
      return {...response({code:1,ret:1,success:false}),ok:!options.down,status:options.down?503:200,headers:{get:()=>options.retry}};
    if(path.startsWith('/shop-faas/mmchannelstradeproductcore/cgi/goods/searchProduct?')){
      assert.equal(init.method,'GET');
      assert.equal(init.body,undefined);
      const query=new URL(path,sites[1]).searchParams;
      const n=Number(query.get('pageNum')),codes=query.get('spuCode');
      assert.deepEqual(Object.fromEntries(query),{token:'',lang:'zh_CN',pageSize:'20','productStatus[]':'-1',
        productSource:'[1,16,32]',searchSource:'1',useNew:'true',fromProductManager:'1',channelType:'1',
        needRestrictedInfo:'true',pageNum:String(n),'status[]':'-1',spuCode:codes});
      (options.searches??=[]).push([codes,n]);
      if(options.denySearch)return {status:403};
      if(options.waitSearch)return {...response({ret:0,success:true,totalNum:0,productList:[]}),headers:{get:()=>'120'}};
      if(n===1)shopReads++;
      const result=options.filter?options.filter(wechat,codes,shopReads):wechat;
      const productList=structuredClone(result.slice((n-1)*20,n*20));
      if(options.changedSku&&shopReads===2)productList[0].skuList[0].skuSnapId='c';
      if(options.wxShort&&n===2)productList.pop();
      if(options.wxDuplicate&&n===2)productList[0]=wechat[0];
      if(options.wxChangedPrice&&shopReads===2)productList[0].skuList[0].price++;
      return response({ret:0,success:true,totalNum:result.length+(options.wxTotal&&n===2?1:0),productList});
    }
    assert.equal(init.method,'POST');
    const body=JSON.parse(init.body);
    assert.equal(path,'/shop-faas/mmecnodeproductlist/cgi/goods/getProductSkusPreview?token=&lang=zh_CN');
    const skus=body.skuSnapKeys.map(({skuId,snapId})=>({
      skuKey:{skuId,skuSnapId:options.stale?'old':snapId,productKey:{productId:body.productId}},status:5,
      productSkuInfo:{skuCode:options.codeFor?options.codeFor(body.productId,skuId):skuId===6?'000001':'000003',salePrice:skuId===6?2551:838383}
    }));
    if(options.incomplete)skus.pop();
    return response({code:0,skus});
  }
  const controller=new AbortController();
  const accounts=new Map(),listeners=new Set(),navigation=new Set(),opened=[],closed=[],accountReads=[];
  const browser={
    permissions:{contains:async grant=>grant.permissions[0]==='scripting'&&!options.revoked},
    tabs:{query:async({url})=>sites.flatMap((site,id)=>site.startsWith(url.slice(0,-1))&&options.missing!==id?
      [{url:site,id,status:'complete',windowId:12,incognito:false}]:[]),
      onUpdated:{addListener:l=>navigation.add(l),removeListener:l=>navigation.delete(l)},
      onActivated:{addListener:l=>listeners.add(l),removeListener:l=>listeners.delete(l)},
      async create(input){
        assert.deepEqual(input,{windowId:12,active:false,url:'https://store.weixin.qq.com/shop/setting/home'});
        assert.equal(accounts.size,0);
        const tab={...input,id:10+opened.length,incognito:false,status:'complete'};
        opened.push(tab.id);
        accounts.set(tab.id,tab);
        return tab;
      },
      async get(id){
        if(id===1)return {id,windowId:options.productWindow??12,incognito:false,status:'complete',url:sites[id]};
        const tab=accounts.get(id);
        assert.ok(tab);
        if(options.navigate)for(const notify of navigation)notify(id,{status:'loading'});
        if(options.takeover)for(const notify of listeners)notify({tabId:id});
        return {...tab,...options.accountTab};
      },
      async remove(id){
        assert.ok(accounts.has(id));
        accounts.delete(id);
        closed.push(id);
      }
    },
    scripting:{executeScript:async({args,world,target,func})=>{
      const i=target.tabId;
      if(accounts.has(i)){
        assert.equal(world,'ISOLATED');
        assert.equal(func.name,'readAccountPage');
        const documentId='account'+i;
        if(target.documentIds)assert.deepEqual(target.documentIds,[documentId]);
        else assert.deepEqual(target.frameIds,[0]);
        accountReads.push(i);
        if(options.reloadDuringFinal)for(const notify of navigation)notify(1,{status:'loading'});
        const item={id:i===10?options.firstId??wx:options.lastId??wx,name:options.accountName??'shop'};
        let result={data:{shop:options.multiple?[item,item]:[item]}};
        if(options.loggedOut)result={error:'LOGIN'};
        if(options.denied)result={error:'ACCESS',retryAt:options.retry?Date.now()+300000:null};
        if(options.limit&&options.race)result={error:'LIMIT',retryAt:Date.now()+300000};
        if(options.race)await new Promise(resolve=>realTimeout(resolve,10));
        if(options.accountError&&i>10)result={error:options.accountError};
        return [{frameId:0,documentId:options.replaced?'replaced':documentId,result}];
      }
      if(i===1&&!args){
        assert.equal(world,'ISOLATED');
        assert.deepEqual(target.documentIds,['doc1']);
        const result=runInNewContext('('+func.toString()+')()',{location:{href:sites[1]}});
        return [{frameId:0,documentId:options.productReload?'new':'doc1',result}];
      }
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
      const realm={location:{href:sites[i]},AbortSignal,args,...(i?{fetch,URLSearchParams}:{g_app:{_models:models}})};
      const interrupted=i===1&&args[1]===options.stopAt;
      if(interrupted)realm.fetch=options.reply;
      const result=await runInNewContext('('+func.toString()+')(...args)',realm);
      if(interrupted)options.pageReply=structuredClone(result);
      if(options.race&&args[1]==='identity'){
        if(!i){
          await new Promise(resolve=>realTimeout(resolve,5));
          result.error=options.mallDenied?'ACCESS':'LOGIN';
        }
      }
      if(options.extra&&args[1]==='products')result.data.rows[0].unrequested='unexpected';
      if(options.takenDuringSearch&&i===1&&args[1]==='products')options.takeover=true;
      if(options.revokeDuringRead&&args[1]==='details')options.revoked=true;
      if(i)options.active--;
      return [{frameId:0,documentId:options.moved?'changed':documentId,result:structuredClone(result)}];
    }}
  };
  return {task,pageCalls,actions,opened,closed,accountReads,listeners,navigation,abort:()=>controller.abort(),checks:()=>checks,
    run:()=>readRituals({browser,task,signal:controller.signal,checkpoint:async()=>{checks++;}})};
}

for(const flag of ['reloadDuringFinal','productReload'])test('最后一次身份核验时原商品页重载须暂停 '+flag,async()=>{
  const options={},f=fixture(options),reader=await f.run();
  options[flag]=true;
  await assert.rejects(reader.select(fields(reader.index)),expected('SHOP'));
  assert.deepEqual(f.opened,f.closed);
});
test('释放账号页后仍须核对原商品页，期间不再读取商家数据',async()=>{
  const options={},f=fixture(options),reader=await f.run();
  await reader.select(fields(reader.index));
  const before=f.pageCalls.length;
  await reader.confirmProduct();
  options.productReload=true;
  await assert.rejects(reader.confirmProduct(),expected('SHOP'));
  assert.equal(f.pageCalls.length,before);
  assert.deepEqual(f.opened,f.closed);
});

test('微信身份、两轮分页、逐件规格和最终复核均串行，逐次至少等待一秒',async()=>{
  const options={wechatCount:21},f=fixture(options),reader=await f.run();
  await reader.select(fields(reader.index));
  const calls=f.pageCalls.filter(([ch])=>ch==='wechat_shop');
  assert.equal(calls.filter(([,action])=>action==='details').length,21);
  assert.equal(calls.filter(([,action])=>action==='products').length,4);
  assert.equal(options.maximum,1);
  assert.deepEqual(options.searches,[['000001',1],['000001',2],['000001',1],['000001',2]]);
  assert.deepEqual(f.opened,[10,11]);
  assert.deepEqual(f.closed,f.opened);
  assert.equal(f.listeners.size,0);
  assert.deepEqual([...new Set(f.accountReads)],f.opened);
  assert.deepEqual(options.starts,Array.from({length:calls.length},(_,i)=>i+1));
  assert.equal(gaps.length,calls.length);
});
test('确认编码保留前导零，跨组复用商品，同码多链接和多规格逐一核价',async()=>{
  const options={wechatCount:3,
    filter:(rows,codes)=>codes==='000001,000005'?rows.slice(0,2):rows.slice(1),
    codeFor:(id,sku)=>sku===6?(id===5?'000004':'000001'):id===4?' 000004 ':'000003'};
  const f=fixture(options);
  f.task.codes.push('000005','000004');
  const reader=await f.run(),b=reader.index.captures[1];
  const first={page:1,total:2,ids:['3','4']},last={page:1,total:2,ids:['4','5']};
  assert.deepEqual(b.search_batches,[
    {codes:['000001','000005'],before:[first],after:[first]},
    {codes:['000004'],before:[last],after:[last]}]);
  assert.deepEqual(options.searches,[['000001,000005',1],['000004',1],['000001,000005',1],['000004',1]]);
  assert.equal(options.maximum,1);
  assert.equal(f.actions.filter(a=>a==='details').length,3);
  assert.deepEqual(b.before[0].rows.map(r=>r.id),[3,4,5]);
  const plan=fields(reader.index);
  plan.wechat_shop.details.splice(2,0,[1,1]);
  for(const key of ['before','after'])plan.wechat_shop[key].splice(2,0,[0,1,1,1,1]);
  const full=(await reader.select(plan)).captures[1];
  assert.deepEqual(full.search_batches,b.search_batches);
  assert.deepEqual(full.details.map(d=>d.rows.map(r=>r.detail_price)),[[2551,null],[2551,838383],[2551,null]]);
});

test('分组缺失、同商品跨组价格不一致、复核缩减命中均拒绝',async()=>{
  for(const options of [
    {filter:(rows,codes)=>codes==='000004'?[]:rows},
    {filter:(rows,codes)=>codes==='000004'?[]:rows,codeFor:()=> '000004'},
    {filter:(rows,codes,n)=>{if(n===2)rows[0].skuList[0].price++;return rows;}},
    {filter:(rows,codes,n)=>n===4?[]:rows},
    {filter:rows=>rows,codeFor:()=> '000001'}
  ]){
    options.codeFor??=((id,sku)=>sku===6?'000001':'000004');
    const f=fixture(options);
    f.task.codes.push('000005','000004');
    await assert.rejects(f.run(),expected('INVALID'));
  }
});

test('空搜索保留两次空页，不查询详情也不回退到全店',async()=>{
  const options={wechatCount:0},f=fixture(options),reader=await f.run();
  const packet=await reader.select(fields(reader.index));
  const empty=[{page:1,total:0,ids:[]}],wx=packet.captures[1];
  assert.deepEqual(wx.search_batches,[{codes:['000001'],before:empty,after:empty}]);
  assert.deepEqual(wx.before,[{page:1,total:0,rows:[]}]);
  assert.deepEqual(wx.details,[]);
  assert.deepEqual(options.searches,[['000001',1],['000001',1]]);
  assert.equal(f.actions.includes('details'),false);
});

test('商家搜索拒绝后不换接口、不取规格、不再翻页',async()=>{
  const options={denySearch:true},f=fixture(options);
  await assert.rejects(f.run(),expected('ACCESS'));
  assert.deepEqual(options.searches,[['000001',1]]);
  assert.deepEqual(f.pageCalls.filter(([ch])=>ch==='wechat_shop').map(([,a])=>a),['identity','products']);
});

for(const down of [false,true])test('商家业务拒绝或暂不可用时保留等待期限 HTTP '+(down?503:200),async()=>{
  for(const refused of ['searchProduct','getProductSkusPreview']){
    const options={refused,down,retry:'300'},f=fixture(options),start=Date.now();
    await assert.rejects(f.run(),e=>e.code==='ACCESS'&&e.channel==='wechat_shop'&&e.retryAt>=start+300000);
    assert.equal(f.pageCalls.filter(([ch])=>ch==='wechat_shop').length,
      refused==='searchProduct'?2:3);
  }
});

test('商家即使返回成功，仍遵守更长的等待指令',async()=>{
  const options={waitSearch:true},f=fixture(options),start=Date.now();
  await assert.rejects(f.run(),e=>e.code==='LIMIT'&&e.retryAt>=start+120000);
  assert.equal(options.searches.length,1);
});

for(const stage of ['products','details']){
  const marker='private-response-text';
  const timeout=()=>{throw Object.assign(Error(marker),{name:'TimeoutError'});};
  const incomplete=stage==='products'?
    {ret:0,success:true,productList:[{productId:1,title:marker,status:5}]}:{code:0,skus:[{status:5}]};
  for(const [label,code,issue,{status=200,wait=false,fail,json}={}] of [
    ['401 带等待期限','LOGIN','AUTH',{status:401,wait:true}],
    ['401 无效等待头','LOGIN','AUTH',{status:401}],
    ['403','ACCESS','FORBIDDEN',{status:403,wait:true}],
    ['429','LIMIT','RATE',{status:429,wait:true}],
    ['503','ACCESS','SERVICE',{status:503,wait:true}],
    ['404','ACCESS','HTTP',{status:404}],
    ['非 JSON','ACCESS','FORMAT',{json:()=>{throw SyntaxError(marker);}}],
    ['缺业务状态','ACCESS','FORMAT'],
    ['业务拒绝','ACCESS','BUSINESS',{json:()=>({ret:1,code:1,message:marker}),wait:true}],
    ['断网','ACCESS','NETWORK',{fail:()=>{throw TypeError(marker);}}],
    ['请求超时','ACCESS','TIMEOUT',{fail:timeout}],
    ['读响应超时','ACCESS','TIMEOUT',{json:timeout}],
    ['读响应时断网','ACCESS','NETWORK',{json:()=>{throw TypeError(marker);},wait:true}],
    ['读响应时中断','ACCESS','NETWORK',{json:()=>{throw Object.assign(Error(marker),{name:'AbortError'});}}],
    ['缺少规格字段','INVALID',undefined,{json:()=>incomplete}]
  ])test('微信'+(stage==='products'?'商品列表':'规格详情')+'遇到'+label+'即停止，只返回分类和等待期限',async()=>{
    const deadline=new Date(Date.now()+300000).toUTCString();
    const retryAt=wait?Date.parse(deadline):null;
    let requests=0,reads=0;
    const options={stopAt:stage,wechatCount:2,reply:async()=>{
      requests++;
      if(fail)fail();
      return {status,ok:status===200,statusText:marker,headers:{get:key=>key==='Retry-After'&&wait?deadline:marker},
        json:async()=>{reads++;return json?json():{message:marker};}};
    }};
    const f=fixture(options);
    await assert.rejects(f.run(),error=>{
      assert.equal(error.message,code);
      assert.equal(error.cause,undefined);
      assert.deepEqual(JSON.parse(JSON.stringify(error)),{
        code,channel:'wechat_shop',tabId:1,documentId:'doc1',retryAt,stage,...(issue?{issue}:{})
      });
      return true;
    });
    assert.deepEqual(options.pageReply,issue?{error:code,issue,retryAt}:{error:code});
    assert.equal(requests,1);
    assert.equal(reads,!fail&&status===200?1:0);
    assert.deepEqual(f.pageCalls.filter(([ch])=>ch==='wechat_shop').map(([,a])=>a),
      stage==='products'?['identity','products']:['identity','products','details']);
    assert.deepEqual(f.closed,f.opened);
  });
}

test('读取成功后再发现缺页、变价或规格不足，仍保留原查询步骤',async()=>{
  for(const [option,stage] of [[{wechatCount:21,wxShort:true},'products'],[{wxChangedPrice:true},'products'],
    [{stale:true},'details'],[{incomplete:true},'details'],[{changedSku:true},'products']]){
    const f=fixture(option);
    await assert.rejects(f.run(),e=>e.code==='INVALID'&&e.channel==='wechat_shop'&&e.stage===stage&&!e.issue);
  }
});

test('未限定编码、重复、越界及无效页码不得发出商家请求',async()=>{
  let requests=0;
  for(const [codes,page] of [[undefined,1],[[],1],[['000001','000002','000003'],1],[['000001','000001'],1],
    [['000001,000002'],1],[['000001 '],1],[[123456],1],[['000001'],0],[['000001'],101]]){
    const realm={location:{href:sites[1]},AbortSignal,URLSearchParams,fetch:()=>{requests++;},arg:{codes,page}};
    const result=await runInNewContext('('+ritualsPage.toString()+')("wechat_shop","products",arg)',realm);
    assert.equal(result.error,'INVALID');
  }
  assert.equal(requests,0);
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
test('小程序先中断，微信随后登录过期或错店仍需保留原商品页暂停信息',async()=>{
  for(const mallDenied of [true,false])for(const loggedOut of [true,false]){
    const f=fixture({race:true,mallDenied,loggedOut,firstId:'wx'+'d'.repeat(16)});
    await assert.rejects(f.run(),e=>e.channel==='wechat_shop'&&e.tabId===1&&e.documentId==='doc1'&&
      e.code===(loggedOut?'LOGIN':'SHOP')&&(mallDenied?e.otherPage?.channel==='mini_program':!e.otherPage));
    assert.deepEqual(f.opened,[10]);
    assert.deepEqual(f.closed,[10]);
    assert.equal(f.actions.includes('products'),false);
  }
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
  assert.equal(b.identity_source,'account-shop-id-v1');
  assert.deepEqual(b.shop_before,b.shop_after);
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
  assert.equal(w.before[0].rows[0].name,'WxName0');
  assert.doesNotMatch(JSON.stringify(result),/838383|unselected|operator/);
  assert.equal(JSON.stringify(index),masked);
  assert.ok(f.checks()>=4);
  await assert.rejects(select(plan),expected('INVALID'));
  dispose();dispose();
});

for(const [label,options,code] of [
  ['商家页未开',{missing:1},'LOGIN'],['登录失效',{loggedOut:true},'LOGIN'],['微信拒绝访问',{denied:true},'ACCESS'],['商城拒绝访问',{mallDenied:true},'ACCESS'],
  ['错店',{shop:9912},'SHOP'],['微信多店',{multiple:true},'SHOP'],
  ['缺页',{miniCount:101,shortPage:true},'INVALID'],['搜索漏页',{wechatCount:21,wxShort:true},'INVALID'],
  ['搜索重复商品',{wechatCount:21,wxDuplicate:true},'INVALID'],['分页总数变化',{wechatCount:21,wxTotal:true},'INVALID'],
  ['微信同规格变价',{wxChangedPrice:true},'INVALID'],['仅模糊命中',{codeFor:()=>'0000011'},'INVALID'],
  ['目录不变但售价已改',{priceChange:true},'INVALID'],['同量换品',{changedItem:true},'INVALID'],['同量换规格快照',{changedSku:true},'INVALID'],
  ['重复规格',{duplicate:true},'INVALID'],['缺少规格',{incomplete:true},'INVALID'],['详情过期',{stale:true},'INVALID'],
  ['未获批准的原件字段',{extra:true},'INVALID'],['读取中撤权',{revokeDuringRead:true},'PERMISSION']
])test('拒绝'+label,async()=>{
  const f=fixture(options);
  await assert.rejects(f.run(),expected(code));
  if(['LOGIN','SHOP','ACCESS'].includes(code))assert.ok(f.actions.every(a=>a==='identity'));
});

test('前后两次新鲜的账号资料都须与登记一致，停读后释放本轮后台页',async()=>{
  for(const change of [{firstId:'wx'+'b'.repeat(16)},{lastId:'wx'+'b'.repeat(16)},{accountError:'ACCESS'},
    {accountError:'LOGIN'},{accountError:'LIMIT'}]){
    const f=fixture(change);
    await assert.rejects(f.run(),e=>e.code===(change.accountError??'SHOP')&&e.channel==='wechat_shop'&&e.tabId===1);
    assert.equal(f.actions.includes('details'),!change.firstId);
    assert.deepEqual(f.opened,change.firstId?[10]:[10,11]);
    assert.deepEqual(f.closed,f.opened);
    assert.equal(f.listeners.size+f.navigation.size,0);
  }
});

test('接手、固定、切走或移动过的账号页不再读取或关闭',async()=>{
  for(const options of [{takeover:true},{accountTab:{active:true}},{accountTab:{pinned:true}},
    {accountTab:{url:'https://store.weixin.qq.com/shop/goods/list'}},{accountTab:{windowId:18}},
    {productWindow:13},{takenDuringSearch:true}]){
    const f=fixture(options);
    await assert.rejects(f.run(),e=>['LOGIN','SHOP'].includes(e.code));
    assert.deepEqual(f.closed,[]);
    assert.equal(f.listeners.size+f.navigation.size,0);
    assert.equal(f.actions.includes('details'),false);
  }
});

test('确认计划时账号页身份或文档变化，不回传本轮结果',async()=>{
  for(const change of [{accountName:'changed'},{replaced:true},{takeover:true},{navigate:true}]){
    const options={},f=fixture(options),reader=await f.run();
    Object.assign(options,change);
    await assert.rejects(reader.select(fields(reader.index)),expected('SHOP'));
    assert.deepEqual(f.closed,change.takeover||change.navigate?[10]:[10,11]);
    assert.equal(f.listeners.size+f.navigation.size,0);
  }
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

test('只读执行，不获取商家登录凭据，只管理专用后台页，不模拟点击',()=>{
  for(const file of ['rituals-reader.mjs','rituals-page.mjs','rituals-account.mjs']){
    const text=readFileSync(new URL('../extension/'+file,import.meta.url),'utf8');
    assert.doesNotMatch(text,/localStorage|sessionStorage|document\.cookie|Authorization|Bearer |\.click\(|tabs\.update|XMLHttpRequest|exportGoods|scanProductPreview|getShopSwitchList/);
    if(file!=='rituals-account.mjs')assert.doesNotMatch(text,/querySelector|tabs\.create/);
    else assert.doesNotMatch(text,/fetch\(|active:true|tabs\.reload/);
  }
});
