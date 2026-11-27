import {beforeAll,describe,expect,it,vi} from 'vitest';

let readPrice:any;
let parseCoupon:any;
let couponAccessCheck:any;
let waitReady:any;
let handle:any;
let enumerateCouponQueries:any;
let openPriceTab:any;
let sellerAccessCheck:any;
let runAutomatic:any;
let loginUrl:any;
beforeAll(async()=>{
  (globalThis as any).chrome={runtime:{onMessage:{addListener:vi.fn()},onInstalled:{addListener:vi.fn()},onStartup:{addListener:vi.fn()}},alarms:{onAlarm:{addListener:vi.fn()}}};
  ({readPrice,parseCoupon,couponAccessCheck,waitReady,handle,enumerateCouponQueries,openPriceTab,sellerAccessCheck,runAutomatic,loginUrl}=await import('../extension/src/worker'));
});

it.each(['https://loginmyseller.taobao.com/?from=taobaoindex&redirect_url=https%3A%2F%2Fqn.taobao.com',
 'https://havanalogin.taobao.com/mini_login.htm?appName=taobao&appEntrance=qianniu_pc_web'])('真实千牛登录地址立即进入等待：%s',async url=>{
 const old=(globalThis as any).chrome;
 try{
  const execute=vi.fn();(globalThis as any).chrome={tabs:{get:vi.fn().mockResolvedValue({id:333,url})},scripting:{executeScript:execute}};
  expect(loginUrl(url)).toBe(true);await expect(waitReady(333,'coupon')).rejects.toThrow('LOGIN_REQUIRED:333');
  expect(execute).not.toHaveBeenCalled();
 }finally{(globalThis as any).chrome=old;}
});

