import type {Catalogue,CatalogueItem} from './catalogue';
import type {ReportProgress} from './collection_progress';

type Product={productId:number|string;title:string;status:number;skuIdList:{skuIds:string[]};skuList:{skuId:string;price:number;skuSnapId:string}[]};
type SkuReply={skuKey:{skuId:string;productKey:{productId:string};skuSnapId:string};status:number;
  productSkuInfo:{skuCode:string;salePrice:number;saleParam?:{categorys?:{name:string}[]}[]}};
const ROOT='/shop-faas/';

/** Only replay observed catalogue/preview queries. Never use the edit product form. */
export async function captureWechatBatch(codes:string[],report:ReportProgress=()=>{}):Promise<Catalogue>{
  report({phase:'identity'});
  const result:Catalogue={channel:'wechat_shop',shop_id:'UNVERIFIED',shop_name:'',page_url:location.origin+location.pathname,
    adapter_version:'wechat-catalogue-0.4.0',requested_codes:codes,complete:false,items:[],errors:[],captured_at:Date.now()/1000,product_count:0};
  if(location.origin!=='https://store.weixin.qq.com'||location.pathname!=='/shop/goods/list'){
    result.errors.push('请先打开微信小店商品列表');return result;
  }
  if(!codes.length||new Set(codes).size!==codes.length||codes.some(c=>!/^\d{6,12}$/.test(c))){result.errors.push('款号范围无效');return result;}
  let magic='';try{magic=decodeURIComponent(document.cookie.split(';').map(x=>x.trim()).find(x=>x.startsWith('biz_magic='))?.slice(10)||'');}catch{}
  if(!magic){result.errors.push('微信小店登录已失效');return result;}
  async function read(path:string,body?:unknown){
    const r=await fetch(ROOT+path+'?token=&lang=zh_CN',{credentials:'same-origin',method:body?'POST':'GET',
      signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',biz_magic:magic},...(body?{body:JSON.stringify(body)}:{})});
    if(!r.ok)throw new Error('微信小店只读查询失败');return r.json();
  }
  try{
    const identity=await read('mmecnodelogin/session/getShopSwitchList');
    // Until an explicit current-shop API is validated, multiple accounts must never be guessed.
    if(identity.code!==0||!Array.isArray(identity.list)||identity.list.length!==1||!/^wx[a-f0-9]{16}$/.test(identity.list[0].appid)||!identity.list[0].nickname)
      throw new Error('微信小店当前店铺身份不能唯一确认，请保留单店登录会话');
    result.shop_id=identity.list[0].appid;result.shop_name=identity.list[0].nickname;
    async function scan(phase:'catalogue'|'recheck'){
    report({phase,completed:0,unit:'page'});
    const products:Product[]=[],ids=new Set<string>(),cursors=new Set<string>();let nextKey='',total=-1;
    for(let page=1;page<=100;page++){
      const j=await read('mmchannelstradeproductcore/cgi/goods/scanProductPreview',{
        pageSize:20,productStatus:[-1],productSource:'[1,16,32]',searchSource:1,useNew:true,fromProductManager:1,
        channelType:1,needRestrictedInfo:true,pageNum:page,status:[-1],...(nextKey?{nextKey}:{})});
      if(j.ret!==0||j.success!==true||!Array.isArray(j.productList)||!Number.isSafeInteger(j.totalNum)||j.totalNum<0||j.totalNum>2000)
        throw new Error('微信商品列表字段或总数异常');
      if(total<0)total=j.totalNum;
      if(total!==j.totalNum||j.productList.length!==Math.min(20,total-products.length))throw new Error('微信商品目录分页期间发生变化，请重试');
      for(const p of j.productList as Product[]){const id=String(p.productId);
        if(!/^\d+$/.test(id)||(typeof p.productId==='number'&&!Number.isSafeInteger(p.productId))||ids.has(id)||typeof p.title!=='string'||!Array.isArray(p.skuIdList?.skuIds)||!Array.isArray(p.skuList)||!Number.isInteger(p.status))throw new Error('微信商品目录不完整');
        ids.add(id);products.push(p);
      }
      report({phase,completed:page,total:Math.max(1,Math.ceil(total/20)),unit:'page'});
      if(products.length===total)break;
      if(!j.nextKey||cursors.has(j.nextKey))throw new Error('微信商品目录游标不完整');
      nextKey=j.nextKey;cursors.add(nextKey);
    }
    if(products.length!==total)throw new Error('微信商品目录未读全');
    return products;
    }
    const products=await scan('catalogue');
    result.product_count=products.length;
    let completed=0;report({phase:'details',completed,total:products.length,unit:'product'});
    for(const product of products){
      const declared=product.skuIdList.skuIds.map(String),keys=product.skuList;
      if(!declared.length||declared.some(id=>!/^\d+$/.test(id))||new Set(declared).size!==declared.length||keys.length!==declared.length||new Set(keys.map(s=>String(s.skuId))).size!==declared.length||
        keys.some(s=>!declared.includes(String(s.skuId))||typeof s.skuSnapId!=='string'||!s.skuSnapId))throw new Error('微信商品SKU清单不完整');
      const reply=await read('mmecnodeproductlist/cgi/goods/getProductSkusPreview',{
        productId:product.productId,skuSnapKeys:keys.map(s=>({skuId:s.skuId,snapId:s.skuSnapId}))});
      if(reply.code!==0||!Array.isArray(reply.skus)||reply.skus.length!==declared.length)throw new Error('微信SKU详情未读全');
      const seen=new Set<string>();
      for(const s of reply.skus as SkuReply[]){
        const id=String(s.skuKey?.skuId),key=keys.find(k=>String(k.skuId)===id),info=s.productSkuInfo;
        if(!key||seen.has(id)||String(s.skuKey?.productKey?.productId)!==String(product.productId)||
          s.skuKey.skuSnapId!==key.skuSnapId||!Number.isInteger(s.status)||!info||typeof info.skuCode!=='string')throw new Error('微信SKU与商品快照不一致');
        seen.add(id);
        if(!codes.includes(info.skuCode.trim()))continue;
        const valid=Number.isSafeInteger(info.salePrice)&&info.salePrice>=0&&info.salePrice<=1e12&&key.price===info.salePrice;
        const item:CatalogueItem={product_id:String(product.productId),product_title:product.title,sku_id:id,
          sku_code:info.skuCode.trim(),specification:(info.saleParam||[]).map(p=>(p.categorys||[]).map(c=>c.name).join(':')).join(' / ').slice(0,500)||'未列规格',
          price_minor:valid?info.salePrice:null,live:product.status===5&&s.status===5,verified:valid,
          revision:String(s.skuKey.skuSnapId)};
        result.items.push(item);
      }
      report({phase:'details',completed:++completed,total:products.length,unit:'product'});
    }
    const summary=(items:Product[])=>JSON.stringify(items.map(p=>[String(p.productId),p.status,
      p.skuIdList.skuIds.map(String).sort(),p.skuList.map(s=>[String(s.skuId),s.price,s.skuSnapId]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])))])
      .sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    if(summary(products)!==summary(await scan('recheck')))throw new Error('SKU读取期间微信商品目录或快照发生变化，请重试');
    const after=await read('mmecnodelogin/session/getShopSwitchList');
    // Identity is read again to detect a concurrent account switch.
    if(after.code!==0||after.list?.length!==1||after.list[0].appid!==result.shop_id)throw new Error('读取期间店铺身份变化');
    result.complete=true;
  }catch(e){result.errors.push(e instanceof Error?e.message:'微信小店读取异常');}
  return result;
}
