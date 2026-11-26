import {confirmP4Task,publishP4Task,registerP4Archive} from './p4_link';
import {forgetP4Tab,markP4TabFailure,resolveP4Tab} from './p4_tab_binding';
import type {NativeReply} from './protocol';
import {validStep,type CollectionChannel,type CollectionStep} from './collection_progress';

const HOST='com.rituals.price_audit';
const ALLOWED_PAGE=/^https:\/\/(?:weisas-admin\.baozun\.com|store\.weixin\.qq\.com)\//;
const OPERATIONS=new Set(['p4_standard_digest','p4_prepare_archive','health','queue_event','pdf_begin','pdf_chunk','pdf_cancel','pdf_finish',
  'pdf_select_pages','pdf_candidates','pdf_markdown','pdf_page','confirm_standard','confirm_binding',
  'preflight','get_coverage','export_run','workspace','confirm_batch_standard','inspect_batch','export_batch',
  'audit_query','audit_run','audit_export','audit_business','export_audit_csv','open_audit_file',
  'work_load','work_save','work_new','open_audit_folder']);

let port:chrome.runtime.Port|null=null;
const pending=new Map<string,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
const collectionRoutes=new Map<string,{tabId:number;channel:CollectionChannel;publish:(step:CollectionStep)=>void}>();

function connection():chrome.runtime.Port{
  if(port)return port;
  const current=chrome.runtime.connectNative(HOST);
  current.onMessage.addListener((reply:NativeReply)=>{
    if(!reply?.id)return;
    const request=pending.get(reply.id);
    if(!request)return;
    clearTimeout(request.timer);pending.delete(reply.id);
    if(reply.ok)request.resolve(reply.result);
    else request.reject(new Error(reply.error||'本地组件拒绝了操作'));
  });
  current.onDisconnect.addListener(()=>{
    if(port!==current)return;
    port=null;
    for(const [id,request] of pending){clearTimeout(request.timer);
      request.reject(new Error('本地组件连接已中断；未收到本机落盘确认的操作不能算完成'));pending.delete(id);}
  });
  port=current;
  return current;
}

function callNative(op:string,payload:Record<string,unknown>,context:Record<string,unknown>={},id:string=crypto.randomUUID()):Promise<unknown>{
  if(!OPERATIONS.has(op))return Promise.reject(new Error('不支持的本机操作'));
  return new Promise((resolve,reject)=>{
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const current=connection();
      timer=setTimeout(()=>{pending.delete(id);reject(new Error('本地组件请求超时；该操作没有收到完成回执'));},
        op==='confirm_standard'?120000:30000);
      pending.set(id,{resolve,reject,timer});
      current.postMessage({id,op,payload,context});
    }catch{
      if(timer!==undefined)clearTimeout(timer);
      pending.delete(id);
      reject(new Error('本地组件不可用：请检查安装与插件 ID。'));
    }
  });
}

const OUTBOX='rituals.audit.pending.';
let eventTail:Promise<unknown>=Promise.resolve();
function eventTask<T>(task:()=>Promise<T>):Promise<T>{
  const result=eventTail.then(task);eventTail=result.catch(()=>{});return result;
}
async function saveEvent(payload:Record<string,unknown>,context:Record<string,unknown>){
  const id=String(payload.event_id),key=OUTBOX+id;
  await chrome.storage.local.set({[key]:{payload,context}});
  const receipt=await callNative('queue_event',payload,context,id) as {persisted?:boolean};
  if(receipt?.persisted!==true)throw new Error('审计未返回本机落盘回执');
  await chrome.storage.local.remove(key);
  return receipt;
}
async function retryEvents(){
  const entries=await chrome.storage.local.get(null);
  for(const [key,value] of Object.entries(entries))if(key.startsWith(OUTBOX)){
    const entry=value as {payload:Record<string,unknown>;context:Record<string,unknown>};
    await saveEvent(entry.payload,entry.context);
  }
  return {persisted:true};
}

function allowed(sender:chrome.runtime.MessageSender):boolean{
  if(sender.id!==chrome.runtime.id)return false;
  const url=sender.url||sender.tab?.url||'';
  return url.startsWith(`chrome-extension://${chrome.runtime.id}/`)||ALLOWED_PAGE.test(url);
}

