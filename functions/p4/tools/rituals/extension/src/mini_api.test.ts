import {afterEach, describe, expect, it, vi} from 'vitest';
import {captureMiniApi} from './mini_api';
import type {Snapshot} from './protocol';

const fallback:Snapshot={channel:'mini_program',shop_id:'UNVERIFIED',product_id:'UNVERIFIED',stage:'draft',
  page_url:'https://weisas-admin.baozun.com/newframe/#/commodity/price',adapter_version:'readonly-0.2.1',
  platform_revision:null,complete:false,page_supported:false,declared_sku_count:null,skus:[],limitations:[]};
const token='Bearer '+ 'a'.repeat(60);
type Backend={itemSkus?:number[];price?:number;productStatus?:number;skuStatus?:number;itemCode?:string;pages?:number};
function mockBackend(options:Backend={}){
  const {itemSkus=[7],price=290,productStatus=3,skuStatus=1,itemCode='00981234',pages=1}=options;
  vi.stubGlobal('localStorage',{getItem:()=>btoa(JSON.stringify(token))});
  const fetch=vi.fn(async(path:string,init:RequestInit)=>{
    expect((init.headers as Record<string,string>).Authorization).toBe(token);
    if(path.includes('/store/detail'))return {ok:true,json:async()=>({statusCode:'100010',
      data:{id:118,name:'Rituals',status:1}})};
    const body=JSON.parse(String(init.body));
    if(path.includes('/item/list')){
      expect(body.listStatus).toBe('2');
      return {ok:true,json:async()=>({statusCode:'100010',data:{
        list:[{id:55,code:'00981234',status:productStatus,skuIdList:itemSkus}],
        paginator:{page:body.page,totalPages:pages,hasNextPage:body.page<pages,totalCount:1}}})};
    }
    if(path.includes('/storeprice/list'))return {ok:true,json:async()=>({statusCode:'100010',data:{
      list:[{skuCode:body.skuCode,skuId:7,itemId:55,itemCode,skuStatus,
        storeSalePrice:price,salePropertyValueList:[]}],
      paginator:{page:1,totalPages:1,hasNextPage:false,totalCount:1}}})};
    throw new Error('unexpected URL');
  });
  vi.stubGlobal('fetch',fetch);
  return fetch;
}
afterEach(()=>vi.unstubAllGlobals());

describe('read-only mini program adapter',()=>{
  it('reads a published product, verified shop, full SKU and saved sale price',async()=>{
    const fetch=mockBackend();
    const result=await captureMiniApi(['00981234'],fallback);
    expect(result).toMatchObject({shop_id:'118',product_id:'55',stage:'live',complete:true,
      page_supported:true,declared_sku_count:1,limitations:[]});
    expect(result.skus).toEqual([{sku_code:'00981234',sku_id:'7',specification:'[]',price_minor:29000}]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(fetch.mock.calls.every(([path])=>path.includes('/detail')||path.includes('/item/list')||
      path.includes('/storeprice/list'))).toBe(true);
  });
  it('does not hide another SKU or a tenfold price error',async()=>{
    mockBackend({itemSkus:[7,8],price:29});
    const result=await captureMiniApi(['00981234'],fallback);
    expect(result.skus[0].price_minor).toBe(2900);
    expect(result.complete).toBe(false);
    expect(result.declared_sku_count).toBe(2);
    expect(result.limitations).toContain('商品库SKU总数与价格行未完全对应');
  });
  it('rejects a non-published product',async()=>{
    mockBackend({productStatus:2});
    const result=await captureMiniApi(['00981234'],fallback);
    expect(result.complete).toBe(false);
    expect(result.stage).toBe('draft');
    expect(result.limitations).toContain('销售中商品库未确认此商品已上架');
  });
  it('rejects disabled SKU or mismatched item code',async()=>{
    mockBackend({skuStatus:2,itemCode:'OTHER'});
    const result=await captureMiniApi(['00981234'],fallback);
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain('存在非启用中的SKU');
    expect(result.limitations).toContain('价格行商品编码与已上架商品不一致');
  });
  it('stops on incomplete catalogue pagination',async()=>{
    mockBackend({pages:31});
    const result=await captureMiniApi(['00981234'],fallback);
    expect(result.complete).toBe(false);
    expect(result.skus).toEqual([]);
    expect(result.limitations).toContain('只读查询失败或分页／字段发生变化');
  });
  it('does not run from a marketing page',async()=>{
    const fetch=mockBackend();
    const result=await captureMiniApi(['00981234'],{...fallback,
      page_url:'https://weisas-admin.baozun.com/newframe/#/marketing/promotion'});
    expect(result.complete).toBe(false);
    expect(result.limitations).toContain('请在商品库或价格页执行只读核验');
    expect(fetch).not.toHaveBeenCalled();
  });
});