describe('页面采集不假通过',()=>{
  const entry={item_id:'885297524864',sku_id:'5724392456315'};
  const plan={shop_name:'碧柔官方旗舰店',buyer_scene:'固定测试账号、非会员',price_label:'店铺优惠后',entries:[],modules:[]};
  const snapshot={url:'https://detail.tmall.com/item.htm?id=885297524864&skuId=5724392456315',title:'碧柔水膜鎏光',
    text:'碧柔官方旗舰店 今晚 8点开卖 店铺优惠后 ￥159.6',
    candidates:[{near:'店铺优惠后￥159.6',text:'159.6'}],selected:[{text:'140ml 2瓶',sku:''}],
    inputs:[{value:'1',placeholder:'',className:'countValue--N1HIJiVk'}],
    model:{sellerName:'碧柔官方旗舰店',selectedPaths:[{pid:'147956252',selected:[{vid:'45795',name:'140ml 2瓶'}]}],
      skuMap:[{skuId:'5724392456315',propPath:'147956252:45795'}]}};
  it('预热文案与未确认账号阻止完整采集',()=>{
    const r=readPrice(snapshot,entry,plan,true);
    expect(r.complete).toBe(false);
    expect(r.error).toContain('预热');
    expect(readPrice({...snapshot,text:'碧柔官方旗舰店 店铺优惠后 ￥159.6'},entry,plan,false).complete).toBe(false);
  });
  it('页面已选SKU与URL一致、价格唯一且场景确认才完整',()=>{
    const stable={...snapshot,text:'碧柔官方旗舰店 店铺优惠后 ￥159.6'};
    expect(readPrice(stable,entry,plan,true)).toMatchObject({complete:true,data:{price:'159.6',sku_selected:true,quantity:1}});
    const actualPage={...stable,candidates:[
      {text:'店铺优惠后￥159.6优惠前￥218',near:'今晚 8点开卖店铺优惠后￥159.6优惠前￥218'},
      {text:'优惠前￥218',near:'店铺优惠后￥159.6优惠前￥218'},
    ]};
    expect(readPrice(actualPage,entry,plan,true)).toMatchObject({complete:true,data:{price:'159.6'}});
    expect(readPrice({...stable,selected:[{text:'140ml 2瓶90%人选择',vid:'45795',name:'140ml 2瓶'}]},entry,plan,true).complete).toBe(true);
    expect(readPrice({...stable,selected:[{text:'140ml 2瓶90%人选择',vid:'75371612',name:'140ml 2瓶'}]},entry,plan,true).complete).toBe(false);
    expect(readPrice({...stable,model:{...stable.model,skuMap:[{skuId:'5724392456314',propPath:'147956252:45795'}]}},entry,plan,true).complete).toBe(false);
  });
  it('券行缺字段不被当作完整分页数据',()=>{
    const row=['','水膜鎏光*1 券ID 150294357969','全网自动推广 商品券','满109减29','已领 总数 4341 5000','领取中',
      '领 2026-10-13 00:00:00 ~ 2026-10-20 19:59:59 用 2026-10-13 00:00:00 ~ 2026-10-20 19:59:59'];
    expect(parseCoupon(row)).toMatchObject({coupon_id:'150294357969',threshold:'109',amount:'29',claimed:4341,total:5000});
    expect(()=>parseCoupon([...row.slice(0,6),'时间未知'])).toThrow('字段不完整');
  });
  it('商家查询明确拒绝买家账号，不沿用页面缓存',async()=>{
    const original=globalThis.fetch;
    const query=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:false,msgCode:'NOT_SELLER',msgInfo:'仅商家可用'})});
    globalThis.fetch=query as any;
    try{
      await expect(couponAccessCheck('885297524864')).rejects.toThrow('NOT_SELLER');
      const [url,init]=query.mock.calls[0];
      expect(url).toBe('https://shell.mkt.taobao.com/coupon/getActivities');
      expect(JSON.parse(init.body)).toMatchObject({itemIds:['885297524864'],curPage:1,pageSize:10});
      expect(Object.keys(init.headers)).toEqual(['Content-Type']);
    }finally{globalThis.fetch=original;}
  });
  it('实际查询控件已可用时不被未完成的资源加载状态阻塞',async()=>{
    Object.assign((globalThis as any).chrome,{tabs:{get:vi.fn().mockResolvedValue({status:'loading'})},scripting:{executeScript:vi.fn().mockResolvedValue([{result:true}])}});
    await expect(waitReady(12,'coupon')).resolves.toBeUndefined();
    (globalThis as any).chrome.tabs.get.mockRejectedValue(Error('tab closed'));
    await expect(waitReady(12,'coupon')).rejects.toThrow('tab closed');
  });
  it('保存的令牌失效时不再显示已配对，保留重新连接入口',async()=>{
    const original=globalThis.fetch;
    const remove=vi.fn(),clear=vi.fn();
    Object.assign((globalThis as any).chrome,{storage:{local:{get:vi.fn().mockResolvedValue({token:'stale-token',installationId:'test-installation',scope:'combined'}),remove}},alarms:{clear}});
    globalThis.fetch=vi.fn().mockResolvedValue({ok:false,status:401,json:async()=>({detail:'需要已配对扩展'})}) as any;
    try{
      const status=await handle({kind:'status'});
      expect(status.paired).toBe(false);expect(status.message).toContain('失效');
      expect(remove).toHaveBeenCalledWith(['token','scope']);expect(clear).toHaveBeenCalledWith('heartbeat');
    }finally{globalThis.fetch=original;}
  });
  it('已配对角色以本地程序实际返回为准',async()=>{
    const original=globalThis.fetch;
    Object.assign((globalThis as any).chrome,{storage:{local:{get:vi.fn().mockResolvedValue({token:'paired-token',installationId:'test-installation',scope:'combined'})}}});
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({paired:true,scope:'buyer'})}) as any;
    try{expect(await handle({kind:'status'})).toMatchObject({paired:true,scope:'buyer'});}finally{globalThis.fetch=original;}
  });
});

