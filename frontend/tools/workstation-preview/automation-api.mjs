import {existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {createAutomationEngine} from './automation-engine.mjs';
import {createPlanReminders} from './plan-reminders.mjs';
import {searchPreviewAssets} from './asset-preview.mjs';

const target={brand:'demo-assets',application:'demo-assets-search',action:'asset.search'};
const publicTemplate={id:'sample-search',name:'按货号查询示例素材',shared:true,skus:['DEMO-01']};
const invalid=(status,message)=>Object.assign(new Error(message),{status});
function skuList(values){
  if(!Array.isArray(values)||!values.length||values.length>50||!values.every(x=>typeof x==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(x)))throw invalid(422,'请填写一至五十个有效货号。');
  const skus=values.map(x=>x.toUpperCase());
  if(new Set(skus).size!==skus.length)throw invalid(422,'同一批次不能重复提交相同货号。');
  return skus;
}
async function readBody(req){
  let size=0;const chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>16000)throw invalid(413,'输入过大。');chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks));}catch{throw invalid(400,'请求格式无效。');}
}

export function createAutomationApi({storePath,owner,hasGrant,isAdmin=false,sharedPath=storePath+'.shared.json',search=searchPreviewAssets}){
  const settings=storePath+'.templates.json';
  let state=existsSync(settings)?JSON.parse(readFileSync(settings,'utf8')):{templates:[],submissions:[]};
  function save(next){
    const temp=settings+'.'+randomUUID()+'.tmp';
    writeFileSync(temp,JSON.stringify(next),'utf8');renameSync(temp,settings);state=next;
  }
  const reminders=createPlanReminders({storePath:storePath+'.reminders.json',owner});
  const shared=()=>existsSync(sharedPath)?JSON.parse(readFileSync(sharedPath,'utf8')):[];
  const granted=(actor,row)=>actor===owner && Object.entries(target).every(([k,v])=>row[k]===v) && hasGrant(owner,row);
  const engine=createAutomationEngine({storePath,authorize:granted,execute:async(actor,row)=>{
    const {results}=await search(row.inputRef);
    if(!results.length)return {status:'FAILED',result:{message:'该货号未找到素材。',count:0}};
    return {status:'SUCCEEDED',result:{count:results.length,files:results.map(x=>x.filename)}};
  }});
  const tick=async()=>{reminders.deliver(engine.list(owner));await engine.tick();reminders.deliver(engine.list(owner));};
  const timer=setInterval(()=>tick().catch(()=>console.error('计划调度暂不可用。')),500);
  timer.unref();
  function snapshot(){
    return {reminders:reminders.list(),templates:[publicTemplate,...shared(),...state.templates],plans:engine.list(owner).map(row=>({
      id:row.id,sku:row.inputRef,dueAt:row.dueAt,status:row.status,message:row.notice || row.result?.message,
      finishedAt:row.finishedAt??null,timing:row.timing,result:row.result,batchId:row.batchId,requiresApproval:row.requiresApproval,
    }))};
  }
  async function handle(req,res,url,json,{signedOut,denied}){
    if(url.pathname!=='/api/workstation/automation')return false;
    try{
      if(signedOut||denied||!await granted(owner,target))throw invalid(signedOut?401:403,'当前账号无权使用该工作流。');
      if(req.method==='GET'){json(snapshot());return true;}
      if(req.method!=='POST')throw invalid(405,'请求方式无效。');
      const body=await readBody(req);
      if(!body||typeof body!=='object')throw invalid(422,'输入无效。');
      if(body.operation==='schedule'){
        const skus=skuList(body.skus);
        if(typeof body.requestId!=='string'||!/^[\w-]{1,80}$/.test(body.requestId)||typeof body.dueAt!=='string'||!/(Z|[+-]\d\d:\d\d)$/.test(body.dueAt)||!Number.isFinite(Date.parse(body.dueAt))||
          (body.requiresApproval!==undefined && typeof body.requiresApproval!=='boolean'))throw invalid(422,'日期或提交编号无效。');
        const runMode=body.runMode===undefined?'scheduled':body.runMode;
        if(!['now','scheduled'].includes(runMode))throw invalid(422,'执行方式无效。');
        const dueAt=new Date(body.dueAt).toISOString(),requiresApproval=body.requiresApproval===true;
        const remindAt=body.remindAt || null;
        if(remindAt && (typeof remindAt!=='string'||!/(Z|[+-]\d\d:\d\d)$/.test(remindAt)||!Number.isFinite(Date.parse(remindAt))||Date.parse(remindAt)>Date.parse(dueAt)))throw invalid(422,'提醒时间须早于或等于执行时间。');
        const fingerprint=JSON.stringify([skus,dueAt,requiresApproval,remindAt,...(runMode==='now'?['now']:[])]);
        const old=state.submissions.find(x=>x.id===body.requestId);
        if(old && old.fingerprint!==fingerprint)throw invalid(409,'原提交编号已用于另一项计划。');
        const acceptedAt=old?.acceptedAt??new Date().toISOString();
        if(!old)save({...state,submissions:[...state.submissions,{id:body.requestId,fingerprint,acceptedAt}]});
        for(const [index,inputRef] of skus.entries()){
          const requestId=createHash('sha256').update(JSON.stringify([owner,body.requestId,index])).digest('hex').slice(0,32);
          const row=engine.create(owner,{...target,inputRef,dueAt:runMode==='now'?acceptedAt:dueAt,runMode,requiresApproval,requestId,batchId:body.requestId});
          if(remindAt)reminders.record(row.id,remindAt);
        }
      }else if(body.operation==='saveTemplate'){
        const skus=skuList(body.skus),name=typeof body.name==='string'?body.name.trim():'';
        if(!name||name.length>80)throw invalid(422,'请填写模板名称。');
        const existing=state.templates.find(x=>x.name===name);
        if(existing && JSON.stringify(existing.skus)!==JSON.stringify(skus))throw invalid(409,'已有同名模板。');
        if(!existing)save({...state,templates:[...state.templates,{id:randomUUID(),name,skus,shared:false}]});
      }else if(body.operation==='publishTemplate'){
        if(!isAdmin)throw invalid(403,'仅管理员可发布公共模板。');
        const own=state.templates.find(t=>t.id===body.id);
        const skus=skuList(own?.skus ?? body.skus);
        const name=own?.name ?? (typeof body.name==='string'?body.name.trim():'');
        if(!name||name.length>80)throw invalid(422,'请填写模板名称。');
        const items=shared(),exists=items.find(t=>t.name===name);
        if(exists && JSON.stringify(exists.skus)!==JSON.stringify(skus))throw invalid(409,'公共模板名称已使用。');
        if(!exists){
          const tmp=sharedPath+'.tmp';
          writeFileSync(tmp,JSON.stringify([...items,{id:randomUUID(),name,skus,shared:true}]),'utf8');
          renameSync(tmp,sharedPath);
        }
      }else if(body.operation==='deleteTemplate'){
        if(body.id===publicTemplate.id || shared().some(t=>t.id===body.id))throw invalid(403,'公共模板不可删除。');
        if(!state.templates.some(t=>t.id===body.id))throw invalid(404,'找不到个人模板。');
        save({...state,templates:state.templates.filter(t=>t.id!==body.id)});
      }else if(['approve','cancel'].includes(body.operation)){
        if(!engine.list(owner).some(row=>row.id===body.id))throw invalid(404,'找不到计划。');
        engine[body.operation](owner,body.id);
      }else throw invalid(422,'未知操作。');
      json(snapshot());
    }catch(error){const status=Number(error.status||error.statusCode)||503;json({detail:status>=500?'计划服务暂时无法完成请求。':error.message},status);}
    return true;
  }
  handle.timingRows=()=>snapshot().plans;
  handle.close=()=>clearInterval(timer);
  return handle;
}