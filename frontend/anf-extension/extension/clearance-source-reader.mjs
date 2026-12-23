// M48-compatible read-only source selection. `query` is supplied by a future
// authenticated browser adapter. Only the three read operations below are
// requested; this module has no access to Pioneer write methods.
const paths={categories:'/storeCategory/filterList',count:'/salesUnit/count',list:'/salesUnit/list'};
const fail=()=>{throw Error('CLEARANCE_SOURCE_INVALID');};
const code=/^KIC_[0-9]+-[0-9]+-[0-9]+-[0-9]+$/;

export async function captureClearanceSources({scope,query,check,now=()=>new Date()}) {
  if (!scope || !['unex2','hco'].includes(scope.channel) || !['男','女'].includes(scope.gender) ||
      typeof scope.brand_id!=='string' || typeof query!=='function' || typeof check!=='function') fail();
  async function read(path,body) {
    await check();
    const result=await query(path,body);
    await check();
    if (!result || String(result.code)!=='0' || result.success===false || !Object.hasOwn(result,'data')) fail();
    return result.data;
  }
  const raw=await read(paths.categories,{catalog:'ANF_NEW',tenantCode:'ANF',categoryName:'',
    channel:scope.channel,isSync:false,isMixSearch:true});
  if (!Array.isArray(raw) || !raw.length) fail();
  const nodes=new Map(), stack=raw.map(row=>[row,null]);
  while(stack.length){
    const [row,enclosing]=stack.pop();
    if(!row || typeof row!=='object' || typeof row.id!=='string' || !row.id ||
        typeof row.categoryName!=='string' || !row.categoryName.trim() || nodes.has(row.id) || nodes.size>=10000 ||
        row.children!==undefined && row.children!==null && !Array.isArray(row.children)) fail();
    const parent=row.parentId??enclosing;
    if(enclosing && parent!==enclosing)fail();
    nodes.set(row.id,{row,parent});
    for(const child of row.children??[])stack.push([child,row.id]);
  }
  function path(node){
    const names=[],seen=new Set();let current=node;
    while(current!==null && current!==undefined && current!=='' && current!=='0' && current!==0){
      if(seen.has(current) || !nodes.has(current))fail();
      seen.add(current);const value=nodes.get(current);names.push(value.row.categoryName);current=value.parent;
    }
    return names.reverse();
  }
  const selected=[];
  for(const [key,{row}] of nodes){
    const parts=path(key);
    if(parts.length!==3 || parts[0]!=='首页专属' || parts[1]!=='清仓活动' ||
       !['新增','全部整合'].some(word=>row.categoryName.includes(word)))continue;
    if(row.categoryName.includes('男')===row.categoryName.includes('女'))fail();
    if(!row.categoryName.includes(scope.gender))continue;
    if(row.status!=='VALID' || row.pfSyncStatus!=='SYNCED' || selected.length>=300)fail();
    selected.push(row);
  }
  const categories=[];
  for(const row of selected){
    const body={channel:scope.channel,itemDocNo:[],page:1,pageSize:100,storeCategory:[row.id]};
    const count=await read(paths.count,body);
    if(!Number.isSafeInteger(count) || count<0 || count>15000)fail();
    async function pages() {
      const codes=[],ids=new Set(),seen=new Set(),pairs=[];
      for(let page=1;page<=Math.ceil(count/100);page++){
        const data=await read(paths.list,{...body,page,mustGetCount:false});
        if(!Array.isArray(data?.content) || !data.content.length || data.content.length>100)fail();
        for(const item of data.content){
          if(!item || typeof item.id!=='string' || !item.id || ids.has(item.id) ||
              typeof item.itemDocNo!=='string' || item.itemDocNo.length>64 || !code.test(item.itemDocNo) || seen.has(item.itemDocNo))fail();
          ids.add(item.id);seen.add(item.itemDocNo);codes.push(item.itemDocNo);pairs.push(JSON.stringify([item.id,item.itemDocNo]));
        }
      }
      if(codes.length!==count)fail();
      return {codes,pairs:pairs.sort()};
    }
    const first=await pages();
    if(await read(paths.count,body)!==count)fail();
    const second=await pages();
    if(await read(paths.count,body)!==count || first.pairs.some((pair,index)=>pair!==second.pairs[index]))fail();
    const codes=first.codes;
    categories.push({id:row.id,name:row.categoryName,status:row.status,sync_status:row.pfSyncStatus,count,codes});
  }
  const stamp=now();
  if (!(stamp instanceof Date) || !Number.isFinite(stamp.getTime()))fail();
  const result={brand_id:scope.brand_id,observed_at:stamp.toISOString(),categories};
  if(new TextEncoder().encode(JSON.stringify(result)).length>2*1024*1024)fail();
  return result;
}
