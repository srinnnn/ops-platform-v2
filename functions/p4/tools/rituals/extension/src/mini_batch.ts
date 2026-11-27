import type {Catalogue} from './catalogue';
import type {ReportProgress,CollectionStep} from './collection_progress';
function decimalFen(value:string):number|null{if(!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value))return null;
  const [w,p='']=value.split('.');const n=Number(w)*100+Number(p.padEnd(2,'0'));return Number.isSafeInteger(n)&&n<=1e12?n:null;}
export async function captureMiniBatch(codes:string[],report:ReportProgress=()=>{}):Promise<Catalogue>{
  report({phase:'identity'});
  const result:Catalogue={channel:'mini_program',shop_id:'UNVERIFIED',shop_name:'',page_url:location.origin+location.pathname+'#/commodity/commoditylibrary',
    adapter_version:'mini-catalogue-0.4.0',requested_codes:codes,complete:false,items:[],errors:[],captured_at:Date.now()/1000,product_count:0};
  if(location.origin!=='https://weisas-admin.baozun.com'||!/^#\/commodity\/(?:commoditylibrary|price)(?:\?|$)/.test(location.hash)){
    result.errors.push('请打开小程序商品库或价格页');return result;
  }
  if(!codes.length||new Set(codes).size!==codes.length||codes.some(c=>!/^\d{6,12}$/.test(c))){result.errors.push('款号范围无效');return result;}
  let authorization='';try{authorization=JSON.parse(atob(localStorage.getItem('QXV0aG9yaXphdGlvbg==')||''));}catch{}
  if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9._-]{40,900}$/.test(authorization)){result.errors.push('小程序登录已失效');return result;}
  async function getStore(){const r=await fetch('/api/admin/v1/store/detail',{credentials:'same-origin',signal:AbortSignal.timeout(20000),headers:{Authorization:authorization}});
    const j=await r.json();if(!r.ok||j.statusCode!=='100010'||!j.data?.id||!j.data.name||j.data.status!==1)throw new Error('小程序店铺身份读取失败');return j.data;}
  async function list(path:string,filter:Record<string,unknown>,phase?:CollectionStep['phase']){
    const rows:any[]=[];let total=-1,pages=1;
    for(let page=1;page<=pages;page++){
      const r=await fetch(path,{method:'POST',credentials:'same-origin',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',Authorization:authorization},body:JSON.stringify({...filter,page,pageSize:100})});
      const j=await r.json(),d=j.data,p=d?.paginator;
      if(!r.ok||j.statusCode!=='100010'||!Array.isArray(d?.list)||!p||!Number.isSafeInteger(p.totalCount)||p.totalCount<0||p.totalCount>30000||p.page!==page||!Number.isInteger(p.totalPages)||p.totalPages<0||Math.max(1,p.totalPages)!==Math.max(1,Math.ceil(p.totalCount/100))||p.totalPages>300)throw new Error('小程序只读查询字段变化');
      if(total<0){total=p.totalCount;pages=Math.max(1,p.totalPages);}
      if(total!==p.totalCount||pages!==Math.max(1,p.totalPages)||d.list.length!==Math.min(100,total-rows.length))throw new Error('小程序分页未读全或目录发生变化');
      rows.push(...d.list);
      if(phase)report({phase,completed:page,total:pages,unit:'page'});
    }
    if(rows.length!==total)throw new Error('小程序目录数量不完整');return rows;
  }
  try{
    const shop=await getStore();result.shop_id=String(shop.id);result.shop_name=shop.name;
    report({phase:'catalogue',completed:0,unit:'page'});
    const products=await list('/api/admin/v1/item/list',{orderList:[{direction:'DESC',property:'id'}],listStatus:'2'},'catalogue');
    const byId=new Map<string,any>();
    for(const p of products){if(!/^\d+$/.test(String(p.id))||typeof p.code!=='string'||!p.code||!Array.isArray(p.skuIdList)||!p.skuIdList.length||p.skuIdList.some((id:unknown)=>!/^\d+$/.test(String(id)))||new Set(p.skuIdList.map(String)).size!==p.skuIdList.length||byId.has(String(p.id))||p.status!==3)throw new Error('小程序销售中商品清单异常');byId.set(String(p.id),p);}
    result.product_count=products.length;const seen=new Set<string>();
    let completed=0;report({phase:'details',completed,total:codes.length,unit:'code'});
    for(const code of codes){
      const prices=await list('/api/storeprice/list.json',{skuCode:code});
      for(const p of prices){
        if(String(p.skuCode)!==code)continue;
        const id=String(p.itemId),sku=String(p.skuId),key=id+':'+sku;
        if(!/^\d+$/.test(id)||!/^\d+$/.test(sku)||seen.has(key))throw new Error('小程序价格行重复或缺少SKU标识');seen.add(key);
        const product=byId.get(id),minor=decimalFen(String(p.storeSalePrice));
        const verified=minor!==null&&!!p.itemCode&&Number.isInteger(p.skuStatus)&&
          (!product||(p.itemCode===product.code&&product.skuIdList.map(String).includes(sku)));
        result.items.push({product_id:id,product_title:product?.name||p.itemName||p.itemCode,sku_id:sku,sku_code:code,
          specification:Array.isArray(p.salePropertyValueList)?JSON.stringify(p.salePropertyValueList).slice(0,500):'未列规格',
          price_minor:minor,live:!!product&&p.skuStatus===1,verified,revision:null});
      }
      report({phase:'details',completed:++completed,total:codes.length,unit:'code'});
    }
    const summary=(items:any[])=>JSON.stringify(items.map(p=>[String(p.id),p.code,p.status,p.skuIdList?.map(String).sort()])
      .sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
    report({phase:'recheck',completed:0,unit:'page'});
    if(summary(products)!==summary(await list('/api/admin/v1/item/list',{orderList:[{direction:'DESC',property:'id'}],listStatus:'2'},'recheck')))
      throw new Error('读取期间小程序销售中目录发生变化，请重试');
    if(String((await getStore()).id)!==result.shop_id)throw new Error('读取期间小程序店铺变化');
    result.complete=true;
  }catch(e){result.errors.push(e instanceof Error?e.message:'小程序读取异常');}
  return result;
}
