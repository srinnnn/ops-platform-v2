// Injected in the current seller tab. Only this observed read endpoint is used.
// Never return raw seller DTOs, CSRF tokens, cookies or account identifiers.
export async function collectSellerPrice(query:()=>Promise<any>,wait:(ms:number)=>Promise<unknown>){
  let receipt=await query();
  if(!receipt||receipt.collector_error){await wait(1000);receipt=await query();}
  return receipt; // Two failed reads remain a gap; never reuse a previous run.
}
export async function sellerPriceRead(itemId:string):Promise<any>{
  try{
    if(!/^\d{5,30}$/.test(itemId))throw Error('价格查询商品ID无效');
    const endpoint='https://shell.mkt.taobao.com/oneclick/getSkuList';
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
    let body:any;
    try{
      const response=await fetch(endpoint+'?itemId='+encodeURIComponent(itemId),{credentials:'include',signal:controller.signal});
      if(response.status===401||/https:\/\/(?:login|passport|loginmyseller|havanalogin)\./i.test(response.url||''))throw Error('LOGIN_REQUIRED');
      if(!response.ok)throw Error('卖家价格只读查询失败：HTTP '+response.status);
      body=await response.json();
    }finally{clearTimeout(timer);}
    if(/NOT_LOGIN|NEED_LOGIN|SESSION_EXPIRED|SESSION_TIMEOUT|请先登录|未登录/i.test(String(body.msgCode||'')+' '+String(body.msgInfo||'')))throw Error('LOGIN_REQUIRED');
    const m=body.model;
    const id=(value:any)=>{if(typeof value==='number'&&!Number.isSafeInteger(value))throw Error('价格ID超出安全整数范围');const s=String(value);if(!/^\d{5,30}$/.test(s))throw Error('价格商品/SKU ID无效');return s;};
    if(body.success!==true||!m||id(m.itemId)!==itemId||m.canShow!==true||m.skuPresent!==true||!Array.isArray(m.promotionSkuInfos)||m.promotionSkuInfos.length>2000)throw Error('卖家价格查询未成功、商品不匹配或SKU范围不可确认');
    const money=(v:any)=>{if(typeof v!=='string'||!/^\d{1,12}(?:\.\d{1,2})?$/.test(v))throw Error('价格或优惠金额缺失/无效');return v;};
    const discounts=(list:any)=>{
      if(list==null)return [];
      if(!Array.isArray(list)||list.length>100)throw Error('优惠明细结构变化');
      return list.map(d=>{
        if(typeof d.title!=='string'||typeof d.discountName!=='string'||typeof d.desc!=='string'||typeof d.active!=='boolean'||typeof d.addition!=='boolean')throw Error('优惠明细字段缺失');
        return {title:d.title.slice(0,300),name:d.discountName.slice(0,80),description:d.desc.slice(0,300),amount:money(d.discountYuan),active:d.active,addition:d.addition};
      });
    };
    const skus=m.promotionSkuInfos.map((s:any)=>{
      if(!Object.hasOwn(s,'currentPromotionDiscountDetails')||!Object.hasOwn(s,'extCurrentPromotionDiscountDetails'))throw Error('优惠组成字段缺失，不能当作无优惠');
      return {sku_id:id(s.skuId),title:typeof s.skuTitle==='string'?s.skuTitle.slice(0,300):'',origin_price:money(s.skuOriginPrice),activity_price:money(s.actPrice),price:money(s.currentCommonPredictPrice),discounts:discounts(s.currentPromotionDiscountDetails),extra_discounts:discounts(s.extCurrentPromotionDiscountDetails)};
    });
    if(new Set(skus.map((s:any)=>s.sku_id)).size!==skus.length)throw Error('价格响应含重复SKU');
    const payload={item_id:itemId,can_show:true,sku_present:true,skus};
    const stable=(v:any):string=>Array.isArray(v)?'['+v.map(stable).join(',')+']':v!==null&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}':JSON.stringify(v);
    const fields_sha256=[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(payload))))].map(v=>v.toString(16).padStart(2,'0')).join('');
    return {query:{endpoint,method:'GET',params:{itemId}},received_at:new Date().toISOString(),payload,fields_sha256};
  }catch(error){return {collector_error:String(error).slice(0,1000)};}
}
