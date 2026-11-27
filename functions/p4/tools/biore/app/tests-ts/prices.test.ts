import {describe,it,expect,vi} from 'vitest';
import {sellerPriceRead,collectSellerPrice} from '../extension/src/prices';
const item='885297524864';
function dto(){return {success:true,csrf:'private-token',model:{itemId:item,canShow:true,skuPresent:true,quantity:0,sellerId:'private-account',promotionSkuInfos:[{skuId:'5724392456314',skuTitle:'SKU',skuOriginPrice:'198',actPrice:'109',currentCommonPredictPrice:'79.80',currentPromotionDiscountDetails:[{title:'商品券',discountName:'itemCoupon',desc:'满109减29.2',discountYuan:'29.20',active:true,addition:false,token:'private-token'}],extCurrentPromotionDiscountDetails:[]}]}};}
describe('seller common read whitelist',()=>{
 it('one transient query failure retries once with a fresh read',async()=>{const query=vi.fn().mockResolvedValueOnce({collector_error:'暂时失败'}).mockResolvedValueOnce({payload:{fresh:true}});const wait=vi.fn();expect(await collectSellerPrice(query,wait)).toEqual({payload:{fresh:true}});expect(query).toHaveBeenCalledTimes(2);expect(wait).toHaveBeenCalledWith(1000);});
 it('two failures remain a gap and a valid first read is never repeated',async()=>{const failed=vi.fn().mockResolvedValue({collector_error:'失败'}),good=vi.fn().mockResolvedValue({payload:{fresh:true}});expect(await collectSellerPrice(failed,vi.fn())).toHaveProperty('collector_error');expect(failed).toHaveBeenCalledTimes(2);await collectSellerPrice(good,vi.fn());expect(good).toHaveBeenCalledTimes(1);});
 it('uses only observed GET, keeps activity base and drops private DTO/quantity fields',async()=>{
  const original=globalThis.fetch;const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>dto()});globalThis.fetch=fetcher;
  try{const r=await sellerPriceRead(item);expect(r.collector_error).toBeUndefined();expect(r.payload.skus[0]).toMatchObject({origin_price:'198',activity_price:'109',price:'79.80'});expect(r.fields_sha256).toMatch(/^[a-f0-9]{64}$/);expect(JSON.stringify(r)).not.toMatch(/private|quantity|sellerId/);expect(fetcher.mock.calls[0][0]).toBe('https://shell.mkt.taobao.com/oneclick/getSkuList?itemId='+item);expect(fetcher.mock.calls[0][1].method).toBeUndefined();}
  finally{globalThis.fetch=original;}
 });
 it('wrong item, unavailable scope, missing amounts and duplicate SKUs fail closed',async()=>{
  const original=globalThis.fetch;
  try{for(const fault of ['item','scope','amount','duplicate']){const d=dto();if(fault==='item')d.model.itemId='99999999999';if(fault==='scope')d.model.canShow=false;if(fault==='amount')d.model.promotionSkuInfos[0].currentCommonPredictPrice='';if(fault==='duplicate')d.model.promotionSkuInfos.push(d.model.promotionSkuInfos[0]);globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>d});expect(await sellerPriceRead(item)).toHaveProperty('collector_error');}}
  finally{globalThis.fetch=original;}
 });
 it('invalid identifier never requests backend',async()=>{const original=globalThis.fetch;const f=vi.fn();globalThis.fetch=f;try{expect(await sellerPriceRead('x&delete=1')).toHaveProperty('collector_error');expect(f).not.toHaveBeenCalled();}finally{globalThis.fetch=original;}});
});