describe('当前商品只读查询与分页证明',()=>{
  it('存在相对有效期券时仍能证明卖家权限，但不伪造券玩法支持',async()=>{
    const original=globalThis.fetch;
    const dto={feature:{activityId:'130241745853',toolId:'86244001',participateRange:'1',calculateLevel:'2'},templateCode:130241745853,couponType:1,subType:0,effectiveTimeMode:'ACCURATE_TO_DAY',timeMode:'2'};
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:true,model:{dataList:[dto],curPage:1,pageSize:10,totalCount:1,totalPage:1,hasNextPage:false}})}) as any;
    try{
      expect(await sellerAccessCheck('1011665313545')).toMatchObject({success:true,query:{body:{itemIds:['1011665313545']}}});
      await expect(couponAccessCheck('1011665313545')).rejects.toThrow('相对有效期');
      expect(await couponAccessCheck('1011665313545',1,true)).toMatchObject({collector_error:expect.stringContaining('相对有效期')});
    }finally{globalThis.fetch=original;}
  });
  it('专用标签导航被拒绝时只新开一次采集标签，不操作普通用户标签',async()=>{
    const create=vi.fn().mockResolvedValue({id:456});const update=vi.fn().mockRejectedValue(Error('Navigation rejected.'));
    Object.assign((globalThis as any).chrome,{tabs:{get:vi.fn().mockResolvedValue({id:123,url:'https://detail.tmall.com/item.htm?id=885297524864'}),update,create},storage:{local:{get:vi.fn().mockResolvedValue({autoPriceTab:123}),set:vi.fn()}}});
    expect(await openPriceTab('https://detail.tmall.com/item.htm?id=885297524864&skuId=5724392456315')).toBe(456);
    expect(create).toHaveBeenCalledTimes(1);expect(update).toHaveBeenCalledTimes(1);
  });
  it('成功响应只保留允许字段，查询回执不保存券令牌',async()=>{
    const original=globalThis.fetch;
    const at=Date.now();
    const dto={feature:{activityId:'123456',toolId:'86244001',participateRange:'1',calculateLevel:'2'},templateCode:'123456',couponType:1,subType:0,effectiveTimeMode:'FIXED_START_END_TIME',timeMode:'0',totalCount:1000,applyCount:10,statusDesc:{label:'进行中',value:'APPLING'},amountYuan:'12',startFeeYuan:'109',spreadStartTime:at,spreadEndTime:at+600000,startTime:at,endTime:at+600000,couponToken:'must-not-retain'};
    globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:true,model:{dataList:[dto],curPage:1,pageSize:10,totalCount:1,totalPage:1,hasNextPage:false}})}) as any;
    try{const r=await couponAccessCheck('885297524864');expect(r.coupons).toHaveLength(1);expect(JSON.stringify(r)).not.toContain('must-not-retain');expect(r.normalized_fields_sha256).toMatch(/^[0-9a-f]{64}$/);expect(r.query.body.itemIds).toEqual(['885297524864']);}finally{globalThis.fetch=original;}
  });
  it('重复券与分页期间总数变化不能提交完整证据',async()=>{
    const make=(page:number,total:number,id:string)=>({query:{endpoint:'https://shell.mkt.taobao.com/coupon/getActivities',method:'POST',body:{tagList:null,itemIds:['885297524864'],curPage:page,pageSize:10}},page,total,total_pages:2,has_next:page===1,received_at:new Date().toISOString(),coupons:[{coupon_id:id}],normalized_fields_sha256:'test-only'});
    await expect(enumerateCouponQueries('885297524864',async(p:number)=>make(p,2,'123456'))).rejects.toThrow('重复券');
    await expect(enumerateCouponQueries('885297524864',async(p:number)=>make(p,p===1?2:3,String(p)))).rejects.toThrow('总数变化');
  });
  it('错误商品和缺行不能被标为枚举完成',async()=>{
    const r={query:{endpoint:'https://shell.mkt.taobao.com/coupon/getActivities',method:'POST',body:{tagList:null,itemIds:['9999999999'],curPage:1,pageSize:10}},page:1,total:1,has_next:false,coupons:[]};
    await expect(enumerateCouponQueries('885297524864',async()=>r)).rejects.toThrow('商品');
    r.query.body.itemIds=['885297524864'];await expect(enumerateCouponQueries('885297524864',async()=>r)).rejects.toThrow('累计数量');
  });
});

