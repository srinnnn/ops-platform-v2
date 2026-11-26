const COUPONS=[{name:'满2000减200',id:'68114886'},{name:'满1000减100',id:'68116882'}];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function allowed(url){const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.hostname!=='master.weimob.com')throw new Error('请选择已登录的微盟后台标签页');return url;}

export class Collector{
  constructor(tabId,event,checkpoint=()=>{},confirm=async()=>{}){this.tabId=tabId;this.event=event;this.checkpoint=checkpoint;this.confirm=confirm;}
  async log(name,detail={}){this.checkpoint();await this.event(name,detail);}
  async ready(){
    const until=Date.now()+35000;
    while(Date.now()<until){this.checkpoint();const tab=await chrome.tabs.get(this.tabId);allowed(tab.url||tab.pendingUrl);if(tab.status==='complete')return;await pause(180);}
    throw new Error('后台页面加载超时');
  }
  async invoke(action,args={}){
    this.checkpoint();await this.ready();await this.confirm();this.checkpoint();
    await chrome.scripting.executeScript({target:{tabId:this.tabId},files:['content.js']});
    const result=await chrome.scripting.executeScript({target:{tabId:this.tabId},func:async(action,args)=>{
      try{return {value:await globalThis.__brandReview.call(action,args)};}catch(error){return {error:error.message,diagnostic:error.diagnostic};}
    },args:[action,args]});
    this.checkpoint();if(result.length!==1||!result[0].result)throw new Error('没有收到唯一网页采集结果');
    if(result[0].result.error){
      if(result[0].result.diagnostic)await this.event('网页定位诊断',result[0].result.diagnostic);
      throw new Error(result[0].result.error);
    }
    return result[0].result.value;
  }
  async navigate(url){allowed(url);this.checkpoint();await this.confirm();this.checkpoint();await chrome.tabs.update(this.tabId,{url});await this.ready();}
  async changed(action,args,previous,signature){
    const until=Date.now()+25000;
    do{const value=await this.invoke(action,args);if(signature(value)!==previous)return value;await pause(180);}while(Date.now()<until);
    throw new Error('翻页未生效或页面数据未更新');
  }
  async lookup(listURL,{name,id}){
    await this.navigate(listURL);let page=await this.invoke('coupon.query',{id});
    const all=[];const signatures=new Set();const total=page.total;let number=1;
    while(true){
      const signature=JSON.stringify(page.rows.map(r=>r.id));
      if(signatures.has(signature)||page.total!==total)throw new Error('优惠券列表重复或数量变化');
      signatures.add(signature);all.push(...page.rows);
      if(!page.pager){if(number!==1||all.length!==total)throw new Error('优惠券分页数量不符');break;}
      if(page.pager.current!==number)throw new Error('优惠券列表分页跳页');
      if(page.pager.disabled){if(page.pager.current!==page.pager.maximum)throw new Error('优惠券分页提前停止');break;}
      await this.invoke('coupon.list-next');page=await this.changed('coupon.list',{},signature,p=>JSON.stringify(p.rows.map(r=>r.id)));number++;
    }
    if(all.length!==total||new Set(all.map(r=>r.id)).size!==total)throw new Error('优惠券列表数量不符或ID重复');
    const matches=all.filter(r=>r.id===id);
    if(matches.length!==1)throw new Error('未找到唯一指定优惠券ID：'+id+'（'+name+'），不会改用其他同名券');
    const selected=matches[0];
    if(selected['优惠券名称'].trim()!==name)throw new Error('指定优惠券ID与名称不对应：'+id);
    const validity=(selected['状态及有效期']||'').trim();
    const inactive=()=>new Error('优惠券“'+name+'”精确匹配0条，不能自动选择');
    if(['已过期','已停止投放'].includes(validity))throw inactive();
    const match=validity.match(/^(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})\s*-\s*(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2})$/u);
    if(!match)throw new Error('同名券有效期无法明确确定：'+id);
    const date=value=>Date.parse(value.replaceAll('.','-').replace(' ','T')+':00+08:00');
    if(!(date(match[1])<=Date.now()&&Date.now()<=date(match[2])+59999))throw inactive();
    const identity={id,name};
    await this.log('打开已核验优惠券',identity);
    await this.log('等待优惠券编辑入口',{...identity,wait_limit_seconds:25});
    if(!await this.invoke('coupon.open',identity)){
      await this.navigate(listURL);await this.invoke('coupon.query',{id:selected.id});
      if(!await this.invoke('coupon.open',identity))throw new Error('未找到已验证优惠券的编辑入口：'+identity.name+'（'+identity.id+'）');
    }
    await this.invoke('coupon.ready',{name,id:selected.id});return selected;
  }
  async products(selected){
    let page=await this.invoke('coupon.products');const mode=page.mode;
    const capture={name:selected['优惠券名称'].trim(),id:selected.id,mode,products:[],complete:false,pages:0,total:0,
      validity:selected['状态及有效期']||'',template_id:selected['券模板ID']||''};
    if(mode!=='全部商品'){
      const signatures=new Set(),ids=new Set();const pageSize=page.rows.length,last=page.pager.maximum;let number=1;
      while(true){
        const signature=JSON.stringify(page.rows);
        if(page.mode!==mode||page.pager.current!==number||page.pager.maximum!==last||signatures.has(signature))throw new Error('商品范围变化、分页重复或跳页');
        signatures.add(signature);
        if(!page.pager.disabled&&page.rows.length!==pageSize)throw new Error('非末页商品条数变化');
        for(const row of page.rows){if(ids.has(row.id))throw new Error('商品ID跨页重复');ids.add(row.id);capture.products.push({...row,page:number});}
        capture.pages=number;capture.total=capture.products.length;
        await this.log('商品分页采集',structuredClone(capture));
        if(page.pager.disabled){if(number!==last)throw new Error('商品分页提前停止');break;}
        await this.invoke('coupon.next');page=await this.changed('coupon.products',{},signature,p=>JSON.stringify(p.rows));number++;
      }
      capture.count_basis='逐页条数求和；网页未提供独立总条数';
    }
    capture.usage_rules_text=await this.invoke('coupon.rules');capture.usage_rules_field='Form_explain';
    await this.log('券金额说明采集',structuredClone(capture));capture.collection_passes=1;capture.complete=true;
    return capture;
  }
  async coupons(){
    await this.log('进入CRM券码中心');await this.invoke('link',{name:'CRM'});await this.invoke('link',{name:'优惠券'});
    const list=await this.invoke('coupon.list');const listURL=list.url;const records=[];
    for(const target of COUPONS){await this.log('读取指定优惠券',target);records.push(await this.products(await this.lookup(listURL,target)));}
    return records;
  }
  async taskList(){
    await this.invoke('web.active');let page=await this.invoke('web.list');const total=page.total,names=[],seen=new Set();
    while(true){
      const signature=JSON.stringify(page.names);if(seen.has(signature)||page.total!==total)throw new Error('任务分页重复或总数变化');
      seen.add(signature);names.push(...page.names);await this.log('列表分页',{page:seen.size,captured:names.length,expected:total});
      if(page.disabled)break;
      await this.invoke('web.next');page=await this.changed('web.list',{},signature,p=>JSON.stringify(p.names));
    }
    if(names.length!==total||new Set(names).size!==names.length)throw new Error('任务数量不符或任务同名');return {names,total};
  }
  async web(){
    await this.log('进入导购客户运营');await this.invoke('link',{name:'导购'});await this.invoke('link',{name:'客户运营'});
    const listURL=(await chrome.tabs.get(this.tabId)).url;const first=await this.taskList();const records=[];
    for(const name of first.names){
      await this.navigate(listURL);await this.invoke('web.active');await this.invoke('web.query',{name});await this.invoke('web.open',{name});
      const record=await this.invoke('web.detail',{name});records.push(record);await this.log('详情采集',{index:records.length,total:first.total,record});
    }
    await this.navigate(listURL);const final=await this.taskList();
    if(first.total!==final.total||!equal([...first.names].sort(),[...final.names].sort())||new Set(records.map(r=>r.id)).size!==first.total)throw new Error('采集期间任务清单发生变化');
    return records;
  }
}
