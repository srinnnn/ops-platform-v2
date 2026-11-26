import {afterEach,describe,expect,it,vi} from 'vitest';
import {captureWechatBatch} from './wechat_api';
import {captureMiniBatch} from './mini_batch';
import type {CollectionStep} from './collection_progress';

afterEach(()=>vi.unstubAllGlobals());
function wechatBackend(problem=''){
  vi.stubGlobal('location',{origin:'https://store.weixin.qq.com',pathname:'/shop/goods/list'});
  vi.stubGlobal('document',{cookie:'biz_magic=test-magic'});
  let identity=0,scans=0;
  const products=Array.from({length:21},(_,i)=>({productId:String(i+1),title:'Gift '+i,status:5,
    skuIdList:{skuIds:[String(100+i),String(200+i)]},skuList:[{skuId:String(100+i),price:29000,skuSnapId:'v1'},{skuId:String(200+i),price:44500,skuSnapId:'v1'}]}));
  const fetch=vi.fn(async(path:string,init:RequestInit)=>{
    expect(init.credentials).toBe('same-origin');
    if(path.includes('getShopSwitchList')){
      identity++;
      return {ok:true,json:async()=>({code:0,list:problem==='multiple shops'?[{appid:'wxe415b8c60221e761',nickname:'Rituals'},{appid:'wx'+ 'a'.repeat(16),nickname:'Other'}]:
        [{appid:problem==='shop switch'&&identity>1?'wx'+ 'a'.repeat(16):'wxe415b8c60221e761',nickname:'Rituals'}]})};
    }
    const body=JSON.parse(String(init.body));
    if(path.includes('scanProductPreview')){
      if(body.pageNum===1)scans++;
      expect(body.status).toEqual([-1]);
      const page=JSON.parse(JSON.stringify(products.slice((body.pageNum-1)*20,body.pageNum*20)));
      if(problem==='catalogue revision'&&scans>1&&body.pageNum===1)page[0].skuList[0].skuSnapId='new-version';
      return {ok:true,json:async()=>({ret:0,success:true,totalNum:problem==='changed total'&&body.pageNum===2?22:21,
        productList:page,nextKey:problem==='missing cursor'?'':String(body.pageNum)})};
    }
    if(path.includes('getProductSkusPreview')){
      const p=products[Number(body.productId)-1];
      let skus=p.skuList.map((s,i)=>({skuKey:{skuId:s.skuId,productKey:{productId:p.productId},skuSnapId:'v1'},status:5,
        productSkuInfo:{skuCode:i?'1122511':'1122506',salePrice:i?44500:29000}}));
      if(problem==='missing sku')skus=skus.slice(1);
      if(problem==='revision')skus[0].skuKey.skuSnapId='v2';
      if(problem==='wrong product')skus[0].skuKey.productKey.productId='wrong';
      if(problem==='duplicate sku')skus[1]=skus[0];
      if(problem==='wrong price')skus[0].productSkuInfo.salePrice=2900;
      if(problem==='offline')throw new TypeError('Failed to fetch');
      return {ok:true,json:async()=>({code:0,skus})};
    }
    throw new Error('unexpected endpoint');
  });vi.stubGlobal('fetch',fetch);return fetch;
}

