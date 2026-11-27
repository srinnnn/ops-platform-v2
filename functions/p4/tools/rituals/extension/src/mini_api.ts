import type {Snapshot} from './protocol';

type Item={id:number|string;code:string;status:number;skuIdList:(number|string)[]};
type PriceRow={skuCode:string;skuId:number|string;itemId:number|string;itemCode:string;storeSalePrice:number|string;skuStatus:number;salePropertyValueList?:unknown[]};
type Store={id:number|string;name:string;status:number};
type Reply<T>={statusCode:string;data?:{list:T[];paginator:{totalCount:number;totalPages:number;page:number;hasNextPage:boolean}}};

function fen(value:string):number|null {
  if(!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value))return null;
  const [whole,part='']=value.split('.');const n=Number(whole)*100+Number(part.padEnd(2,'0'));
  return Number.isSafeInteger(n)?n:null;
}

export async function captureMiniApi(expectedCodes:string[],fallback:Snapshot):Promise<Snapshot>{
  const snapshot:Snapshot={...fallback,shop_id:'UNVERIFIED',product_id:'UNVERIFIED',stage:'draft',
    complete:false,page_supported:false,declared_sku_count:null,limitations:[],skus:[]};
  if(!/^https:\/\/weisas-admin\.baozun\.com\/newframe\/#\/commodity\/(?:commoditylibrary|price)$/.test(snapshot.page_url)){
    snapshot.limitations.push('请在商品库或价格页执行只读核验');return snapshot;
  }
  if(!expectedCodes.length||expectedCodes.length>1000||new Set(expectedCodes).size!==expectedCodes.length||
      expectedCodes.some(code=>!/^\d{6,12}$/.test(code))){snapshot.limitations.push('应核SKU范围不明确');return snapshot;}
  let authorization='';
  try{authorization=JSON.parse(atob(localStorage.getItem('QXV0aG9yaXphdGlvbg==')||''));}catch{}
  if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9._-]{40,900}$/.test(authorization)){
    snapshot.limitations.push('当前登录会话无法用于只读查询');return snapshot;
  }
  async function read<T>(path:string,body:Record<string,unknown>){
    const response=await fetch(path,{method:'POST',credentials:'same-origin',
      headers:{'Content-Type':'application/json','Authorization':authorization},body:JSON.stringify(body)});
    if(!response.ok)throw new Error('HTTP_READ_FAILED');
    const result=await response.json() as Reply<T>;
    if(result.statusCode!=='100010'||!Array.isArray(result.data?.list)||!result.data?.paginator)
      throw new Error('BACKEND_READ_FAILED');
    return result.data;
  }
  try{
    const storeResponse=await fetch('/api/admin/v1/store/detail',{
      method:'GET',credentials:'same-origin',headers:{'Authorization':authorization}});
    if(!storeResponse.ok)throw new Error('STORE_READ_FAILED');
    const storeReply=await storeResponse.json() as {statusCode:string;data?:Store};
    const store=storeReply.data;
    if(storeReply.statusCode!=='100010'||!store||!store.id||!store.name||store.status!==1)
      throw new Error('STORE_IDENTITY_UNVERIFIED');
    snapshot.shop_id=String(store.id);
    const products=new Map<string,Item>();
    let page=1,pages=1,total=0;
    do{
      const data=await read<Item>('/api/admin/v1/item/list',
        {page,pageSize:100,orderList:[{direction:'DESC',property:'id'}],listStatus:'2'});
      if(!Number.isInteger(data.paginator.totalPages)||data.paginator.totalPages<1||data.paginator.totalPages>30||
         !Number.isInteger(data.paginator.totalCount)||data.paginator.totalCount<1||
         data.paginator.page!==page||data.paginator.totalPages<page||
         (page>1&&(data.paginator.totalPages!==pages||data.paginator.totalCount!==total)))
        throw new Error('CATALOGUE_PAGINATION_INCOMPLETE');
      pages=data.paginator.totalPages;
      total=data.paginator.totalCount;
      if(data.list.length!==Math.min(100,total-(page-1)*100))
        throw new Error('CATALOGUE_PAGE_SIZE_CHANGED');
      for(const item of data.list){
        if(!Array.isArray(item.skuIdList)||!item.id||!item.code||!Number.isInteger(item.status))
          throw new Error('CATALOGUE_ROW_FIELDS_MISSING');
        const id=String(item.id),prior=products.get(id);
        if(prior)
          throw new Error('CATALOGUE_DUPLICATE_CONFLICT');
        products.set(id,item);
      }
      page++;
    }while(page<=pages);
    if(products.size!==total)throw new Error('CATALOGUE_COUNT_INCOMPLETE');
    const prices:PriceRow[]=[];
    for(const code of expectedCodes){
      const data=await read<PriceRow>('/api/storeprice/list.json',{page:1,pageSize:100,skuCode:code});
      if(data.paginator.totalPages!==1||data.paginator.page!==1||data.paginator.hasNextPage)
        throw new Error('PRICE_PAGINATION_INCOMPLETE');
      const exact=data.list.filter(row=>String(row.skuCode)===code);
      if(exact.length!==1){snapshot.limitations.push(`款号 ${code} 没有唯一的后台价格行`);continue;}
      const row=exact[0];
      if(!row.itemId||!row.skuId||!row.itemCode||row.storeSalePrice===undefined||row.skuStatus===undefined)
        throw new Error('PRICE_ROW_FIELDS_MISSING');
      prices.push(row);
      snapshot.skus.push({sku_id:String(row.skuId),sku_code:code,
        specification:Array.isArray(row.salePropertyValueList)?JSON.stringify(row.salePropertyValueList).slice(0,500):'待确认',
        price_minor:fen(String(row.storeSalePrice))});
    }
    const itemIds=new Set(prices.map(row=>String(row.itemId)));
    if(itemIds.size!==1){snapshot.limitations.push('SKU未对应同一商品');return snapshot;}
    snapshot.product_id=[...itemIds][0];
    const product=products.get(snapshot.product_id);
    if(!product||product.status!==3){snapshot.limitations.push('销售中商品库未确认此商品已上架');return snapshot;}
    if(prices.some(row=>row.itemCode!==product.code))
      snapshot.limitations.push('价格行商品编码与已上架商品不一致');
    snapshot.stage='live';
    snapshot.page_supported=true;
    snapshot.declared_sku_count=product.skuIdList.length;
    const catalogueIds=new Set(product.skuIdList.map(String)),observedIds=new Set(prices.map(row=>String(row.skuId)));
    if(catalogueIds.size!==product.skuIdList.length||observedIds.size!==prices.length||
       catalogueIds.size!==observedIds.size||[...catalogueIds].some(id=>!observedIds.has(id)))
      snapshot.limitations.push('商品库SKU总数与价格行未完全对应');
    if(prices.some(row=>row.skuStatus!==1))snapshot.limitations.push('存在非启用中的SKU');
    if(snapshot.skus.some(row=>row.price_minor===null))snapshot.limitations.push('存在无效的销售价');
    snapshot.complete=snapshot.limitations.length===0;
  }catch{snapshot.limitations.push('只读查询失败或分页／字段发生变化');}
  // The browser session header is never returned to the panel or native host.
  return snapshot;
}
