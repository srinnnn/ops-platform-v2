import {describe,expect,it} from 'vitest';
import {JSDOM} from 'jsdom';
import {captureWechat} from './wechat_capture';

describe('WeChat post-listing adapter',()=>{
  it('never uses edit-form inputs as proof of a published price',()=>{
    const url='https://store.weixin.qq.com/shop/goods/entry?productId=123';
    const doc=new JSDOM('<micro-app><input placeholder="输入售卖价格" value="1"></micro-app>').window.document;
    const result=captureWechat(doc,url);
    expect(result.complete).toBe(false);
    expect(result.skus).toEqual([]);
    expect(result.product_id).toBe('UNVERIFIED');
    expect(result.limitations[0]).toContain('已上架商品');
  });
});