describe('批量采集故障隔离',()=>{
  it('一个商品的券失败留缺口，其余商品继续并完成全部尝试',async()=>{
    const originalFetch=globalThis.fetch,originalChrome=(globalThis as any).chrome;
    const entries=[{id:'first',item_id:'1011665313545'},{id:'second',item_id:'885297524864'}];
    const run={id:'local-fixture-run',sequence:0,status:'RUNNING',auto_collection:'QUEUED',observations:[] as any[]};
    const plan={shop_name:'碧柔官方旗舰店',buyer_scene:'同一个卖家账号',price_label:'店铺优惠后',entries,modules:['coupon','stock']};
    const states:string[]=[];
    const tab={id:123,url:'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList'};
    (globalThis as any).chrome={storage:{local:{get:vi.fn().mockResolvedValue({token:'test-token',installationId:'seller-fixture',scope:'merchant'})}},tabs:{query:vi.fn().mockResolvedValue([tab]),get:vi.fn().mockResolvedValue(tab)},scripting:{executeScript:vi.fn(async({func,args}:any)=>{
      if(func.name==='couponPageRead')return [{result:{url:tab.url,itemId:'',shopVisible:true}}];
      if(func.name==='couponAccessCheck'){const item=args[0];return [{result:item===entries[0].item_id?{collector_error:'测试：未适配券玩法'}:{query:{endpoint:'https://shell.mkt.taobao.com/coupon/getActivities',method:'POST',body:{tagList:null,itemIds:[item],curPage:1,pageSize:10}},page:1,total:0,total_pages:0,has_next:false,received_at:new Date().toISOString(),coupons:[],normalized_fields_sha256:'fixture-only'}}];}
      return [{result:true}];
    })}};
    globalThis.fetch=vi.fn(async(url:any,init:any)=>{
      const path=String(url),body=init?.body?JSON.parse(init.body):undefined;let value:any={};
      if(path.endsWith('/collector/jobs'))value=[{run:structuredClone(run),plan}];
      if(path.endsWith('/heartbeat'))value={sequence:run.sequence};
      if(path.endsWith('/observations')){run.observations.push(body);run.sequence++;}
      if(path.endsWith('/auto-state')){run.auto_collection=body.state;states.push(body.state);}
      return {ok:true,json:async()=>value};
    }) as any;
    try{
      await runAutomatic('test-token','seller-fixture');
      expect(run.observations).toHaveLength(4);
      expect(run.observations.filter(o=>o.entry_id==='first').every(o=>!o.complete&&o.error.includes('未适配券玩法'))).toBe(true);
      expect(run.observations.filter(o=>o.entry_id==='second').every(o=>o.complete)).toBe(true);
      expect(states).toEqual(['RUNNING','COMPLETED']);
    }finally{globalThis.fetch=originalFetch;(globalThis as any).chrome=originalChrome;}
  });
});

it.each(['capture','jobs'])('business extension command %s cannot start manual collection',async kind=>{
 (globalThis as any).chrome.storage={local:{get:vi.fn(async()=>({token:'paired-token',installationId:'business-chrome',scope:'merchant'}))}};
 await expect(handle({kind,sceneConfirmed:true})).rejects.toThrow('一键开始核验');
});

