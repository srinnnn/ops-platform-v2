import {TOOL} from './collector-brand.js';
import {collectorContext,submitCapture} from './brand-capture.js';
import {PlatformCapture} from './collector-source.js';
import {renderCouponReview} from './collector-view.js';
const $=id=>document.getElementById(id), names={price:'调价复核',listing_before:'上架前复核',listing_after:'上架后复核',web:'网页日期与参考文案复核',coupon:'优惠券复核'};
let context, busy=false;
const taskId=new URL(location.href).searchParams.get('p4_task');
function log(message){$('events').textContent+=new Date().toLocaleString('zh-CN')+' '+message+'\n';}
function message(type,extra={}){return new Promise((resolve,reject)=>chrome.runtime.sendMessage({target:'p4-collector',type,task_id:taskId,...extra},reply=>{
  if(chrome.runtime.lastError||!reply?.ok)reject(Error(reply?.error||'采集状态未确认，请从原任务恢复'));else resolve(reply.value);
}));}
function show(task){$('result').hidden=false;$('summary').textContent='中台复核：'+({PASS:'通过',FAIL:'未通过',INCOMPLETE:'复核不完整'}[task.review_result?.outcome]||'结果待确认');$('status').textContent='采集已回传，中台任务已保存。';}
function renderCoupon(state){
  $('status').textContent=state.phase||'采集状态待确认';$('events').textContent=(state.logs||[]).join('\n');
  if(state.receipt)show(state.receipt);
  $('pause').hidden=state.mode!=='running';$('resume').hidden=state.mode!=='paused';$('retry').hidden=!(state.issues?.length);
  $('result').hidden=!state.platform?.coupon_state?.records?.length;
  renderCouponReview($('reviews'),state,packet=>run(async()=>{const task=await message('SAVE_REVIEW',packet);const latest=await message('STATE');renderCoupon({...latest,receipt:task});}));
  if(state.finished){$('controls').hidden=true;$('status').textContent='人工复核已保存，采集任务已结束。';}
}
async function run(action){if(busy)return;busy=true;$('run').disabled=true;try{await action();}catch(e){$('status').textContent=e.message;log(e.message);}finally{busy=false;$('run').disabled=false;}}
async function init(){
  if(!taskId||!/^[A-Za-z0-9_-]{1,128}$/.test(taskId))throw Error('请从中台已派发的任务打开采集页。');
  context=await collectorContext(TOOL,taskId);if(!context||!Object.hasOwn(names,context.operation))throw Error('采集任务类型未确认');
  if(TOOL==='columbia'&&!['web','coupon'].includes(context.operation))throw Error('本任务由中台处理，无需员工机采集。');
  $('title').textContent=names[context.operation];$('brand').textContent=TOOL==='rapido'?'RAPIDO 任务采集':'哥伦比亚任务采集';
  if(typeof document!=='undefined')document.title=$('brand').textContent+' · '+names[context.operation]+' · 员工工作站';
  $('controls').hidden=false;$('status').textContent='任务已确认，请选择本次采集来源。';
  if(TOOL==='rapido'&&context.operation==='coupon'){
    $('run').onclick=()=>run(async()=>{await message('START');renderCoupon(await message('STATE'));});
    for(const [id,type]of [['refresh','STATE'],['pause','PAUSE'],['resume','RESUME'],['retry','RETRY']])$(id).onclick=()=>run(async()=>{await message(type);renderCoupon(await message('STATE'));});
    renderCoupon(await message('STATE'));return;
  }
  if(TOOL==='rapido'){
    const label=document.createElement('label');label.textContent=context.operation==='listing_before'?'选择原流程已处理的商品表':'选择后台商品导出表';
    const file=document.createElement('input');file.type='file';file.accept='.xlsx,.xls';file.id='capture-file';label.append(file);$('source').append(label);
    $('run').textContent='上传采集文件';$('run').onclick=()=>run(async()=>show(await submitCapture(context,{collection_complete:true,files:{[context.operation==='listing_before'?'processed':'backend']:file.files[0]}})));
  }else{
    let stopped=false;
    $('stop').onclick=()=>{stopped=true;$('stop').disabled=true;$('status').textContent='正在停止采集，已采集部分将保留，请从原任务继续。';};
    const label=document.createElement('label');label.textContent='选择已登录的微盟后台标签页';const select=document.createElement('select');select.id='source-tab';label.append(select);$('source').append(label);
    for(const tab of await chrome.tabs.query({url:'https://master.weimob.com/*'})){const option=document.createElement('option');option.value=tab.id;option.textContent=tab.title||tab.url;select.append(option);}
    $('run').onclick=()=>run(async()=>{
      if(!select.value)throw Error('请选择已登录的微盟后台标签页');
      stopped=false;$('stop').hidden=false;$('stop').disabled=false;
      try{
        const capture=new PlatformCapture(context,{event:async(name)=>log(name),stopped:()=>stopped,confirm:()=>collectorContext('columbia',taskId)});
        await capture.collect(Number(select.value));show(await capture.upload(submitCapture));
      }finally{$('stop').hidden=true;}
    });
  }
  $('refresh').onclick=()=>location.reload();
}
init().catch(error=>{$('controls').hidden=true;$('status').textContent=error.message;});
