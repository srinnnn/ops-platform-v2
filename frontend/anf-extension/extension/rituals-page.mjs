// Serialized by Chrome. Only these read operations run in the original shop tab.
export async function ritualsPage(channel, action, args) {
  const mini=channel==='mini_program';
  const current=()=>mini ?
    /^https:\/\/weisas-admin\.baozun\.com\/newframe\/#\/commodity\/(?:commoditylibrary|price)(?:\?|$)/.test(location.href) :
    /^https:\/\/store\.weixin\.qq\.com\/shop\/goods\/list(?:[?#]|$)/.test(location.href);
  const check=ok=>{if(!ok) throw Error('INVALID');};
  const login=()=>{throw Error('LOGIN');};
  const scalar=value=>{
    check(typeof value==='string'||Number.isFinite(value));
    return value;
  };
  // The mall's own business client supplies the session. Stop before the effect
  // can update the merchant's view. Never invoke an action supplied by the caller.
  async function mall(name,payload){
    const models=globalThis.g_app?._models;
    const fn=Array.isArray(models)&&models.find(m=>m.namespace===name.split('/')[0])?.effects?.[name];
    if(typeof fn!=='function') login();
    const effect=fn({payload,init:true},{select:()=>null,call:(run,...args)=>({run,args})});
    let step=effect.next();
    if(name==='user/fetchUserInfo'){
      check(!step.done&&step.value===null);
      step=effect.next({});
    }
    const call=step.value;
    effect.return?.();
    check(!step.done&&typeof call?.run==='function'&&call.args?.length===1&&
      (name==='user/fetchUserInfo'?Object.hasOwn(call.args[0],'appId'):call.args[0]===payload));
    const result=await call.run(...call.args);
    if(result?.status===403)throw Error('ACCESS');
    if(!result||result.status===401||String(result.statusCode)==='110101')login();
    check(String(result.statusCode)==='100010');
    return result.data;
  }
  async function wechat(path,body,query=''){
    const reply=await fetch('/shop-faas/'+path+'?token=&lang=zh_CN'+query,{
      method:body?'POST':'GET',credentials:'same-origin',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(20000),
      ...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})
    });
    const header=reply.headers?.get('Retry-After')?.trim()||'';
    const until=/^\d+$/.test(header)?Date.now()+Number(header)*1000:Date.parse(header);
    const pause=()=>{throw Object.assign(Error(reply.status===429?'LIMIT':'ACCESS'),
      {retryAt:Number.isFinite(until)?until:null});};
    if(reply.status===401&&!header)login();
    if(!reply.ok)pause();
    // A nominal HTTP success is not permission to repeat a failed business request.
    let result;
    try{result=await reply.json();}catch{pause();}
    if(action==='products'?result?.ret!==0||result.success!==true:result?.code!==0)pause();
    if(until>Date.now())throw Object.assign(Error('LIMIT'),{retryAt:until});
    return result;
  }
  async function query(){
    if(mini){
      if(action==='identity'){
        const store=await mall('ShopInformation/queryShopDetails',{});
        const user=await mall('user/fetchUserInfo',{});
        return {shop:{id:scalar(store.id),name:scalar(store.name),status:scalar(store.status)},operator:scalar(user.id)};
      }
      const {page,code}=args;
      check(action==='products'||action==='prices'&&/^\d{6,12}$/.test(code));
      const {paginator,list}=action==='products'?
        await mall('property/getGoodsList',{page,pageSize:100,listStatus:'2',orderList:[{property:'id',direction:'DESC'}]}):
        await mall('goods/fetchGoodsPriceList',{page,pageSize:100,skuCode:code});
      check(paginator.page===page&&Array.isArray(list));
      return {total:paginator.totalCount,pages:paginator.totalPages,rows:list.map(row=>action==='products'?
        {id:scalar(row.id),code:scalar(row.code),status:scalar(row.status),sku_ids:row.skuIdList.map(scalar)}:
        {item_id:scalar(row.itemId),item_code:scalar(row.itemCode),sku_id:scalar(row.skuId),
          sku_code:scalar(row.skuCode),sku_status:scalar(row.skuStatus),name:row.skuCode===code?scalar(row.itemName):null,
          store_sale_price:row.skuCode===code?scalar(row.storeSalePrice):null})};
    }
    if(action==='identity'){
      const result=await wechat('mmecnodelogin/session/getShopSwitchList');
      if(!result.list?.length)login();
      if(result.list.length!==1)throw Error('SHOP');
      return {shop:[{id:scalar(result.list[0].appid),name:scalar(result.list[0].nickname)}]};
    }
    if(action==='products'){
      const {codes,page}=args;
      check(Array.isArray(codes)&&codes.length>=1&&codes.length<=2&&new Set(codes).size===codes.length&&
        codes.every(code=>typeof code==='string'&&/^\d{6,12}$/.test(code))&&Number.isInteger(page)&&page>=1&&page<=100);
      const search=new URLSearchParams({
        pageSize:20,'productStatus[]':-1,productSource:'[1,16,32]',searchSource:1,useNew:true,fromProductManager:1,
        channelType:1,needRestrictedInfo:true,pageNum:page,'status[]':-1,spuCode:codes.join(',')
      });
      const result=await wechat('mmchannelstradeproductcore/cgi/goods/searchProduct',null,'&'+search);
      check(Array.isArray(result.productList));
      return {total:result.totalNum,rows:result.productList.map(p=>({
        id:scalar(p.productId),name:scalar(p.title),status:scalar(p.status),sku_ids:p.skuIdList.skuIds.map(scalar),
        quotes:p.skuList.map(q=>({sku_id:scalar(q.skuId),snapshot:scalar(q.skuSnapId),list_price:scalar(q.price)}))
      }))};
    }
    check(action==='details');
    const result=await wechat('mmecnodeproductlist/cgi/goods/getProductSkusPreview',{
      productId:args.id,skuSnapKeys:args.quotes.map(q=>({skuId:q.sku_id,snapId:q.snapshot}))});
    check(Array.isArray(result.skus));
    return result.skus.map(({skuKey:k,productSkuInfo:info,status})=>({
      product_id:scalar(k.productKey.productId),sku_id:scalar(k.skuId),snapshot:scalar(k.skuSnapId),
      sku_code:scalar(info.skuCode),status:scalar(status),detail_price:scalar(info.salePrice)
    }));
  }
  try{
    if(!current())login();
    const data=await query();
    if(!current())login();
    return {data};
  }catch(error){
    if(error?.message==='LIMIT')return {error:'LIMIT',retryAt:error.retryAt};
    if(error?.message==='ACCESS')return {error:'ACCESS',retryAt:error.retryAt??null};
    return {error:error?.message==='SHOP'?'SHOP':error?.message==='LOGIN'||error?.name==='AbortError'||
      error?.name==='TimeoutError'||error instanceof TypeError?'LOGIN':'INVALID'};
  }
}
