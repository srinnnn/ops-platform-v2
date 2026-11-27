import {describe,it,expect} from 'vitest';
import {scopeCounts} from '../frontend/src/quick-preparation';
describe('商品与核查记录分开计数',()=>{
 it('同商品多个规格及缺SKU行分别保留，不截取前100',()=>{
  const rows=Array.from({length:157},(_,i)=>({item_id:String(i%58),sku_id:i<144?String(6000000000000+i):null}));
  expect(scopeCounts(rows)).toEqual({records:157,products:58,withSku:144,missingSku:13});
 });
});
