const site = 'https://weisas-admin.baozun.com';
export const bapeSite = {origins:[site+'/*'],permissions:['scripting']};

// Use the merchant application's registered business actions in the same
// document. Consume their first service result without dispatching UI changes.
// Only this fixed set of actions is available, never a caller-provided URL.
export async function bapePage(action, expected, arg) {
  const limit = 64*1024*1024;
  let invoked=false;
  const slot = Symbol.for('bape.catalog.transfer');
  const check = value => { if(!value) throw Error('invalid'); };
  const key = value => {
    check((typeof value==='string'||Number.isSafeInteger(value)) && /^[1-9]\d{0,29}$/.test(value));
    return String(value);
  };
  try {
    if(location.origin!=='https://weisas-admin.baozun.com'||location.pathname!=='/newframe/'||
       !/^#\/(?:dashboard|commodity\/(?:commoditylibrary|price))(?:\?|$)/.test(location.hash))throw Error('login');
    if(action==='chunk'||action==='clear'){
      const file=globalThis[slot];
      check(file && file.key===arg.key);
      if(action==='clear'){delete globalThis[slot];return {ok:true};}
      check(Number.isSafeInteger(arg.start)&&arg.start>=0&&arg.start<file.bytes.length);
      const end=Math.min(arg.start+1024*1024,file.bytes.length);
      let part='';
      for(let i=arg.start;i<end;i+=16384)part+=String.fromCharCode(...file.bytes.subarray(i,Math.min(i+16384,end)));
      return {data:btoa(part)};
    }
    const gateway=Symbol(),transport=Symbol(),empty=Symbol();
    async function service(name,payload){
      const models=globalThis.g_app?._models;
      if(!Array.isArray(models))throw Error('login');
      const fn=models.find(model=>model.namespace===name.split('/')[0])?.effects?.[name];
      if(typeof fn!=='function')throw Error('login');
      // Each supported DVA effect yields the business service call before
      // updating its view. User info first selects the cached profile.
      const query=name==='user/fetchUserInfo';
      const effect=fn({payload,init:true},{select:()=>null,call:(run,...args)=>({run,args})});
      let step=effect.next();
      if(query){
        check(!step.done&&step.value===null);
        step=effect.next({});
      }
      const {run,args}=step.value??{};
      check(!step.done&&typeof run==='function'&&args?.length===1&&
        (query?Object.hasOwn(args[0],'appId'):args[0]===payload));
      effect.return?.();
      if(name==='goods/exportGoods')invoked=true;
      const skuRead=name==='goods/fetchGoodsPriceList';
      let result;
      try{result=await run(...args);}
      catch(error){
        if(!skuRead||error?.name==='AbortError'||error?.message==='login'||error?.statusCode!=null)throw error;
        const status=error?.response?.status??error?.status;
        if(status===504)throw gateway;
        if(status!=null)throw error;
        throw transport;
      }
      if(name==='codePool/getHistoryFile')return result;
      if(skuRead&&result==null)throw empty;
      if(!result||String(result.statusCode)==='110101'||result.status===401)throw Error('login');
      if(skuRead&&result.status===504&&result.statusCode==null)throw gateway;
      if(skuRead&&Number.isInteger(result.status))check(result.status<400);
      check(String(result.statusCode)==='100010');
      return result;
    }
    async function identity(){
      const [store,user]=await Promise.all([service('ShopInformation/queryShopDetails',{}),service('user/fetchUserInfo',{})]);
      if(key(store.data.id)!=='22'||store.data.name!=='Bape商城')throw Error('wrongShop');
      return key(user.data.id);
    }
    const operator=await identity();
    if(expected&&operator!==expected)throw Error('login');
    if(action==='identity')return {operator};
    check(expected===operator);
    if(action==='submit'){
      const result=await service('goods/exportGoods',{type:'2'});
      check(result.msg==='success');
      return {ok:true};
    }
    if(action==='download'){
      check(typeof arg.key==='string'&&arg.key.length===36);
      const data=await service('codePool/getHistoryFile',key(arg.id));
      // The site's own client returns a local Blob or a short-lived Blob URL.
      // Never follow an external download location.
      check(data instanceof Blob||typeof data==='string'&&data.startsWith('blob:'+location.origin+'/'));
      const response=data instanceof Blob?new Response(data):await fetch(data,{credentials:'omit',redirect:'error'});
      check(response.ok && await identity()===operator);
      const size=Number(response.headers.get('content-length'));
      check(!size||size<=limit);
      const reader=response.body.getReader(),chunks=[];
      let length=0;
      for(;;){
        const {value,done}=await reader.read();
        if(done)break;
        length+=value.length;
        if(length>limit){await reader.cancel();throw Error('size');}
        chunks.push(value);
      }
      check(length>0 && (!size||size===length||response.headers.has('content-encoding')));
      const bytes=new Uint8Array(length);
      let offset=0;
      for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
      check(bytes[0]===80&&bytes[1]===75);
      const file={key:arg.key,bytes};
      globalThis[slot]=file;
      setTimeout(()=>{if(globalThis[slot]===file)delete globalThis[slot];},120000);
      return {length};
    }
    async function page(name,params,number,pageSize=10){
      const {data}=await service(name,{page:number,pageSize,...params});
      const {totalPages,totalCount,page,hasNextPage}=data.paginator;
      check(Number.isSafeInteger(totalCount)&&totalCount>=0&&page===number&&
        (name!=='goods/fetchGoodsPriceList'||data.paginator.pageSize===undefined||data.paginator.pageSize===pageSize)&&
        (totalPages===Math.ceil(totalCount/pageSize)||(!totalCount&&totalPages===1))&&
        number<=Math.max(1,totalPages)&&(hasNextPage===undefined||hasNextPage===(page<totalPages))&&
        Array.isArray(data.list)&&data.list.length===Math.min(pageSize,totalCount-(page-1)*pageSize));
      return {list:data.list,totalCount,totalPages,more:page<totalPages};
    }
    if(action==='history'){
      const {list,totalCount,more}=await page('codePool/getHistory',{eventType:102,config:1},arg);
      return {totalCount,more,list:list.map(({id,storeId,userId,createTime,eventType,queryContent,eventStatus,
        successCount,failureCount,fileResult,fileName})=>({id,storeId,userId,createTime,eventType,queryContent,
          eventStatus,successCount,failureCount,fileResult,fileName}))};
    }
    check(action==='inventory');
    const {status,first,last}=arg;
    // Keep every selector explicit across the extension-to-page boundary.
    check(['2','1','sku'].includes(status)&&Number.isInteger(first)&&first>0&&
      Number.isInteger(last)&&last>=first&&last-first<12);
    const sku=status==='sku';
    const method=sku?'goods/fetchGoodsPriceList':'property/getGoodsList';
    const params=sku?{}:{orderList:[{property:'id',direction:'DESC'}],listStatus:status};
    // The merchant client can hide the HTTP status. In that case require
    // one 504 and a matching successful request for every other SKU page.
    async function batch(cursor){
      const size=Math.min(3,last-cursor+1),http=[];
      const numbers=Array.from({length:size},(_,i)=>cursor+i);
      if(!sku)return Promise.all(numbers.map(number=>page(method,params,number,100)));
      const started=globalThis.performance?.now();
      const collect=entries=>{
        for(const entry of entries){
          if(entry.name.split('?')[0]===location.origin+'/api/storeprice/list.json'){
            http.push(entry.startTime>=started?entry.responseStatus:null);
          }
        }
      };
      const observer=globalThis.PerformanceObserver?
        new PerformanceObserver(list=>collect(list.getEntries())):null;
      let replies;
      try{
        observer?.observe({type:'resource'});
        replies=await Promise.allSettled(numbers.map(number=>page(method,params,number,500)));
        if(observer)collect(observer.takeRecords());
      }finally{observer?.disconnect();}
      const failed=replies.filter(item=>item.status==='rejected');
      if(failed.length){
        const reason=failed[0].reason;
        const timedOut=reason===gateway || (reason===transport||reason===empty)&&
          http.length===size&&http.filter(x=>x===504).length===1&&http.filter(x=>x===200).length===size-1;
        if(failed.length!==1||!timedOut){
          if(failed.some(item=>item.reason===empty||item.reason?.message==='login'))throw Error('login');
          throw Error('invalid');
        }
      }
      return replies.map(item=>item.value);
    }
    const code=value=>{check(typeof value==='string'&&value.trim()===value&&value.length>0);return value;};
    const rows=[];
    let total,pages,retry;
    for(let cursor=first;cursor<=last;cursor+=3){
      const entries=await batch(cursor);
      for(const [i,entry] of entries.entries()){
        if(!entry){retry=cursor+i;continue;}
        total??=entry.totalCount;
        pages??=entry.totalPages;
        check(total===entry.totalCount&&pages===entry.totalPages);
        for(const row of entry.list){
          if(!sku){rows.push([key(row.id),code(row.code)]);continue;}
          const price=String(row.storeSalePrice);
          check(/^\d+(\.\d{1,2})?$/.test(price)&&[0,1].includes(row.skuStatus));
          const [yuan,part='']=price.split('.');
          const cents=Number(yuan+part.padEnd(2,'0'));
          check(Number.isSafeInteger(cents));
          rows.push([key(row.skuId),code(row.skuCode),code(row.itemCode),cents,row.skuStatus===1]);
        }
      }
      if(retry)break;
    }
    check(await identity()===operator);
    if(retry)return {total,pages,rows,retry};
    return {total,pages,rows};
  }catch(error){
    if(action==='submit'&&!invoked)return {error:'notSent'};
    if(error.message==='wrongShop')return {error:'login',wrongShop:true};
    return {error:error.message==='login'?'login':'unconfirmed'};
  }
}

export async function openBape(browser, signal, expected) {
  const fail = (reason,cause) => {throw Error('BAPE_'+reason,{cause});};
  const tab=async (target,action,operator,arg=null)=>{
    signal.throwIfAborted();
    if(!await browser.permissions.contains(bapeSite))fail('PERMISSION');
    const frames=await browser.scripting.executeScript({target,world:'MAIN',func:bapePage,args:[action,operator??null,arg]});
    signal.throwIfAborted();
    const [frame]=frames;
    if(frames.length!==1||frame?.frameId!==0||!frame.documentId||!frame.result||
       (target.documentIds&&target.documentIds[0]!==frame.documentId))fail('DOCUMENT');
    return frame;
  };
  const matches=[];
  let unavailable='missing';
  for(const item of await browser.tabs.query({url:site+'/newframe/*'})){
    if(!Number.isInteger(item.id)||item.status!=='complete'||item.pendingUrl||item.discarded||
       !/^https:\/\/weisas-admin\.baozun\.com\/newframe\/#\/(?:dashboard|commodity\/(?:commoditylibrary|price))(?:\?|$)/.test(item.url))continue;
    const frame=await tab({tabId:item.id,frameIds:[0]},'identity',expected);
    if(frame.result.error==='login'||frame.result.error==='identity'){
      if(frame.result.wrongShop)unavailable='wrongShop';
      else if(unavailable==='missing')unavailable='login';
      continue;
    }
    if(frame.result.error||typeof frame.result.operator!=='string'||!/^[1-9]\d{0,29}$/.test(frame.result.operator))fail('IDENTITY');
    matches.push({tabId:item.id,documentIds:[frame.documentId],operator:frame.result.operator});
  }
  if(!matches.length)fail('LOGIN',unavailable);
  if(new Set(matches.map(m=>m.operator)).size!==1)fail('IDENTITY','ambiguous');
  const {operator,...target}=matches[0];
  const call=async (action,arg)=>{
    const {result}=await tab(target,action,operator,arg);
    if(action==='submit'&&result.error==='notSent')fail('NOT_SENT');
    if(result.error)fail(result.error==='login'||result.error==='identity'?'LOGIN':'UNCONFIRMED');
    return result;
  };
  async function inventory(checkpoint){
    const products=[],skus=[];
    async function collect(status,rows,limit){
      let total, pages, count=0;
      const size=status==='sku'?500:100;
      function verify(result){
        total??=result.total;
        pages??=result.pages;
        if(total!==result.total||pages!==result.pages||!Number.isSafeInteger(total)||total<0||total>limit||
          !(pages===Math.ceil(total/size)||!total&&pages===1))fail('CHANGED');
      }
      for(let first=1;first===1||first<=pages;){
        let last=first===1?1:Math.min(pages,first+11);
        await checkpoint();
        const result=await call('inventory',{status,first,last});
        const {retry}=result;
        if(retry!==undefined){
          if(status!=='sku'||!Number.isInteger(retry)||retry<first||retry>last)fail('UNCONFIRMED');
          // The page stops after the failed group of three. Keep its siblings
          // and recheck the lease, permission, same document and operator.
          last=Math.min(last,first+Math.floor((retry-first)/3)*3+2);
          if(first!==last)verify(result);
          else if(result.rows.length||result.total!==undefined||result.pages!==undefined)fail('UNCONFIRMED');
          await checkpoint();
          const replacement=await call('inventory',{status,first:retry,last:retry});
          if(replacement.retry!==undefined)fail('UNCONFIRMED');
          verify(replacement);
          if(replacement.rows.length!==Math.min(size,total-(retry-1)*size))fail('CHANGED');
          result.rows.splice((retry-first)*size,0,...replacement.rows);
        }else verify(result);
        if(result.rows.length!==Math.min(last*size,total)-(first-1)*size)fail('CHANGED');
        count+=result.rows.length;
        rows.push(...result.rows);
        first=last+1;
      }
      if(count!==total)fail('CHANGED');
      return {count};
    }
    async function checksum(value){
      const data=new TextEncoder().encode(JSON.stringify(value));
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),
        n=>n.toString(16).padStart(2,'0')).join('');
    }
    const selling=await collect('2',products,200000);
    // With the full product set verified below, warehouse is its complement.
    // Keep membership local so equal-sized swaps cannot pass the second read.
    selling.ids_sha256=await checksum(products.map(([id])=>id).sort());
    const warehouse=await collect('1',products,200000-selling.count);
    const skuCount=await collect('sku',skus,2000000);
    for(const rows of [products,skus]){
      rows.sort((a,b)=>a[0]<b[0]?-1:a[0]===b[0]?0:1);
      if(rows.some((row,i)=>i&&row[0]===rows[i-1][0])||new Set(rows.map(row=>row[1])).size!==rows.length)fail('DUPLICATE');
    }
    const owners=new Set(products.map(row=>row[1]));
    if(skus.some(row=>!owners.has(row[2])))fail('CHANGED');
    return {selling,warehouse,skus:skuCount,sha256:await checksum([products,skus])};
  }
  return {operator,inventory,submit:()=>call('submit'),
    async history(cutoff){
      const pages=[];
      let total;
      for(let page=1;page<=100;page++){
        const {list,totalCount,more}=await call('history',page);
        total??=totalCount;
        if(total!==totalCount)fail('HISTORY');
        pages.push({status:200,more,body:{data:{list}}});
        if(!more||Date.parse(list.at(-1)?.createTime?.replace(' ','T')+'+08:00')<cutoff)break;
      }
      return {pages};
    },
    async download(id){
      const key=crypto.randomUUID();
      const {length}=await call('download',{key,id});
      if(!Number.isSafeInteger(length)||length<22||length>64*1024*1024)fail('SIZE');
      try{
        const bytes=new Uint8Array(length);
        for(let start=0;start<length;start+=1024*1024){
          const data=atob((await call('chunk',{key,start})).data);
          if(data.length!==Math.min(1024*1024,length-start))fail('SIZE');
          for(let i=0;i<data.length;i++)bytes[start+i]=data.charCodeAt(i);
        }
        return bytes;
      }finally{await call('clear',{key});}
    }
  };
}
