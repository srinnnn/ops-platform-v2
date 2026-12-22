import {ritualsPage} from './rituals-page.mjs';
import {accountReader} from './rituals-account.mjs';

const mini='mini_program',wechat='wechat_shop';
// Local ceiling, not a merchant quota. All WeChat requests, including
// identity and rechecks, run serially with a gap after the previous response.
export const holdRitualsPage=error=>['LIMIT','ACCESS','CAPACITY'].includes(error?.code)||
  error?.channel===wechat&&['INVALID','SHOP','LOGIN'].includes(error.code);
const minGap=1000, maxGap=3000, captureWindow=600000;
const pages={
  [mini]:['https://weisas-admin.baozun.com',/^\/newframe\/#\/commodity\/(?:commoditylibrary|price)(?:\?|$)/],
  [wechat]:['https://store.weixin.qq.com',/^\/shop\/goods\/list(?:[?#]|$)/]
};
function fail(code='INVALID'){throw Object.assign(Error(code),{code});}
const check=ok=>{if(!ok)fail();};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const validId=id=>typeof id==='string'?/^\d{1,64}$/.test(id):Number.isSafeInteger(id)&&id>=0;
const name=s=>typeof s==='string'&&s.trim()&&s.length<=1000;
const price=n=>Number.isSafeInteger(n)&&n>=0&&n<=1e12;
function unique(rows,key){
  const found=new Map();
  for(const row of rows){
    const id=key(row);
    check(validId(id)&&!found.has(String(id)));
    found.set(String(id),row);
  }
  return found;
}

async function bind(browser,channel,expected,guard,tick,windowFor,cleanup){
  const [origin,path]=pages[channel];
  const grant={origins:[origin+'/*'],permissions:['scripting']};
  async function permit(){
    guard();
    if(!await browser.permissions.contains(grant))fail('PERMISSION');
    guard();
  }
  await permit();
  const tabs=(await browser.tabs.query({url:origin+'/*'})).filter(tab=>
    Number.isInteger(tab.id)&&tab.status==='complete'&&!tab.pendingUrl&&
    tab.url?.startsWith(origin+'/')&&path.test(tab.url.slice(origin.length)));
  if(!tabs.length)fail('LOGIN');
  const matches=[];
  let delay=minGap;
  // A browser window shares its merchant login. Never probe alternative shops.
  for(const tab of channel===wechat?tabs.slice(0,1):tabs){
    let documentId,lastQuery;
    const account=channel===wechat?accountReader(browser,tab):null;
    if(account)cleanup.push(account.close);
    const stop=(code,retryAt=null,stage=code==='INVALID'?lastQuery:undefined,issue)=>{
      throw Object.assign(Error(code),{code,channel,tabId:tab.id,documentId,retryAt,stage,issue});
    };
    const confirmProduct=async()=>{
      if(!await account.pinned(documentId))stop('SHOP');
    };
    const confirmAccount=async fresh=>{
      let reply;
      try{
        reply=await account.read(fresh,async()=>{await tick();await permit();});
      }catch(error){
        if(error.code)throw error;
        stop('SHOP');
      }
      if(reply.error)stop(reply.error,reply.retryAt);
      const shop=reply.data?.shop;
      if(shop?.length!==1||shop[0]?.id!==expected||!name(shop[0].name))stop('SHOP');
      return reply;
    };
    const call=async(action,args={},fresh=false)=>{
      if(channel===wechat){
        if(documentId&&delay>=windowFor(stop))stop('CAPACITY');
        await new Promise(resolve=>setTimeout(resolve,delay));
      }
      await tick();
      await permit();
      if(account&&action!=='identity'){
        // Before each business request recheck the current rendered identity locally.
        await confirmAccount(false);
        await permit();
      }
      if(account)lastQuery=action==='identity'?undefined:action;
      const target={tabId:tab.id,...(documentId?{documentIds:[documentId]}:{frameIds:[0]})};
      let frames;
      const started=performance.now();
      try{
        frames=await browser.scripting.executeScript({
          target,world:channel===mini?'MAIN':'ISOLATED',func:ritualsPage,args:[channel,action,args]
        });
      }catch{fail('LOGIN');}
      const frame=frames?.[0];
      if(frames?.length!==1||frame?.frameId!==0||!frame.documentId||
         documentId&&documentId!==frame.documentId||!frame.result)fail('LOGIN');
      documentId=frame.documentId;
      // Even if the other channel stopped in flight, retain the merchant's refusal.
      let reply=frame.result;
      if(account&&action==='identity'&&!reply.error){
        if(reply.data?.bound!==true)stop('SHOP');
        reply=await confirmAccount(fresh);
        await confirmProduct();
      }
      const {data,error}=reply;
      if(error==='LIMIT'||error==='ACCESS'||(account&&['SHOP','LOGIN','INVALID'].includes(error)))
        stop(error,reply.retryAt,action,reply.issue);
      if(channel===wechat){
        delay=Math.min(maxGap,minGap+Math.ceil(Math.max(0,performance.now()-started)));
        windowFor(stop);
      }
      await permit();
      if(error)fail(['LOGIN','SHOP'].includes(error)?error:'INVALID');
      check(data);
      return data;
    };
    const initial=await call('identity',{},true);
    const shop=channel===mini?initial.shop:initial.shop?.[0];
    if(!shop||String(shop.id)!==expected)continue;
    check(name(shop.name));
    if(channel===mini)check(validId(shop.id)&&validId(initial.operator)&&shop.status===1);
    const verify=async(fresh=false)=>{
      const current=await call('identity',{},fresh);
      if(!same(initial,current))stop('SHOP');
      return current.shop;
    };
    const reserve=count=>{
      if(count*minGap>=windowFor(stop))stop('CAPACITY');
    };
    matches.push({call,shop:initial.shop,operator:initial.operator,verify,reserve,stop,confirmProduct});
  }
  if(!matches.length||new Set(matches.map(m=>m.operator)).size!==1)fail('SHOP');
  return matches[0];
}

async function list(source,channel,filter={},onFirst){
  const size=channel===mini?100:20,rows=[];
  let total;
  for(let page=1;;page++){
    const reply=await source.call(filter.code?'prices':'products',{page,...filter});
    total??=reply.total;
    const count=Math.ceil(total/size);
    check(Number.isSafeInteger(total)&&total>=0&&total===reply.total&&count<=(channel===mini?300:100)&&
      Array.isArray(reply.rows)&&reply.rows.length===Math.min(size,total-size*(page-1)));
    const entry={page,total,rows:reply.rows};
    if(channel===mini){
      check(reply.pages===count||!total&&reply.pages===1);
      entry.pages=reply.pages;
    }
    rows.push(entry);
    if(page===1)onFirst?.(total,Math.max(1,count));
    if(page>=count)break;
  }
  return rows;
}

function products(data,channel){
  const all=unique(data.flatMap(page=>page.rows),p=>p.id);
  for(const p of all.values()){
    check(p.sku_ids.length>0&&p.sku_ids.length<=5000&&Number.isInteger(p.status));
    const ids=unique(p.sku_ids,id=>id);
    if(channel===mini)check(name(p.code)&&p.status===3);
    else{
      check(name(p.name)&&p.quotes.length===ids.size);
      for(const [id,q] of unique(p.quotes,q=>q.sku_id)){
        check(ids.has(id)&&name(q.snapshot)&&q.snapshot.length<=200&&price(q.list_price));
      }
    }
  }
  return all;
}

// Limit outstanding reads to a small group, preserving the source order.
async function grouped(items,read){
  const collected=[];
  for(let i=0;i<items.length;i+=3){
    collected.push(...await Promise.all(items.slice(i,i+3).map(read)));
  }
  return collected;
}

// Keep actual merchant pages per batch. The existing field plan addresses
// one stable, first-seen product list, with one detail read per unique item.
async function search(source,codes,previous){
  const batches=[],seen=new Map();
  const groups=Math.ceil(codes.length/2);
  let pages=0;
  if(!previous)source.reserve(groups*2+4);
  for(let offset=0;offset<codes.length;offset+=2){
    const batch=codes.slice(offset,offset+2);
    const result=await list(source,wechat,{codes:batch},(total,count)=>{
      if(previous)return;
      // Remaining pages, recheck, details and four identity checks.
      const remaining=groups-batches.length-1;
      source.reserve(count-1+pages+count+2*remaining+Math.max(seen.size,total)+4);
    });
    pages+=result.length;
    const evidence=result.map(({page,total,rows})=>({page,total,ids:rows.map(p=>String(p.id))}));
    if(previous)check(same(previous[batches.length].before,evidence));
    batches.push({codes:batch,before:evidence});
    for(const [id,product] of products(result,wechat)){
      if(seen.has(id))check(same(seen.get(id),product));
      else seen.set(id,product);
    }
    check(seen.size<=2000);
    if(!previous)source.reserve(seen.size+pages+2*(groups-batches.length-1)+4);
  }
  const items=[...seen.values()],catalogue=[];
  for(let i=0;i<items.length||i===0;i+=20){
    catalogue.push({page:i/20+1,total:items.length,rows:items.slice(i,i+20)});
  }
  return {catalogue,batches};
}

async function collect(channel,source,codes){
  const captured_at=Date.now()/1000;
  const first=channel===wechat?await search(source,codes):null;
  const before=first?.catalogue??await list(source,channel);
  const all=products(before,channel);
  const data={format:'catalogue-source-v1',channel,captured_at,requested_codes:codes,shop_before:source.shop,before};
  const rows=[],details=[],byProduct=new Map(),hidden=[];
  const plan={captured_at};
  function mask(row,key,selected){
    if(selected){
      const value=row[key];
      hidden.push(()=>{row[key]=value;});
    }
    row[key]=null;
  }
  if(channel===mini){
    const seen=new Set();
    const readPrices=()=>grouped(codes,async code=>({code,pages:await list(source,channel,{code})}));
    data.queries=await readPrices();
    // A price alone can change without any alteration to the catalogue.
    await source.verify();
    data.after=await list(source,channel);
    check(same(before,data.after));
    check(same(data.queries,await readPrices()));
    plan.rows=rows;
    for(const [q,{code,pages}] of data.queries.entries()){
      for(const [p,page] of pages.entries())for(const [r,row] of page.rows.entries()){
        check(validId(row.item_id)&&validId(row.sku_id)&&name(row.item_code)&&
          typeof row.sku_code==='string'&&Number.isInteger(row.sku_status));
        const match=row.sku_code===code;
        if(match){
          const key=row.item_id+':'+row.sku_id,item=all.get(String(row.item_id));
          check(!seen.has(key)&&name(row.name)&&/^\d+(\.\d{1,2})?$/.test(String(row.store_sale_price)));
          if(item)check(item.code===row.item_code&&item.sku_ids.some(id=>String(id)===String(row.sku_id)));
          seen.add(key);
          rows.push([q,p,r]);
        }
        mask(row,'name',match);
        mask(row,'store_sale_price',match);
      }
    }
  }else{
    const groupFor=new Map(codes.map((code,i)=>[code,Math.floor(i/2)]));
    const groupsByProduct=new Map([...all.keys()].map(id=>[id,new Set()]));
    for(const [i,group] of first.batches.entries())for(const {ids} of group.before){
      for(const id of ids)groupsByProduct.get(id).add(i);
    }
    data.details=[];
    plan.details=details;
    for(const [pid,{id,quotes}] of all){
      const records=await source.call('details',{id,quotes:quotes.map(({sku_id,snapshot})=>({sku_id,snapshot}))});
      const batch=data.details.length,matched=new Set();
      data.details.push({requested_id:id,rows:records});
      const declared=unique(quotes,q=>q.sku_id),selected=new Map();
      check(records.length===declared.size&&unique(records,r=>r.sku_id).size===declared.size);
      for(const [r,row] of records.entries()){
        const sku=String(row.sku_id),quote=declared.get(sku);
        check(validId(row.product_id)&&String(row.product_id)===pid&&quote&&quote.snapshot===row.snapshot&&
          Number.isInteger(row.status)&&typeof row.sku_code==='string'&&row.sku_code.length<=160);
        const group=groupFor.get(row.sku_code.trim()),match=group!==undefined;
        if(match){
          check(row.detail_price===quote.list_price&&groupsByProduct.get(pid).has(group));
          matched.add(group);
          const path=[batch,r];
          details.push(path);
          selected.set(sku,path);
        }
        mask(row,'detail_price',match);
      }
      check(matched.size===groupsByProduct.get(pid).size);
      byProduct.set(pid,selected);
    }
  }
  if(channel===wechat){
    const second=await search(source,codes,first.batches);
    data.identity_source='account-shop-id-v1';
    data.search_batches=first.batches.map((batch,i)=>({...batch,after:second.batches[i].before}));
    data.after=second.catalogue;
    check(same(before,data.after));
    for(const pass of ['before','after']){
      plan[pass]=[];
      for(const [p,page] of data[pass].entries())for(const [i,product] of page.rows.entries()){
        const selected=byProduct.get(String(product.id));
        mask(product,'name',selected.size>0);
        for(const [j,quote] of product.quotes.entries()){
          const link=selected.get(String(quote.sku_id));
          if(link)plan[pass].push([p,i,j,...link]);
          mask(quote,'list_price',!!link);
        }
      }
    }
  }
  data.shop_after=await source.verify(channel===wechat);
  return {data,plan,hidden};
}

// Nothing outside the original source protocol, even if a site returns more.
const allowed=new Set(('channel format requested_codes captured_at shop_before shop_after id name status '+
  'identity_source search_batches codes ids before after page total pages rows code sku_ids queries item_id item_code sku_id sku_code sku_status '+
  'store_sale_price quotes snapshot list_price details requested_id product_id detail_price').split(' '));
function validateKeys(value){
  if(Array.isArray(value))value.forEach(validateKeys);
  else if(value&&typeof value==='object'){
    for(const [key,child] of Object.entries(value)){
      check(allowed.has(key));
      validateKeys(child);
    }
  }
}

export async function readRituals({browser,task,checkpoint,signal}){
  const {task_id,standard_sha256,confirmation_sha256,execution_id,channel_shops:shops,codes}=structuredClone(task);
  check(typeof checkpoint==='function'&&typeof task_id==='string'&&/^[a-f0-9]{32}$/.test(task_id)&&
    [standard_sha256,confirmation_sha256].every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s))&&
    name(execution_id)&&typeof shops?.[mini]==='string'&&/^\d{1,64}$/.test(shops[mini])&&
    Object.keys(shops).length===2&&typeof shops[wechat]==='string'&&/^wx[a-f0-9]{16}$/.test(shops[wechat])&&
    Array.isArray(codes)&&codes.length>0&&codes.length<=1000&&
    codes.every(c=>typeof c==='string'&&/^\d{6,12}$/.test(c))&&new Set(codes).size===codes.length);
  const channels=[mini,wechat],start=Date.now();
  let disposed=false,used=false,last=0,pending,renewal;
  const cleanup=[];
  const dispose=async()=>{
    if(disposed)return;
    disposed=true;
    pending=null;
    for(const close of cleanup)await close();
  };
  let expired,interrupted;
  const windowFor=stop=>{
    expired=stop;
    return captureWindow-(Date.now()-start);
  };
  async function together(jobs){
    const settled=await Promise.allSettled(jobs.map(job=>job.catch(error=>{
      interrupted??=error;
      throw error;
    })));
    if(interrupted){
      const holds=settled.filter(r=>r.status==='rejected'&&holdRitualsPage(r.reason))
        .map(r=>r.reason);
      const primary=holds.find(e=>e.channel===wechat)??holds[0];
      if(!primary)throw interrupted;
      primary.otherPage=holds.find(e=>e.channel!==primary.channel);
      throw primary;
    }
    return settled.map(r=>r.value);
  }
  const guard=()=>{
    if(signal?.aborted)fail('LOGIN');
    if(interrupted)throw interrupted;
    if(!disposed&&expired&&Date.now()-start>=captureWindow)expired('CAPACITY');
    check(!disposed&&Date.now()-start<=captureWindow&&task.task_id===task_id&&task.standard_sha256===standard_sha256&&
      task.confirmation_sha256===confirmation_sha256&&task.execution_id===execution_id&&same(task.codes,codes)&&
      same(task.channel_shops,shops));
  };
  const tick=async(force=false)=>{
    guard();
    if(!renewal&&(force||Date.now()-last>=5000)){
      renewal=Promise.resolve().then(()=>checkpoint()).then(()=>{last=Date.now();renewal=null;});
    }
    if(renewal)await renewal;
    guard();
  };
  try{
    await tick(true);
    const sources=await together(channels.map(channel=>bind(browser,channel,shops[channel],guard,tick,windowFor,cleanup)));
    await tick(true);
    pending=await together(channels.map(async(channel,i)=>{
      try{return await collect(channel,sources[i],codes);}
      catch(error){
        if(channel===wechat&&error.code==='INVALID'&&!error.channel&&!interrupted)sources[i].stop('INVALID');
        throw error;
      }
    }));
    const verify=async()=>{
      await tick(true);
      await together(sources.map(source=>source.verify()));
      guard();
    };
    await verify();
    const captures=()=>pending.map(entry=>entry.data);
    validateKeys(captures());
    const index={format:'rituals-source-index-v1',task_id,standard_sha256,captures:structuredClone(captures())};
    check(new TextEncoder().encode(JSON.stringify(index)).length<=10*1024*1024);
    async function select(fields){
      check(!used);
      used=true;
      try{
        guard();
        check(fields&&Object.keys(fields).length===2);
        for(const [i,channel] of channels.entries()){
          const requested=fields[channel],plan=pending[i].plan;
          check(requested&&Object.keys(requested).length===Object.keys(plan).length&&
            Object.keys(plan).every(key=>same(plan[key],requested[key])));
        }
        await verify();
        for(const entry of pending)for(const restore of entry.hidden)restore();
        const body={task_id,standard_sha256,captures:captures()};
        validateKeys(body.captures);
        check(new TextEncoder().encode(JSON.stringify(body)).length<=10*1024*1024);
        await verify();
        await sources[1].confirmProduct();
        return body;
      }finally{await dispose();}
    }
    return {index,select,dispose,confirmProduct:sources[1].confirmProduct};
  }catch(error){
    await dispose();
    throw error;
  }
}