describe('wechat catalogue read-only adapter',()=>{
  it('walks all pages and every SKU, preserving every matching link',async()=>{
    const fetch=wechatBackend();
    const steps:CollectionStep[]=[];
    const result=await captureWechatBatch(['1122506','1122511'],step=>steps.push(step));
    expect(result).toMatchObject({complete:true,shop_id:'wxe415b8c60221e761',product_count:21,errors:[]});
    expect(result.items).toHaveLength(42);
    expect(result.items.every(i=>i.live&&i.verified)).toBe(true);
    expect(fetch.mock.calls.every(([url])=>/getShopSwitchList|scanProductPreview|getProductSkusPreview/.test(url))).toBe(true);
    expect(JSON.stringify(result)).not.toContain('test-magic');
    expect(steps.filter(s=>s.phase==='catalogue')).toContainEqual({phase:'catalogue',completed:2,total:2,unit:'page'});
    expect(steps.filter(s=>s.phase==='details').map(s=>s.completed)).toEqual(Array.from({length:22},(_,i)=>i));
    expect(steps.at(-1)).toEqual({phase:'recheck',completed:2,total:2,unit:'page'});
  });
  it.each(['multiple shops','shop switch','changed total','missing cursor','missing sku','revision','wrong product','duplicate sku','offline','catalogue revision'])(
    'does not certify an incomplete catalogue: %s',async problem=>{
      wechatBackend(problem);const result=await captureWechatBatch(['1122506']);
      expect(result.complete).toBe(false);expect(result.errors.length).toBeGreaterThan(0);
    });
  it('preserves conflicting price evidence without marking it verified',async()=>{
    wechatBackend('wrong price');const result=await captureWechatBatch(['1122506']);
    expect(result.items[0]).toMatchObject({verified:false,price_minor:null});
  });
  it('rejects invalid scope before issuing a request',async()=>{
    const fetch=wechatBackend();expect((await captureWechatBatch(['1122506','1122506'])).complete).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

function miniBackend(problem=''){
  vi.stubGlobal('location',{origin:'https://weisas-admin.baozun.com',pathname:'/newframe/',hash:'#/commodity/commoditylibrary'});
  const token='Bearer '+'a'.repeat(60);
  vi.stubGlobal('localStorage',{getItem:()=>btoa(JSON.stringify(token))});
  let identity=0,scans=0;
  const fetch=vi.fn(async(path:string,init:RequestInit)=>{
    expect((init.headers as Record<string,string>).Authorization).toBe(token);
    if(path.includes('/store/detail')){identity++;return {ok:true,json:async()=>({statusCode:'100010',data:{id:problem==='shop switch'&&identity>1?119:118,name:'Rituals',status:1}})};}
    const body=JSON.parse(String(init.body));
    const product=path.includes('/item/list');
    if(product)scans++;
    const list:Record<string,unknown>[]=product?[{id:55,code:'product-code',name:'Gift',status:3,skuIdList:problem==='catalogue change'&&scans>1?[7,8,10]:[7,8]}]:[
      {itemId:55,itemCode:'product-code',skuId:7,skuCode:body.skuCode,skuStatus:1,storeSalePrice:problem==='bad decimal'?'2.901':'290.00'},
      {itemId:56,itemCode:'other-code',skuId:9,skuCode:body.skuCode,skuStatus:1,storeSalePrice:'29.00'}];
    if(problem==='offline')throw new Error('network unavailable');
    if(problem==='duplicate'&&!product)list.push(list[0]);
    return {ok:true,json:async()=>({statusCode:'100010',data:{list,paginator:{page:body.page,totalPages:problem==='pagination'?2:1,totalCount:list.length}}})};
  });vi.stubGlobal('fetch',fetch);return fetch;
}
describe('mini catalogue adapter',()=>{
  it('keeps published and non-published matches distinct',async()=>{
    const steps:CollectionStep[]=[];
    const fetch=miniBackend();const result=await captureMiniBatch(['1122506'],step=>steps.push(step));
    expect(result.complete).toBe(true);
    expect(result.items[0]).toMatchObject({live:true,verified:true,price_minor:29000});
    expect(result.items[1]).toMatchObject({live:false,price_minor:2900});
    expect(fetch.mock.calls.every(([p])=>/store\/detail|item\/list|storeprice\/list/.test(p))).toBe(true);
    expect(steps).toContainEqual({phase:'details',completed:1,total:1,unit:'code'});
    expect(steps.at(-1)?.phase).toBe('recheck');
  });
  it.each(['shop switch','offline','duplicate','pagination','catalogue change'])('rejects %s',async problem=>{
    miniBackend(problem);const result=await captureMiniBatch(['1122506']);
    expect(result.complete).toBe(false);expect(result.errors.length).toBeGreaterThan(0);
  });
  it('rejects ambiguous decimal precision without rounding',async()=>{
    miniBackend('bad decimal');const result=await captureMiniBatch(['1122506']);
    expect(result.items[0]).toMatchObject({price_minor:null,verified:false});
  });
});
