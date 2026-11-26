import {it,expect,vi} from 'vitest';
import {mergeStandard} from '../frontend/src/standard-merge';
import {sellerPriceRead} from '../extension/src/prices';

it('a supplement cannot turn the primary coupon target into a larger coupon',()=>{
 const target={expected_coupons:[{amount:'12.00'}]};
 expect(()=>mergeStandard(target,{expected_coupons:[{amount:'29',threshold:'109'}]},'coupon')).toThrow(/冲突/);
 expect(target.expected_coupons).toEqual([{amount:'12.00'}]);
 mergeStandard(target,{expected_coupons:[{amount:'12',threshold:'0'}]},'coupon');
 expect(target.expected_coupons[0]).toMatchObject({amount:'12',threshold:'0'});
});
it('supplement gifts cannot accumulate duplicate rules or mix ID and name standards',()=>{
 const rule=[{name:'卡套',quantity:1}],target:any={expected_gift_names:rule};
 mergeStandard(target,{sku_id:'123456',expected_gift_names:rule},'gift');expect(target.expected_gift_names).toHaveLength(1);
 expect(()=>mergeStandard(target,{sku_id:'123456',expected_gifts:[]},'gift')).toThrow(/冲突/);
 expect(()=>mergeStandard(target,{sku_id:'123456',expected_gift_names:[{name:'卡套',quantity:2}]},'gift')).toThrow(/冲突/);
});
it('a missing discount composition field cannot be presented as no discounts',async()=>{
 const original=globalThis.fetch;
 try{
  const dto={success:true,model:{itemId:'885297524864',canShow:true,skuPresent:true,promotionSkuInfos:[{skuId:'5724392456314',skuTitle:'SKU',skuOriginPrice:'109',actPrice:'109',currentCommonPredictPrice:'109',extCurrentPromotionDiscountDetails:[]}]}};
  globalThis.fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>dto});
  expect(await sellerPriceRead('885297524864')).toHaveProperty('collector_error');
 }finally{globalThis.fetch=original;}
});