// Record the explicit launch URL before a same-tab navigation can drop its query.
chrome.tabs.onUpdated?.addListener((tabId,change)=>{
  if(change.url&&ALLOWED_PAGE.test(change.url)&&new URL(change.url).searchParams.has('p4_task'))
    void resolveP4Tab(tabId,change.url).catch(()=>markP4TabFailure(tabId));
});
chrome.tabs.onRemoved?.addListener(tabId=>{void forgetP4Tab(tabId).catch(()=>{});});

chrome.runtime.onMessage.addListener((message:unknown,sender,send)=>{
  if(!allowed(sender)||!message||typeof message!=='object')return;
  const request=message as Record<string,unknown>;
  if(request.type==='RITUALS_P4_BIND'){
    void resolveP4Tab(sender.tab?.id,sender.url,sender.tab?.url)
      .then(task=>send({ok:true,result:{bound:!!task}})).catch(error=>send({ok:false,error:error.message}));
    return true;
  }
  if(request.type==='RITUALS_CAPTURE_PROGRESS'){
    const route=collectionRoutes.get(String(request.token));
    if(route&&sender.tab?.id===route.tabId&&sender.frameId===0&&validStep(request.step)){
      const {phase,completed,total,unit}=request.step;
      // Terminal status comes from the actual capture reply, never from a progress message.
      if(phase!=='done'&&phase!=='error')route.publish({phase,completed,total,unit});
    }
    return;
  }
  if(request.type==='RITUALS_AUDIT_RETRY'){
    void eventTask(retryEvents).then(result=>send({ok:true,result})).catch(error=>send({ok:false,error:error.message}));
    return true;
  }
  if(request.type==='RITUALS_COLLECT_BOTH'){
    void (async()=>{
      if(typeof request.requestId!=='string'||request.requestId.length>80)throw new Error('采集请求编号无效');
      if(!Array.isArray(request.codes)||!request.codes.length||request.codes.length>1000||new Set(request.codes).size!==request.codes.length||request.codes.some(c=>typeof c!=='string'||!/^\d{6,12}$/.test(c)))throw new Error('批次款号无效');
      const p4Task=await resolveP4Tab(sender.tab?.id,sender.url,sender.tab?.url);
      if(p4Task)await confirmP4Task(p4Task);
      const tabs=await chrome.tabs.query({});
      const captures=await Promise.all((['mini_program','wechat_shop'] as const).map(async channel=>{
        const publish=(step:CollectionStep)=>{
          const message={type:'RITUALS_COLLECTION_PROGRESS',requestId:request.requestId,progress:{channel,...step}};
          const delivery=sender.tab?.id?chrome.tabs.sendMessage(sender.tab.id,message):chrome.runtime.sendMessage(message);
          void delivery.catch(()=>{});
        };
        publish({phase:'identity'});
        const candidates=tabs.filter(t=>t.id&&t.url&&(channel==='mini_program'
          ?/^https:\/\/weisas-admin\.baozun\.com\/newframe\/#\/commodity\/(commoditylibrary|price)(?:\?|$)/.test(t.url)
          :/^https:\/\/store\.weixin\.qq\.com\/shop\/goods\/list(?:\?|$)/.test(t.url)));
        const current=candidates.find(t=>t.id===sender.tab?.id);
        const tab=current||(candidates.length===1?candidates[0]:undefined);
        const url=channel==='mini_program'?'https://weisas-admin.baozun.com/newframe/#/commodity/commoditylibrary':'https://store.weixin.qq.com/shop/goods/list';
        try{
          if(!tab?.id)throw new Error(candidates.length?'打开了多个同渠道商品页，无法唯一选择店铺':'请先登录并打开'+(channel==='mini_program'?'小程序商品库':'微信小店商品列表'));
          if(p4Task)await confirmP4Task(p4Task);
          let timer:ReturnType<typeof setTimeout>|undefined;
          const token=crypto.randomUUID();
          collectionRoutes.set(token,{tabId:tab.id,channel,publish});
          try{
            const capture=await Promise.race([chrome.tabs.sendMessage(tab.id,{type:'RITUALS_CAPTURE_BATCH',codes:request.codes,progressToken:token}),
              new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('整批读取超时，请重试')),240000);})]);
            if(!capture||capture.channel!==channel)throw new Error('渠道未返回有效采集回执');
            publish(capture.complete?{phase:'done'}:{phase:'error',error:capture.errors?.join('；')||'读取未完成'});
            return capture;
          }finally{collectionRoutes.delete(token);if(timer)clearTimeout(timer);}
        }catch(error){publish({phase:'error',error:error instanceof Error?error.message:'渠道读取失败'});return {channel,shop_id:'UNVERIFIED',shop_name:'',page_url:url,adapter_version:'batch-0.4.0',
          requested_codes:request.codes,complete:false,items:[],errors:[error instanceof Error?error.message:'渠道读取失败'],captured_at:Date.now()/1000,product_count:0};}
      }));
      if(p4Task)await confirmP4Task(p4Task);
      return captures;
    })().then(result=>send({ok:true,result})).catch(error=>send({ok:false,error:error.message}));
    return true;
  }
  if(request.type==='RITUALS_NATIVE_REQUEST'){
    if(typeof request.op!=='string'||!request.payload||typeof request.payload!=='object'||Array.isArray(request.payload)){
      send({ok:false,error:'无效的本机请求'});return;
    }
    const context=request.context&&typeof request.context==='object'?request.context as Record<string,unknown>:{};
    void (async()=>{
      const payload=request.payload as Record<string,unknown>;
      if(request.op==='p4_prepare_archive'||'archive_task_id' in payload)throw new Error('归档任务只接受 P4 本机绑定');
      if(request.op==='queue_event')return eventTask(()=>saveEvent(payload,context));
      // Resolve before invoking the engine: a rejected or lost binding must
      // never downgrade a platform inspection to an independent local run.
      const p4Task=request.op==='inspect_batch'
        ?await resolveP4Tab(sender.tab?.id,sender.url,sender.tab?.url):null;
      let localPayload=payload;
      if(p4Task){
        const task=await confirmP4Task(p4Task);
        const standard=await callNative('p4_standard_digest',{standard_id:payload.standard_id}) as {p4_standard_sha256?:string};
        if(standard.p4_standard_sha256!==task.standard_sha256)throw new Error('P4 任务与本机确认标准不一致');
        if(task.archive_enabled){
          try{
            await callNative('p4_prepare_archive',{standard_id:payload.standard_id,task_id:p4Task,standard_sha256:task.standard_sha256});
            await registerP4Archive(task,payload.standard_id);
          }catch{
            // The original inspection can still provide its own business result.
          }
          localPayload={...payload,archive_task_id:p4Task};
        }
        // Standard loading can take time. Observe the execution again directly
        // before handing off; this remains a point-in-time check, not a fence.
        await confirmP4Task(p4Task);
      }
      const result=await callNative(request.op as string,localPayload,context);
      if(p4Task)await publishP4Task(p4Task,result);
      return result;
    })().then(result=>send({ok:true,result})).catch(error=>send({ok:false,error:error.message}));
    return true;
  }
  if(request.type==='RITUALS_CAPTURE_CURRENT'){
    void (async()=>{
      const p4Task=await resolveP4Tab(sender.tab?.id,sender.url,sender.tab?.url);
      if(p4Task)await confirmP4Task(p4Task);
      const tab=sender.tab||(await chrome.tabs.query({active:true,currentWindow:true}))[0];
      if(!tab?.id||!tab.url||!ALLOWED_PAGE.test(tab.url))throw new Error('请先打开小程序或微信小店商品页面');
      const expectedCodes=request.expectedCodes;
      if(!Array.isArray(expectedCodes)||expectedCodes.some(code=>typeof code!=='string'))throw new Error('SKU范围无效');
      return chrome.tabs.sendMessage(tab.id,{type:'RITUALS_CAPTURE_READ_ONLY',expectedCodes});
    })().then(result=>send({ok:true,result})).catch(error=>send({ok:false,error:error.message}));
    return true;
  }
});

chrome.action.onClicked.addListener(async tab=>{
  if(!tab.id||!tab.url||!ALLOWED_PAGE.test(tab.url))return;
  await chrome.tabs.sendMessage(tab.id,{type:'RITUALS_TOGGLE_WIDGET'}).catch(()=>{});
});
