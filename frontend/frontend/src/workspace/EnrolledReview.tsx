import { useEffect, useRef, useState } from 'react';
import { encodedFile, reviewRequest, saveReviewFile, type Shop } from './reviewEnrollment';
import { referenceId } from '../api/p4';

const columbiaModes:Record<string,string>={'fixed-price':'一口价 · 标准列',legacy:'限时折扣 · 两表',membership:'满减满折',direct:'限时折扣 · 四表直降','fixed-price-custom':'一口价 · 自选列'};
const rapidoModes:Record<string,string>={price:'调价与促销时段',listing_before:'上架前复核',listing_after:'上架后复核',coupon:'优惠券核对'};
const roles:Record<string,string>={brand:'品牌原表',platform:'平台导出表',second:'第二份品牌表',master:'商品大表',price:'调价标准表',time:'促销时间表',rules:'上架规则表',original:'原始商品表',listing:'上架标准表',commission:'佣金表',follow:'跟随规则表'};
const statuses:Record<string,string>={PASS:'一致',FAIL:'发现差异',INCOMPLETE:'资料不完整',UNKNOWN:'待核对',PREPARED:'已保存标准',AWAITING_ORIGINAL:'等待原表',COMPLETED:'已完成'};
const textFields:Record<string,string>={brand_sheet:'品牌工作表名称',brand_price_column:'品牌价格列（如 D）',platform_price_column:'平台价格列（如 F）',second_sheet:'第二份品牌表工作表名称',second_price_header:'第二份品牌表价格表头'};
type Row={status?:string;style?:string;sku?:string;row?:number;brand_row?:number;platform_row?:number};
type Task={task_id:string;brand_id:string;application_id:string;employee_id:string;shop_id:string;tool:string;operation:string;state:string;standard_sha256:string;capture_sha256?:string;
  parameters?:{mode?:string};result?:{status?:string;outcome?:string;records?:Row[]};file_archive?:{output?:{files?:{file_id:string;name:string}[]}};coupon_checks?:Record<string,string>;coupon_review_revision?:number;coupon_reviews?:Record<string,{status:string}>};
type Packet={task_id:string;standard_sha256:string;operation:string;coupon_ids:string[]};
const colFiles:Record<string,string[]>={membership:['brand','platform','master'],direct:['brand','second','platform','master']};
const rapFiles:Record<string,string[]>={price:['price','time'],listing_before:['rules','original'],listing_after:['listing','price','commission','follow'],coupon:[]};
const selectedFields:Record<string,string[]>={membership:['brand_sheet'],direct:['brand_sheet','second_sheet','brand_price_column','second_price_header'],'fixed-price-custom':['brand_sheet','brand_price_column','platform_price_column'],'fixed-price':['brand_sheet']};