it.each(['coupon','price','gift'].flatMap(module=>[{module,atQuery:false},{module,atQuery:true}]))('$module 登录中断（接口=$atQuery）保留已完成商品并续采',async ({module,atQuery})=>{
 const originalFetch=globalThis.fetch,originalChrome=(globalThis as any).chrome;
 const entries=[{id:'saved',item_id:'885297524864',sku_id:'5724392456315',quantity:1},{id:'remaining',item_id:'1011665313545',sku_id:'6177785654539',quantity:1}];
 const run:any={id:'resume-run',sequence:1,status:'RUNNING',auto_collection:'RUNNING',observations:[{entry_id:'saved',module,complete:true}]};
 const plan={shop_name:'碧柔官方旗舰店',price_source:'seller_common',entries,modules:[module],phase_start:new Date(Date.now()-1000).toISOString(),phase_end:new Date(Date.now()+60000).toISOString()};
 let loggedIn=false;const states:string[]=[],queried:string[]=[];
 const tab=()=>({id:321,url:loggedIn||atQuery?'https://qn.taobao.com/home.htm/coupon?defaultTab=itemCouponList':'https://login.taobao.com/member/login.jhtml'});
 const update=vi.fn().mockImplementation(async()=>tab());
 (globalThis as any).chrome={storage:{local:{get:vi.fn()}},action:{setBadgeText:vi.fn().mockResolvedValue(undefined)},tabs:{query:vi.fn(async()=>[tab()]),get:vi.fn(async()=>tab()),update},scripting:{executeScript:vi.fn(async({func,args}:any)=>{
   if(atQuery&&!loggedIn&&func.name===({coupon:'couponAccessCheck',price:'sellerPriceRead',gift:'giftRead'} as any)[module])return [{result:{collector_error:'LOGIN_REQUIRED'}}];
   if(func.name==='couponPageRead')return [{result:{shopVisible:true,itemId:''}}];
   if(func.name==='sellerAccessCheck')return [{result:{success:true}}];
   if(func.name==='sellerPriceRead'){queried.push(args[0]);return [{result:{payload:{skus:[{sku_id:entries[1].sku_id}]}}}];}
   if(func.name==='couponAccessCheck'){queried.push(args[0]);return [{result:{query:{endpoint:'https://shell.mkt.taobao.com/coupon/getActivities',method:'POST',body:{tagList:null,itemIds:[args[0]],curPage:1,pageSize:10}},page:1,total:0,has_next:false,coupons:[],received_at:new Date().toISOString()}}];}
   if(func.name==='giftRead')return [{result:{query:{body:{curPage:1,itemIdOrName:'',queryPageValid:true,promotionName:'shopFreeSendGiftPart'}},page:1,total:0,has_next:false,activities:[],fields_sha256:'empty'}}];
   return [{result:true}];
 })}};
 globalThis.fetch=vi.fn(async(url:any,init:any)=>{
   const path=String(url),body=init?.body?JSON.parse(init.body):undefined;let value:any={};
   if(path.endsWith('/collector/jobs'))value=[{run:structuredClone(run),plan}];
   if(path.endsWith('/heartbeat'))value={sequence:run.sequence};
   if(path.endsWith('/auto-state')){states.push(body.state);run.auto_collection=body.state;if(body.state==='WAITING_LOGIN')run.login_wait={tab_id:body.login_tab_id};else delete run.login_wait;}
   if(path.endsWith('/observations')){run.observations.push(body);run.sequence++;}
   if(path.endsWith('/gift-exports')){queried.push(entries[1].item_id);run.observations.push({entry_id:'remaining',module:'gift',complete:true});}
   return {ok:true,json:async()=>value};
 }) as any;
 try{
   await runAutomatic('test-token','fixture-install');
   expect(run.observations).toHaveLength(1);expect(states).toEqual(['WAITING_LOGIN']);expect(run.login_wait.tab_id).toBe(321);
   loggedIn=true;await runAutomatic('test-token','fixture-install');
   expect(states).toEqual(['WAITING_LOGIN','RUNNING','COMPLETED']);expect(queried).toEqual([entries[1].item_id]);
   expect(run.observations).toHaveLength(2);expect(run.observations.every((o:any)=>o.complete)).toBe(true);
   expect(update.mock.calls.filter(([,options])=>options.url)).toHaveLength(0);
 }finally{globalThis.fetch=originalFetch;(globalThis as any).chrome=originalChrome;}
});

it('登录信号可跨注入边界序列化，商家权限不足不冒充掉线',async()=>{
 const original=globalThis.fetch;
 try{
  globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:false,msgCode:'NEED_LOGIN'})}) as any;
  expect(await sellerAccessCheck('885297524864',true)).toMatchObject({collector_error:expect.stringContaining('LOGIN_REQUIRED')});
  globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({success:false,msgCode:'NOT_SELLER'})}) as any;
  const r=await sellerAccessCheck('885297524864',true);expect(r.collector_error).toContain('NOT_SELLER');expect(r.collector_error).not.toContain('LOGIN_REQUIRED');
 }finally{globalThis.fetch=original;}
});