function WorkbookPreview({values}:{values:Record<string,unknown>}) {
  const groups:[string,unknown][] = values.platform_selection
    ? [['平台导出表',values.platform_selection],['品牌原表',values.brand_selection]]
    : values.source1_saved_sap ? [['第一份品牌表',values.source1_saved_sap],['第二份品牌表',values]] : [['品牌原表',values]];
  const labels:Record<string,string>={sheet:'工作表',header_row:'表头行',header:'价格表头',column:'价格列',price_column:'价格列',rows:'数据行数',visible_rows:'参与核对行数',hidden_rows_excluded:'已排除隐藏行数',invalid_prices:'无效价格数',distinct_codes:'商品编码数',invalid_codes:'无效编码数',formula_rows:'含公式行数',invalid_saved_results:'无效公式结果数'};
  return <details open><summary>核对工作表与列</summary>{groups.map(([name,value])=>{
    if(!value || typeof value!=='object')return null;
    const selection=value as Record<string,unknown>;
    return <section key={name}><h4>{name}</h4><dl>
      {Object.entries(labels).flatMap(([key,label])=>{
        const field=selection[key];
        return typeof field==='number'||typeof field==='string'?[<div key={key}><dt>{label}</dt><dd>{field}</dd></div>]:[];
      })}
      {selection.header_columns && typeof selection.header_columns==='object' ? Object.entries(selection.header_columns).map(([header,column])=>typeof column==='string'&&<div key={header}><dt>{header}</dt><dd>{column} 列</dd></div>):null}
    </dl></section>;
  })}</details>;
}
export default function EnrolledReview({shops,employee,actions,onDenied}:{shops:Shop[];employee:string;actions:string[];onDenied:(error:unknown)=>void}){
  const first=shops[0], col=first.tool==='columbia', modes=col?columbiaModes:rapidoModes;
  const [mode,setMode]=useState(Object.keys(modes)[0]),[shop,setShop]=useState(shops.length===1?first.shop_id:'');
  const [task,setTask]=useState<Task|null>(null),[packet,setPacket]=useState<Packet|null>(null),[file,setFile]=useState<File|null>(null);
  const [history,setHistory]=useState<Task[]>([]),[version,refresh]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [preview,setPreview]=useState<{hash:string;values:Record<string,unknown>}|null>(null);
  const [recovering,setRecovering]=useState<Task|null>(null);
  const formRef=useRef<HTMLFormElement>(null);
  const [coupon,setCoupon]=useState(''),[decision,setDecision]=useState('pending'),[note,setNote]=useState('');
  const requestKey=useRef(''),active=useRef<AbortController|null>(null);
  const id=first.application_id,brand=first.brand_id,tool=first.tool;
  const query=new URLSearchParams({brand_id:brand,application_id:id}).toString();
  const canWrite=['view','execute','file.upload'].every(action=>actions.includes(action));
  const scoped=(t:Task)=>t && /^[a-f0-9]{32}$/.test(t.task_id) && t.brand_id===brand && t.application_id===id && t.employee_id===employee && t.tool===tool && shops.some(s=>s.shop_id===t.shop_id);
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    const c=new AbortController();
    reviewRequest('tasks?'+query,c.signal).then(data=>{
      if(!Array.isArray(data?.items)||!data.items.every(scoped))throw Error('任务记录与当前品牌或员工不符。');
      if(!c.signal.aborted)setHistory(data.items);
    }).catch(e=>{if(!c.signal.aborted){onDenied(e);setError(e.message);}});
    return ()=>c.abort();
  },[query,employee,version,onDenied]);
  async function run(fn:(s:AbortSignal)=>Promise<void>){
    if(active.current)return;
    const c=new AbortController();active.current=c;setBusy(true);setError('');
    try{await fn(c.signal);}catch(e){if(!c.signal.aborted){onDenied(e);setError(e instanceof Error?e.message:'操作未确认，请从最近任务查回。');}}
    finally{if(!c.signal.aborted){active.current=null;setBusy(false);}}
  }
  function show(data:Task,expected?:string){
    if(!scoped(data)||(expected&&data.task_id!==expected))throw Error('返回的任务与当前选择不符。');
    setTask(data);setRecovering(null);setPacket(null);setFile(null);setCoupon('');setNote('');
  }
  function issue(data:Packet,expected?:Task|null){
    if(!/^[a-f0-9]{32}$/.test(data?.task_id)||!/^[a-f0-9]{64}$/.test(data.standard_sha256)||!Object.hasOwn(rapidoModes,data.operation)||
      !Array.isArray(data.coupon_ids)||(expected && (data.task_id!==expected.task_id || data.standard_sha256!==expected.standard_sha256 || data.operation!==expected.operation)))throw Error('采集单与所选任务不符。');
    setPacket(data);setRecovering(null);setFile(null);
  }
  function resumeWithFiles(target:Task) {
    const saved=col?target.parameters?.mode:target.operation;
    if(!saved || !Object.hasOwn(modes,saved)){setError('无法识别原任务的复核项目。');return;}
    setRecovering(target);setShop(target.shop_id);setMode(saved);setPacket(null);setPreview(null);setError('');
    requestKey.current='';formRef.current?.reset();formRef.current?.scrollIntoView?.({block:'start'});
  }
  async function submit(form:HTMLFormElement,signal:AbortSignal){
    const values=new FormData(form), names=col?(colFiles[mode]??['brand','platform']):rapFiles[mode];
    const payload:Record<string,unknown>={mode},files:Record<string,{name:string;base64:string}>={};
    for(const role of names){
      const value=values.get(role);
      if(value instanceof File && value.name){
        const base64=await encodedFile(value);
        if(col)payload[role+'_xlsx']=base64;else files[role]={name:value.name,base64};
      }
    }
    requestKey.current ||= crypto.randomUUID();
    const storeQuery=new URLSearchParams({brand_id:brand,shop_id:shop}).toString();
    if(col){
      for(const name of selectedFields[mode]??[]){const v=String(values.get(name)??'').trim();if(v)payload[name]=v;}
      if(['legacy','fixed-price'].includes(mode))payload.all_sizes_confirmed=values.get('all_sizes')==='on';
      else if(!preview){
        const data=await reviewRequest('columbia/preview?'+storeQuery,signal,payload);
        if(!/^[a-f0-9]{64}$/.test(data?.preview_sha256)|| !data.preview || typeof data.preview!=='object')throw Error('表头预览无效。');
        if(!signal.aborted)setPreview({hash:data.preview_sha256,values:data.preview});return;
      }else{payload.preview_sha256=preview.hash;payload.selection_confirmed=true;}
      const data=await reviewRequest(recovering?'columbia/tasks/'+recovering.task_id+'/resume':'columbia/tasks?'+storeQuery,signal,payload,recovering?undefined:requestKey.current);
      if(!signal.aborted)show(data,recovering?.task_id);
    }else{
      const standard:Record<string,unknown>={operation:mode,files};
      if(mode==='coupon')standard.coupon_ids=String(values.get('coupons')).trim().split(/[，,\s]+/);
      const size=values.get('size_mode');if(size)standard.size_mode=size;
      const data=recovering?await reviewRequest('rapido/tasks/'+recovering.task_id+'/resume',signal,standard)
        :await reviewRequest('rapido/tasks',signal,{brand_id:brand,application_id:id,shop_id:shop,standard},requestKey.current);
      if(!signal.aborted){issue(data,recovering);setTask(null);}
    }
    if(!signal.aborted)refresh(v=>v+1);
  }
  return <section className="daily-workspace"><h3>{col?'哥伦比亚商品复核':'RAPIDO 商品复核'}</h3>
    {canWrite&&<form ref={formRef} onChange={()=>{requestKey.current='';setPreview(null);}} onSubmit={event=>{event.preventDefault();const form=event.currentTarget;void run(s=>submit(form,s));}}>
      <fieldset className="daily-inputs" disabled={busy}><legend>{recovering?'补交原任务资料 · '+recovering.task_id.slice(-8):'创建任务'}</legend>
      {recovering&&<><p>请选择该任务原先使用的文件和字段。</p><button type="button" onClick={()=>{setRecovering(null);setPreview(null);requestKey.current='';formRef.current?.reset();}}>退出补交</button></>}
      <label>店铺<select required disabled={!!recovering} value={shop} onChange={e=>setShop(e.target.value)}><option value="">选择店铺</option>{shops.map(s=><option key={s.shop_id} value={s.shop_id}>{s.label}</option>)}</select></label>
      <label>复核项目<select disabled={!!recovering} value={mode} onChange={e=>setMode(e.target.value)}>{Object.entries(modes).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
      {(col?(colFiles[mode]??['brand','platform']):rapFiles[mode]).map(role=><label key={mode+role}>{roles[role]}<input name={role} type="file" accept={role==='rules'?'.xlsx,.xls':'.xlsx'} required={col||role==='rules'}/></label>)}
      {col&&(selectedFields[mode]??[]).map(name=><label key={mode+name}>{textFields[name]}<input name={name} required={mode!=='fixed-price'} defaultValue={name==='brand_sheet'?'商品清单':''}/></label>)}
      {col&&['legacy','fixed-price'].includes(mode)&&<label><input type="checkbox" name="all_sizes"/>已核对全部尺码范围</label>}
      {!col&&mode==='coupon'&&<label>优惠券编号（多个用逗号隔开）<input name="coupons" required/></label>}
      {!col&&mode==='listing_before'&&<label>尺码规则<select name="size_mode"><option value="">按标准表</option><option value="new">新版</option><option value="old">旧版</option></select></label>}
      {preview&&<WorkbookPreview values={preview.values}/>}
      <button className="daily-primary">{col&&!['legacy','fixed-price'].includes(mode)&&!preview?'预览原表范围':recovering?'补交并继续原任务':col?preview?'确认预览并复核':'提交原表并复核':'保存标准并创建任务'}</button></fieldset></form>}
    {error&&<p role="alert">{error}</p>}{busy&&<p role="status">正在处理…</p>}
    <section className="daily-history"><header><h4>我的最近任务</h4><button disabled={busy} onClick={()=>refresh(v=>v+1)}>刷新</button></header>
      {history.length?<ul>{history.map(t=><li key={t.task_id}><button disabled={busy} onClick={()=>void run(async s=>{const data=await reviewRequest('tasks/'+t.task_id,s);if(!s.aborted)show(data,t.task_id);})}>{modes[t.operation]??'商品复核'} · {t.task_id.slice(-8)}</button></li>)}</ul>:<p>暂无已读取的任务。</p>}</section>
    {task&&<section className="daily-result"><h4>任务 {task.task_id.slice(-8)}</h4><p>{statuses[task.result?.status??task.result?.outcome??task.state]??'待核对'}</p>
      {!!task.result?.records?.length && <details><summary>查看逐行复核结果</summary><ul>{task.result.records.map((r,i)=><li key={i}>原表行 {r.brand_row??r.row??'待核对'} · 平台行 {r.platform_row??'待核对'} · {r.status}</li>)}</ul></details>}
      {actions.includes('file.download')&&task.file_archive?.output?.files?.filter(f=>referenceId(f.file_id)).map(f=><button key={f.file_id} disabled={busy} onClick={()=>void run(async s=>{
        const path='tasks/'+task.task_id+'/files/'+encodeURIComponent(f.file_id);
        const ticket=await reviewRequest(path+'/access-authorizations',s,{});
        if(!referenceId(ticket.authorization_id))throw Error('无法核对文件授权。');
        const response=await fetch('/api/p4/v1/'+path+'?'+new URLSearchParams({authorization_id:ticket.authorization_id}),{credentials:'same-origin',cache:'no-store',redirect:'error',signal:s});
        if(!response.ok)throw Error('文件读取失败，请重新核对权限。');
        const blob=await response.blob();if(!s.aborted)saveReviewFile(blob,f.name);
      })}>下载复核明细</button>)}
      {!col&&canWrite&&!task.result&&<button disabled={busy} onClick={()=>void run(async s=>{const data=await reviewRequest('rapido/tasks/'+task.task_id+'/resume',s,undefined,undefined,'POST');if(!s.aborted)issue(data,task);})}>取回原任务采集单</button>}
      {canWrite&&!task.result&&<button disabled={busy} onClick={()=>resumeWithFiles(task)}>补交原任务资料</button>}
      {canWrite&&task.coupon_checks&&<form onSubmit={e=>{e.preventDefault();void run(async s=>{
        const data=await reviewRequest('rapido/tasks/'+task.task_id+'/coupon-reviews',s,{standard_sha256:task.standard_sha256,capture_sha256:task.capture_sha256,
          expected_revision:task.coupon_review_revision,reviews:[{coupon_id:coupon,status:decision,note}]});if(!s.aborted)show(data,task.task_id);
      });}}><fieldset disabled={busy}><legend>优惠券人工复核</legend><label>优惠券<select required value={coupon} onChange={e=>setCoupon(e.target.value)}><option value="">选择优惠券</option>{Object.entries(task.coupon_checks).map(([k,v])=><option key={k} value={k}>{k} · {statuses[v]??'待核对'}</option>)}</select></label>
      <label>核对意见<select value={decision} onChange={e=>setDecision(e.target.value)}><option value="pending">待核对</option><option value="passed">已核对通过</option><option value="problem">有问题</option></select></label><label>备注<input maxLength={500} value={note} onChange={e=>setNote(e.target.value)}/></label><button>保存意见</button></fieldset></form>}
    </section>}
    {canWrite && packet && <section className="daily-result"><h4>{rapidoModes[packet.operation]} · {packet.task_id.slice(-8)}</h4>
      {packet.operation==='coupon'&&<><p>将采集单载入 RAPIDO 员工插件，采集指定券的详情。</p><button onClick={()=>saveReviewFile(new Blob([JSON.stringify(packet)],{type:'application/json'}),'rapido-'+packet.task_id+'.json')}>下载优惠券采集单</button></>}
      <label>{packet.operation==='coupon'?'员工插件采集文件（JSON）':packet.operation==='listing_before'?'待核对的处理后原表':'平台导出的原表'}<input key={packet.task_id} type="file" accept={packet.operation==='coupon'?'.json':'.xlsx'} onChange={e=>setFile(e.target.files?.[0]??null)}/></label>
      <button disabled={busy||!file} onClick={()=>void run(async s=>{
        if(!file)return;
        let body;if(packet.operation==='coupon'){if(file.size>10*1024*1024)throw Error('采集文件超过 10 MiB。');body=JSON.parse(await file.text());if(body?.task_id!==packet.task_id||body.standard_sha256!==packet.standard_sha256)throw Error('采集文件属于其他任务。');}
        else body={task_id:packet.task_id,standard_sha256:packet.standard_sha256,files:{[packet.operation==='listing_before'?'processed':'backend']:{name:file.name,base64:await encodedFile(file)}}};
        const data=await reviewRequest('rapido/tasks/'+packet.task_id+'/captures',s,body);if(!s.aborted){show(data,packet.task_id);refresh(n=>n+1);}
      })}>提交资料并核对</button></section>}
  </section>;
}
