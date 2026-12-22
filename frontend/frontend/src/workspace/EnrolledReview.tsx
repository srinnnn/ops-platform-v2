import ReviewContinue from './ReviewContinue';
import './three-brand-review.css';
import {useReviewComputer} from './ReviewComputerChoice';
import {TaskStepNotApplied} from '../api/taskStepFailure';
import {prepareReviewTask,confirmReviewTask,ReviewNoticeCorrection,type ReviewFlow} from './reviewTaskSubmission';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { encodedFile, reviewRequest, saveReviewFile, type Shop } from './reviewEnrollment';
import { referenceId } from '../api/p4';
import { ApiError, coreRequest } from '../api/core';
import {couponStartStatus,isBrowserCoupon} from '../api/couponReviewStart';
import { pilotScope, pilotLaunchUrl } from './pilotHandoff';

const columbiaModes:Record<string,string>={'fixed-price':'一口价 · 标准列',legacy:'限时折扣 · 两表',membership:'满减满折',direct:'限时折扣 · 四表直降','fixed-price-custom':'一口价 · 自选列',web:'网页日期与参考文案复核',coupon:'优惠券复核'};
const rapidoModes:Record<string,string>={price:'调价与促销时段',listing_before:'上架前复核',listing_after:'上架后复核',coupon:'优惠券核对'};
const roles:Record<string,string>={brand:'品牌原表',platform:'平台导出表',second:'第二份品牌表',master:'商品大表',price:'调价标准表',time:'促销时间表',rules:'上架规则表',original:'原始商品表',listing:'上架标准表',commission:'佣金表',follow:'跟随规则表'};
const statuses:Record<string,string>={PASS:'一致',FAIL:'发现差异',INCOMPLETE:'资料不完整',UNKNOWN:'待核对',PREPARED:'已保存标准',AWAITING_ORIGINAL:'等待原表',COMPLETED:'已完成',pending:'待人工核对',passed:'已人工通过',problem:'人工确认有问题',stale:'资料已变更，请重新核对',match:'一致',different:'不一致',unknown:'待确认'};
const taskStates:Record<string,string>={
  SCHEDULED:'已排期，到计划时间后开始处理。',CLAIMED:'员工客户端已领取，请在原电脑查看进度。',
  RUNNING:'正在执行，请等待复核结果。',WAITING_FOR_USER:'等待本人确认，请在原电脑按员工客户端提示继续。',
  AUTH_EXPIRED:'登录已过期，请在原电脑重新登录后继续。',UPLOAD_PENDING:'正在上传采集资料，请保持原电脑在线。',
  VALIDATING:'已收到采集资料，正在核验结果。',ARCHIVE_PENDING:'结果已收到，正在归档。',
  UNKNOWN:'结果待确认，请保留原任务，勿重复提交。',OUTCOME_UNKNOWN:'结果待确认，请保留原任务，勿重复提交。',
  CANCEL_REQUESTED:'正在取消，请等待确认。',CLEANUP_PENDING:'正在清理，请等待确认。',CANCELLED:'已取消。',EXPIRED:'任务已过期。',
  FAILED:'执行失败，请核对原任务资料。',EXECUTION_COMPLETED:'执行完成。',SUCCEEDED:'已完成。',
};
const textFields:Record<string,string>={brand_sheet:'品牌工作表名称',brand_price_column:'品牌价格列（如 D）',platform_price_column:'平台价格列（如 F）',second_sheet:'第二份品牌表工作表名称',second_price_header:'第二份品牌表价格表头',sheet:'品牌工作表名称',column:'JDE Style 列（如 A）',year:'排期年份'};
type Row=Record<string,unknown>;
type Task={task_id:string;brand_id:string;application_id:string;employee_id:string;shop_id:string;tool:string;operation:string;state:string;standard_sha256:string;capture_sha256?:string;execution_id?:string;
  scheduled_for?:string;schedule_id?:string;execution_state?:string;closure_state?:string;chrome_rapido_coupon?:true;
  coupon_review_pending?:boolean;coupon_review_locked?:boolean;review_outcome?:string;
  standard_files?:{role:string;name:string}[];parameters?:{mode?:string};result?:Record<string,unknown>&{status?:string;outcome?:string};review_result?:{result_sha256?:string};issue_handling_revision?:number;issue_handling?:Record<string,{handled:boolean;time:string;reason:string;originalStatus:string}>;file_archive?:{output?:{files?:{file_id:string;name:string}[]}};coupon_checks?:Record<string,string>;coupon_review_revision?:number;coupon_reviews?:Record<string,{status:string}>};
function canReviewCoupon(task:Task){
  return task.chrome_rapido_coupon===true&&isBrowserCoupon(task,task.operation)&&task.tool==='rapido'&&
    task.state==='RUNNING'&&task.execution_state==='RUNNING'&&task.coupon_review_pending===false&&task.coupon_review_locked===false&&
    /^[a-f0-9]{64}$/.test(task.capture_sha256??'')&&Number.isSafeInteger(task.coupon_review_revision)&&
    (task.coupon_review_revision??-1)>=0&&Object.keys(task.coupon_checks??{}).length>0;
}
function reviewStatus(task:Task,clientTask:boolean,start?:string){
  if(task.chrome_rapido_coupon===true){
    if(task.state==='COMPLETED'){
      const result=task.review_outcome??task.result?.outcome;
      if(task.execution_state==='EXECUTION_COMPLETED'&&task.closure_state==='RECEIVED'&&
          task.coupon_review_locked===true&&task.coupon_review_pending===false&&(result==='PASS'||result==='FAIL'))
        return '已归档，浏览器已结束采集。'+(result==='PASS'?'核对一致。':'发现差异，请查看复核明细。');
      return '复核结果或归档回执待确认，请保留原任务。';
    }
    if(['UNKNOWN','OUTCOME_UNKNOWN','CANCELLED','EXPIRED','FAILED'].includes(task.state))return taskStates[task.state];
    if(task.state==='ARCHIVE_PENDING')return task.coupon_review_pending===true?'复核意见归档待确认，请保留原任务。':'采集结果归档待确认，请保留原任务。';
    if(task.coupon_review_locked===true)return '复核意见已锁定，正在核实归档回执。';
    if(canReviewCoupon(task)){
      const checks=Object.values(task.coupon_checks!);
      const pending=checks.filter(status=>!['passed','problem'].includes(status)).length;
      return pending?'已采集 '+checks.length+' 张优惠券，待人工核对 '+pending+' 张。':'已逐张核对，请保持浏览器插件在线，等待归档确认。';
    }
    return taskStates[task.state]??'浏览器采集结果待核实，请在原任务查看进度。';
  }
  if(start&&start!=='MANUAL'){
    return ({AUTO:'已登记自动执行，等待指定设备领取。',STORE_BUSY:'店铺正在执行其他任务，请等待本单接单。',
      AUTHORIZED:'已确认执行设备，正在等待采集。',EXPIRED:'执行授权已过期，请核对原任务。',CHECKING:'正在核实原任务的执行方式…'} as Record<string,string>)[start]??
      '原任务的执行方式待核实，请勿重复提交。';
  }
  if(task.state==='QUEUED')return clientTask?'等待员工客户端采集。':'等待系统复核，无需打开员工客户端。';
  const result=task.result?.status??task.result?.outcome;
  if(result&&['COMPLETED','SUCCEEDED','EXECUTION_COMPLETED','INCOMPLETE','PREPARED'].includes(task.state))
    return statuses[result]??'结果待确认，请核对复核明细。';
  return taskStates[task.state]??statuses[task.state]??'结果待确认，请保留原任务，勿重复提交。';
}
type Packet={task_id:string;standard_sha256:string;operation:string;coupon_ids:string[]};
type GeneratedProducts={task_id:string;standard_sha256:string;generated:{sheets:{name:string;rows:unknown[][]}[];issues:Row[];count:number;sizeMode:string};processed:{name:string;base64:string}};
const colFiles:Record<string,string[]>={membership:['brand','platform','master'],direct:['brand','second','platform','master'],web:['brand'],coupon:['brand']};
const rapFiles:Record<string,string[]>={price:['price','time'],listing_before:['rules','original'],listing_after:['listing','price','commission','follow'],coupon:[]};
const selectedFields:Record<string,string[]>={membership:['brand_sheet'],direct:['brand_sheet','second_sheet','brand_price_column','second_price_header'],'fixed-price-custom':['brand_sheet','brand_price_column','platform_price_column'],'fixed-price':['brand_sheet'],web:['year'],coupon:['sheet','column']};
const needsPreview=(mode:string)=>!['legacy','fixed-price','web'].includes(mode);

const resultLabels:Record<string,string>={key:'商品编码',sku:'SKU',style:'款号',sap:'款色编码',field:'核对字段',kind:'检查类型',status:'结果',expected:'依据值',actual:'实际值',reason:'判断依据',reasons:'问题原因',source:'依据来源',target:'核对位置',sheet:'工作表',row:'来源行',cell:'单元格',brand_row:'品牌原始行',brand_rows:'品牌原始行',platform_row:'后台原始行',platform_price:'后台活动价',brand_price:'品牌基准价',difference:'差额',source_sheet:'品牌工作表',source_rows:'品牌原始行',source_column:'品牌价格列',price_source:'价格来源',name:'名称',item:'核对项目',coupon:'优惠券',coupon_id:'优惠券ID',products:'后台商品',task_name:'任务名称',brand_date:'品牌排期日期',web_start:'网页开始时间',web_end:'网页结束时间',brand_speech:'品牌参考文案',web_speech:'网页参考文案',date_equal:'日期核对',speech_equal:'文案核对',message:'问题说明',category:'问题类型',code:'商品编码',description:'商品描述',counterpart_rows:'对照行',specification:'规格',product_name:'商品名称',material:'完整款色编码',master_row:'大表原始行',notices:'补充提示',record:'后台记录',checks:'中台检查',data:'记录指纹',rules:'规则指纹'};
function resultText(value:unknown):string {
  if(value===null||value===undefined||value==='')return '—';
  if(typeof value==='boolean')return value?'是':'否';
  if(Array.isArray(value))return value.map(resultText).join('；');
  if(typeof value==='object')return Object.entries(value).map(([key,field])=>(resultLabels[key]??key)+'：'+resultField(key,field)).join('；');
  return String(value);
}
function resultField(key:string,value:unknown):string {return key==='status'&&typeof value==='string'?(statuses[value]??value):resultText(value);}
function ResultFields({row,hideFingerprints=false}:{row:Row;hideFingerprints?:boolean}) {return <dl>{Object.entries(row).filter(([key])=>!hideFingerprints||!['data','rules'].includes(key)).map(([key,value])=><div key={key}><dt>{resultLabels[key]??key}</dt><dd>{resultField(key,value)}</dd></div>)}</dl>;}
function PagedRows<T>({rows,label,skip=0,children}:{rows:T[];label:string;skip?:number;children:(visible:T[],offset:number)=>ReactNode}) {
  const count=Math.max(0,rows.length-skip);
  const [page,setPage]=useState(0),last=Math.max(0,Math.ceil(count/50)-1),current=Math.min(page,last),offset=current*50;
  return <>{children(rows.slice(offset+skip,offset+skip+50),offset)}{count>50&&<nav aria-label={label+'分页'} className="pilot-navigation">
    <button type="button" disabled={current===0} onClick={()=>setPage(current-1)}>上一页</button>
    <span>第 {current+1} / {last+1} 页 · 共 {count} 条</span>
    <button type="button" disabled={current===last} onClick={()=>setPage(current+1)}>下一页</button>
  </nav>}</>;
}
function ResultDetails({task,busy,onHandling}:{task:Task;busy:boolean;onHandling?:((row:Row,handled:boolean)=>void)}) {
  const result=task.result!;
  const datasets:Record<string,string>={results:'逐项复核结果',records:'逐条复核结果',rule_records:'券金额与门槛核对',backend_records:'后台商品',mapping_records:'大表转换依据',style_records:'商品款号核对',overlap_records:'价格来源重叠',brand_only:'仅原表记录',issues:'异常提示'};
  const time=result.timeReview as Row|undefined;
  return <>{result.summary&&typeof result.summary==='object'?<details><summary>任务汇总</summary><ResultFields row={result.summary as Row}/></details>:null}{Object.entries(datasets).map(([key,label])=>{
    const rows=result[key];if(!Array.isArray(rows)||!rows.length)return null;
    return <details key={key}><summary>{label}（{rows.length}条）</summary><PagedRows key={task.task_id+':'+task.standard_sha256+':'+task.review_result?.result_sha256+':'+key} rows={rows} label={label}>{(visible,offset)=><ol start={offset+1}>{visible.map((row,index)=>{
      const saved=task.issue_handling?.[String(row?.id)];
      return <li key={offset+index}>{row&&typeof row==='object'?<ResultFields row={row} hideFingerprints={key==='records'&&task.tool==='rapido'&&task.operation==='coupon'}/>:resultText(row)}
        {key==='results'&&row?.id!=null&&row.status!=='一致'&&onHandling&&<label><input type="checkbox" disabled={busy} checked={saved?.handled===true} onChange={event=>onHandling(row,event.target.checked)}/>已处理／特殊要求 · {resultText(row.key)} · {resultText(row.field)}</label>}
        {key==='results'&&saved&&<p>{saved.handled?'已人工处理':'已取消人工处理'} · {saved.time} · {saved.reason} · 原结论：{saved.originalStatus}</p>}
      </li>;
    })}</ol>}</PagedRows></details>;
  })}{result.notices!=null&&<p>补充提示：{resultText(result.notices)}</p>}
  {time&&<details open><summary>有效期时间核查</summary><p>固定有效期 {resultText(time.fixedCount)} 张 · 领取后有效 {resultText(time.relativeCount)} 张 · 时间待确认 {resultText(time.pendingCount)} 张 · 重叠 {resultText(time.overlapCount)} 组 · 边界相接 {resultText(time.boundaryCount)} 组</p><p>时区：{resultText(time.timezone)} · 核查时间：{resultText(time.computedAt)}</p>{Array.isArray(time.windows)&&<PagedRows key={task.task_id+':'+task.standard_sha256} rows={time.windows as Row[]} label="有效期时间核查">{(visible,offset)=><ul>{visible.map((row,index)=><li key={offset+index}>{resultText(row.name||row.number)} · {resultText(row.publication)} · {resultText(row.stage)} · {resultText(row.start)} → {resultText(row.end)}{row.overlapCount!==undefined&&<> · 与 {resultText(row.overlapCount)} 张券重叠</>}{row.boundaryCount!==undefined&&<> · 与 {resultText(row.boundaryCount)} 张券边界相接</>}{row.reason!=null&&<p>{resultText(row.reason)}</p>}</li>)}</ul>}</PagedRows>}</details>}</>;
}

function WorkbookPreview({values,kind}:{values:Record<string,unknown>;kind:string}) {
  const groups:[string,unknown][] = values.platform_selection
    ? [['平台导出表',values.platform_selection],['品牌原表',values.brand_selection]]
    : values.source1_saved_sap ? [['第一份品牌表',values.source1_saved_sap],['第二份品牌表',values]] : [['品牌原表',values]];
  const labels:Record<string,string>={sheet:'工作表',header_row:'表头行',header:kind==='coupon'?'款号表头':'价格表头',column:kind==='coupon'?'款号列':'价格列',price_column:'价格列',rows:'数据行数',visible_rows:'参与核对行数',hidden_rows_excluded:'已排除隐藏行数',invalid_prices:'无效价格数',distinct_codes:'商品编码数',invalid_codes:'无效编码数',formula_rows:'含公式行数',invalid_saved_results:'无效公式结果数',brand_rows:'商品行数',brand_styles:'去重款号数',invalid_rows:'待确认行数'};
  return <details open><summary>核对工作表与列</summary>{groups.map(([name,value])=>{
    if(!value || typeof value!=='object')return null;
    const selection=value as Record<string,unknown>;
    return <section key={name}><h4>{name}</h4><dl>
      {Object.entries(labels).flatMap(([key,label])=>{
        const field=selection[key];
        return typeof field==='number'||typeof field==='string'?[<div key={key}><dt>{label}</dt><dd>{field}</dd></div>]:[];
      })}
      {selection.header_columns && typeof selection.header_columns==='object' ? Object.entries(selection.header_columns).map(([header,column])=>typeof column==='string'&&<div key={header}><dt>{header}</dt><dd>{column} 列</dd></div>):null}
    </dl>{kind==='coupon'&&Array.isArray(selection.samples)&&<ul aria-label="款号预览">{selection.samples.map((row,i)=>row&&typeof row==='object'&&typeof row.style==='string'?<li key={i}>{row.style}</li>:null)}</ul>}</section>;
  })}</details>;
}
export default function EnrolledReview({shops,employee,actions,onDenied,flow,openTask,expectedExecution,suspended=false}:{shops:Shop[];employee:string;actions:string[];onDenied:(error:unknown)=>void;flow?:ReviewFlow;openTask?:string;expectedExecution?:string;suspended?:boolean}){
  const first=shops[0], col=first.tool==='columbia', modes=col?columbiaModes:rapidoModes;
  const [mode,setMode]=useState(Object.keys(modes)[0]),[shop,setShop]=useState(shops.length===1?first.shop_id:'');
  const [settingsReady,setSettingsReady]=useState(false),[failedSetting,setFailedSetting]=useState<'name'|'notification'>();
  const [task,setTask]=useState<Task|null>(null),[packet,setPacket]=useState<Packet|null>(null);
  const [history,setHistory]=useState<Task[]>([]),[version,refresh]=useState(0),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [preview,setPreview]=useState<{hash:string;values:Record<string,unknown>}|null>(null);
  const [recovering,setRecovering]=useState<Task|null>(null);
  const [portableReady,setPortableReady]=useState<string|null>(null);
  const formRef=useRef<HTMLFormElement>(null);
  const [coupon,setCoupon]=useState(''),[decision,setDecision]=useState('pending'),[note,setNote]=useState('');
  const [generated,setGenerated]=useState<GeneratedProducts|null>(null);
  const requestKey=useRef(''),active=useRef<AbortController|null>(null);
  useLayoutEffect(()=>{if(suspended){active.current?.abort();active.current=null;setBusy(false);}},[suspended]);
  const encodingScope=JSON.stringify([employee,first.brand_id,first.application_id,shop]);
  const encodings=useRef({scope:encodingScope,files:new WeakMap<File,Promise<string>>()});
  if(encodings.current.scope!==encodingScope)encodings.current={scope:encodingScope,files:new WeakMap()};
  const [waitingSeconds,setWaitingSeconds]=useState(0);
  useEffect(()=>{if(!busy)return;const start=Date.now();setWaitingSeconds(0);const timer=setInterval(()=>setWaitingSeconds(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[busy]);
  const id=first.application_id,brand=first.brand_id,tool=first.tool;
  const query=new URLSearchParams({brand_id:brand,application_id:id}).toString();
  const canWrite=['view','execute','file.upload'].every(action=>actions.includes(action));
  const device=useReviewComputer({employee_id:employee,brand_id:brand,application_id:id,shop_id:shop},mode,
    Boolean(flow&&canWrite&&!openTask&&!recovering&&!suspended),flow?.plannedTime);
  const clientTask=!col||['web','coupon'].includes(task?.operation??'');
  const couponTask=task&&task.execution_id&&!task.schedule_id&&!task.scheduled_for&&isBrowserCoupon(task,task.operation)?task:null;
  const [registration,setRegistration]=useState<{execution:string;status:string}>();
  const [couponError,setCouponError]=useState('');
  const canChange=canWrite&&!suspended&&task&&(task.chrome_rapido_coupon===true?(!couponError&&canReviewCoupon(task)):
    ['PREPARED','AWAITING_ORIGINAL','COMPLETED','SUCCEEDED','EXECUTION_COMPLETED','INCOMPLETE','FAILED'].includes(task.state));
  const couponStart=couponTask?.state==='QUEUED'&&canWrite?(registration?.execution===couponTask.execution_id?registration?.status:'CHECKING'):undefined;
  const launchScope=clientTask&&(!flow||settingsReady)&&task?.execution_id&&task.state==='QUEUED'&&!task.result&&
    !task.chrome_rapido_coupon&&(!couponTask||couponStart==='MANUAL'&&!couponError)?pilotScope(brand,id,task.task_id):null;
  const launchKey=launchScope?JSON.stringify(launchScope):'';
  useEffect(()=>{
    setPortableReady(null);
    if(!launchKey||!canWrite)return;
    const controller=new AbortController();
    coreRequest<{portable_review_available?:unknown}>('/automation/my-review-resources?'+query,{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setPortableReady(value.portable_review_available===true?launchKey:'unavailable');})
      .catch(()=>{if(!controller.signal.aborted)setPortableReady('error');});
    return ()=>controller.abort();
  },[launchKey,query,canWrite]);
  useEffect(()=>{active.current?.abort();active.current=null;setBusy(false);setTask(null);setRecovering(null);setPacket(null);setPreview(null);setError('');if(!openTask)return;const c=new AbortController();reviewRequest('tasks/'+encodeURIComponent(openTask),c.signal).then(data=>{if(!c.signal.aborted)show(data,openTask);}).catch(e=>{if(!c.signal.aborted){setError(e.message);onDenied(e);}});return()=>c.abort();},[openTask,query,employee,expectedExecution,onDenied]);
  const scoped=(t:Task)=>t && /^[a-f0-9]{32}$/.test(t.task_id) && t.brand_id===brand && t.application_id===id && t.employee_id===employee && t.tool===tool && shops.some(s=>s.shop_id===t.shop_id);
  function sameCoupon(original:Task,next:Task){
    return scoped(next)&&next.task_id===original.task_id&&next.execution_id===original.execution_id&&next.shop_id===original.shop_id&&
      next.operation==='coupon'&&next.standard_sha256===original.standard_sha256&&
      (!original.chrome_rapido_coupon||next.chrome_rapido_coupon===true&&(!original.capture_sha256||next.capture_sha256===original.capture_sha256)&&
        (next.coupon_review_revision??-1)>=(original.coupon_review_revision??0)&&(!original.coupon_review_locked||next.coupon_review_locked===true));
  }
  useEffect(()=>{
    if(!couponTask||suspended||busy||!['QUEUED','CLAIMED','RUNNING','WAITING_FOR_USER','AUTH_EXPIRED','UPLOAD_PENDING','VALIDATING','ARCHIVE_PENDING'].includes(couponTask.state))return;
    const initial=couponTask;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    async function check(){
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]);
      try{
        const next:Task=await reviewRequest('tasks/'+initial.task_id,signal);
        if(!sameCoupon(initial,next))throw Error();
        if(canWrite&&next.state==='QUEUED'){
          const value=await couponStartStatus(next,signal);
          signal.throwIfAborted();
          setRegistration({execution:initial.execution_id!,status:value.start_status});
        }
        signal.throwIfAborted();
        if(next.coupon_review_revision!==initial.coupon_review_revision){
          setCoupon('');setDecision('pending');setNote('');
        }
        setTask(next);setCouponError('');
      }catch(error){
        if(controller.signal.aborted)return;
        setRegistration(undefined);
        if(error instanceof ApiError&&[401,403,404].includes(error.status)){
          setTask(null);setCoupon('');setDecision('pending');setNote('');
          setError('当前账号无法继续查看原任务，请核对登录和品牌权限。');
          onDenied(error);
          return;
        }
        setCouponError('暂时无法核实原任务，正在重试。请保留当前页面，勿重复提交。');
        timer=setTimeout(check,4000);
      }
    }
    if(initial.state==='QUEUED'&&canWrite&&registration?.execution!==initial.execution_id)void check();
    else timer=setTimeout(check,4000);
    return ()=>{controller.abort();clearTimeout(timer);};
  },[couponTask,busy,suspended,canWrite,registration?.execution,onDenied]);
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    setHistory([]);if(openTask)return;
    const c=new AbortController();
    reviewRequest('tasks?'+query,c.signal).then(data=>{
      if(!Array.isArray(data?.items)||!data.items.every(scoped))throw Error('任务记录与当前品牌或员工不符。');
      if(!c.signal.aborted)setHistory(data.items);
    }).catch(e=>{if(!c.signal.aborted){onDenied(e);setError(e.message);}});
    return ()=>c.abort();
  },[query,employee,version,openTask,onDenied]);
  async function run(fn:(s:AbortSignal)=>Promise<void>){
    if(suspended||active.current)return;
    const c=new AbortController();active.current=c;setBusy(true);setError('');
    try{await fn(c.signal);}catch(e){if(!c.signal.aborted){
      if(couponTask&&e instanceof ApiError&&[401,403,404].includes(e.status)){
        setTask(null);setCoupon('');setDecision('pending');setNote('');
      }
      onDenied(e);if(e instanceof TaskStepNotApplied)setFailedSetting(e.step);else if(e instanceof ReviewNoticeCorrection)setFailedSetting('notification');setError(e instanceof Error?e.message:'操作未确认，请从最近任务查回。');}}
    finally{if(active.current===c){active.current=null;setBusy(false);}}
  }
  function show(data:Task,expected?:string){
    if(!scoped(data)||(openTask&&data.task_id!==openTask)||(expected&&data.task_id!==expected)||(expectedExecution&&data.execution_id!==expectedExecution))throw Error('返回的任务与当前选择不符。');
    setTask(data);setRecovering(null);setPacket(null);setCoupon('');setDecision('pending');setNote('');setGenerated(null);
    setCouponError('');setRegistration(undefined);
  }
  function issue(data:Packet,expected?:Task|null){
    if(!/^[a-f0-9]{32}$/.test(data?.task_id)||!/^[a-f0-9]{64}$/.test(data.standard_sha256)||!Object.hasOwn(rapidoModes,data.operation)||
      !Array.isArray(data.coupon_ids)||(expected && (data.task_id!==expected.task_id || data.standard_sha256!==expected.standard_sha256 || data.operation!==expected.operation)))throw Error('采集单与所选任务不符。');
    setPacket(data);setRecovering(null);setGenerated(null);
  }
  function resumeWithFiles(target:Task) {
    const saved=col?target.parameters?.mode:target.operation;
    if(!saved || !Object.hasOwn(modes,saved)){setError('无法识别原任务的复核项目。');return;}
    setRecovering(target);setShop(target.shop_id);setMode(saved);setPacket(null);setPreview(null);setError('');
    requestKey.current='';formRef.current?.reset();formRef.current?.scrollIntoView?.({block:'start'});
  }
  async function submitCoupon(original:Task,signal:AbortSignal,retry=false){
    const body={standard_sha256:original.standard_sha256,capture_sha256:original.capture_sha256,
      expected_revision:original.coupon_review_revision,reviews:[{coupon_id:coupon,status:decision,note}]};
    const route='rapido/tasks/'+original.task_id+'/coupon-reviews';
    if(!original.chrome_rapido_coupon){
      const data=await reviewRequest(route,signal,body);
      if(!signal.aborted)show(data,original.task_id);
      return;
    }
    const path='tasks/'+original.task_id;
    async function read(){
      const latest:Task=await reviewRequest(path,signal);
      signal.throwIfAborted();
      if(!sameCoupon(original,latest))throw Error('原任务与当前采集不符，请重新核对。');
      return latest;
    }
    const before=await read();
    if(before.coupon_review_revision!==original.coupon_review_revision||before.coupon_review_locked!==false||
        (retry?before.state!=='ARCHIVE_PENDING'||before.coupon_review_pending!==original.coupon_review_pending:
          !canReviewCoupon(before)||!Object.hasOwn(before.coupon_checks!,coupon))){
      show(before,original.task_id);
      throw Error('复核进度已变化，请核对原任务，未重复保存。');
    }
    try{
      await reviewRequest(retry?path+'/coupon-archive/retry':route,signal,retry?{}:body);
    }catch(error){
      signal.throwIfAborted();
      if(error instanceof ApiError&&[401,403,404].includes(error.status))throw error;
    }
    // Only the owner detail includes the actual execution and closure state.
    const latest=await read();
    if(!retry&&latest.coupon_review_revision===original.coupon_review_revision&&!latest.coupon_review_pending&&!latest.coupon_review_locked)
      throw Error('尚未确认保存复核意见，请核对原任务。');
    show(latest,original.task_id);
    if(!retry&&!latest.coupon_review_pending&&
        (latest.coupon_review_revision!==original.coupon_review_revision!+1||latest.coupon_reviews?.[coupon]?.status!==decision))
      throw Error('复核记录已更新，请核实最新意见，未重复提交。');
  }
  async function submit(form:HTMLFormElement,signal:AbortSignal){
    if(openTask&&recovering?.task_id!==openTask)throw Error('请从当前任务打开补交资料。');
    const values=new FormData(form), names=col?(colFiles[mode]??['brand','platform']):rapFiles[mode];
    const payload:Record<string,unknown>={mode},files:Record<string,{name:string;base64:string}>={};
    for(const role of names){
      const value=values.get(role);
      if(value instanceof File && value.name){
        let encoded=encodings.current.files.get(value);
        if(!encoded){const cache=encodings.current.files;encoded=encodedFile(value).catch(error=>{cache.delete(value);throw error;});cache.set(value,encoded);}
        const base64=await encoded;signal.throwIfAborted();
        if(col)payload[role+'_xlsx']=base64;else files[role]={name:value.name,base64};
      }
    }
    requestKey.current ||= crypto.randomUUID();
    const scope={employee_id:employee,brand_id:brand,application_id:id,shop_id:shop};
    const prepare=async(body:unknown,create:(key:string)=>Promise<Task>)=>flow&&!recovering?prepareReviewTask(scope,body,flow,create,signal,{intent:device.select(),confirmed:device.confirmed}):create(requestKey.current);
    const accept=async(data:Task)=>{if(recovering&&(data.standard_sha256!==recovering.standard_sha256||data.operation!==recovering.operation))throw Error('返回的任务与当前选择不符。');show(data,recovering?.task_id);if(flow&&!recovering){const current=await confirmReviewTask(scope,data,signal,device.confirmed.current);if(!signal.aborted){show(current,data.task_id);setSettingsReady(true);flow.onSubmitted?.();}}};
    const storeQuery=new URLSearchParams({brand_id:brand,shop_id:shop}).toString();
    if(col){
      for(const name of selectedFields[mode]??[]){const v=String(values.get(name)??'').trim();if(v)payload[name]=name==='year'?Number(v):v;}
      if(mode==='web')payload.confirmed=true;
      if(['legacy','fixed-price'].includes(mode))payload.all_sizes_confirmed=values.get('all_sizes')==='on';
      else if(needsPreview(mode)&&!preview){
        const data=await reviewRequest('columbia/preview?'+storeQuery,signal,payload);
        if(!/^[a-f0-9]{64}$/.test(data?.preview_sha256)|| !data.preview || typeof data.preview!=='object')throw Error('表头预览无效。');
        if(!signal.aborted)setPreview({hash:data.preview_sha256,values:data.preview});return;
      }else if(preview){payload.preview_sha256=preview.hash;payload.selection_confirmed=true;payload.selection=preview.values;payload.confirmed=true;}
      const data=recovering?await reviewRequest('columbia/tasks/'+recovering.task_id+'/resume',signal,payload):await prepare(payload,key=>reviewRequest('columbia/tasks?'+storeQuery,signal,payload,key));
      if(!signal.aborted)await accept(data);
    }else{
      const standard:Record<string,unknown>={operation:mode,files};
      if(mode==='coupon'){
        const ids=String(values.get('coupons')??'').trim().split(/[，,\s]+/);
        if(ids.length>500||new Set(ids).size!==ids.length||ids.some(value=>!/^[-\w]{1,128}$/.test(value)))
          throw Error('请输入最多 500 个不重复的优惠券编号，每个编号限 128 位字母、数字、短横线或下划线。');
        standard.coupon_ids=ids;
      }
      const size=values.get('size_mode');if(size)standard.size_mode=size;
      if(mode==='listing_after'){
        const one=String(values.get('map_one')??'跟随规则'),zero=String(values.get('map_zero')??'');
        standard.mapping={'1':one,...(zero?{'0':zero}:{})};
      }
      const data=recovering?await reviewRequest('rapido/tasks/'+recovering.task_id+'/resume',signal,standard)
        :await prepare(standard,key=>reviewRequest('rapido/tasks',signal,{brand_id:brand,application_id:id,shop_id:shop,standard},key));
      if(!signal.aborted){if(recovering||flow)await accept(data);else{issue(data);if(mode==='listing_before')show(data);else setTask(null);}}
    }
    if(!signal.aborted)refresh(v=>v+1);
  }
  return <section className="daily-workspace three-brand-review"><h3>{col?'哥伦比亚商品复核':'RAPIDO 商品复核'}</h3>
    {flow&&!openTask&&task&&canWrite&&<ReviewContinue key={task.task_id} scope={{employee_id:employee,brand_id:brand,application_id:id,shop_id:task.shop_id}}
      taskId={task.task_id} intent={device.confirmed.current} busy={busy||suspended} step={failedSetting}
      resume={(prepare,manualKey)=>void run(async signal=>{
        await prepare(signal);setFailedSetting(undefined);
        const scope={employee_id:employee,brand_id:brand,application_id:id,shop_id:task.shop_id};
        const current=await confirmReviewTask(scope,task,signal,device.confirmed.current,manualKey);
        if(!signal.aborted){show(current,task.task_id);setSettingsReady(true);flow.onSubmitted?.();}
      })}/>}
    {canWrite&&(!openTask||recovering?.task_id===openTask)&&<form ref={formRef} onChange={event=>{requestKey.current='';setPreview(null);if(event.target instanceof HTMLInputElement&&event.target.type==='file')encodings.current.files=new WeakMap();}} onSubmit={event=>{event.preventDefault();const form=event.currentTarget;void run(s=>submit(form,s));}}>
      <fieldset className="daily-inputs" disabled={busy}><legend>{recovering?'补交原任务资料 · '+recovering.task_id.slice(-8):'创建任务'}</legend>
      {recovering&&<><p>请选择该任务原先使用的文件和字段。补交后读取原任务状态，不会重新执行。</p><button type="button" onClick={()=>{setRecovering(null);setPreview(null);requestKey.current='';formRef.current?.reset();}}>退出补交</button></>}
      <label>店铺<select required disabled={!!recovering} value={shop} onChange={e=>setShop(e.target.value)}><option value="">选择店铺</option>{shops.map(s=><option key={s.shop_id} value={s.shop_id}>{s.label}</option>)}</select></label>
      <label>复核项目<select disabled={!!recovering} value={mode} onChange={e=>setMode(e.target.value)}>{Object.entries(modes).map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
      {(col?(colFiles[mode]??['brand','platform']):rapFiles[mode]).map(role=><label key={mode+role}>{!col&&mode==='listing_before'&&role==='original'?'原三列表（自动生成时必需）':roles[role]}<input name={role} type="file" accept={role==='rules'?'.xlsx,.xls':'.xlsx'} required={col||role==='rules'}/></label>)}
      {col&&(selectedFields[mode]??[]).map(name=><label key={mode+name}>{textFields[name]}<input name={name} type={name==='year'?'number':'text'} min={name==='year'?2000:undefined} max={name==='year'?2100:undefined} step={name==='year'?1:undefined} required={mode!=='fixed-price'} defaultValue={name==='brand_sheet'?'商品清单':''}/></label>)}
      {col&&['legacy','fixed-price'].includes(mode)&&<label><input type="checkbox" name="all_sizes"/>已核对全部尺码范围</label>}
      {!col&&mode==='coupon'&&<label>优惠券编号（多个用逗号隔开）<input name="coupons" required/></label>}
      {!col&&mode==='listing_before'&&<label>尺码规则<select name="size_mode"><option value="">按标准表</option><option value="new">新版</option><option value="old">旧版</option></select></label>}
      {!col&&mode==='listing_after'&&<>
        <label>跟随值 1<select name="map_one"><option>跟随规则</option><option>允许</option><option>可使用</option></select></label>
        <label>跟随值 0<select name="map_zero"><option value="">未确认 · 列待确认</option><option>不允许</option><option>不可用</option><option>不使用</option></select></label>
      </>}
      {preview&&<WorkbookPreview values={preview.values} kind={mode}/>}
      {device.field}
      <button className="daily-primary" disabled={device.blocked}>{col&&needsPreview(mode)&&!preview?'预览原表范围':recovering?'补交并读取原任务':col?preview?'确认预览并复核':'提交原表并复核':'保存标准并创建任务'}</button></fieldset></form>}
    {error&&<p role="alert">{error}</p>}{busy&&<p role="status">正在处理… 已等待 {waitingSeconds} 秒</p>}
    {!openTask&&<section className="daily-history"><header><h4>我的最近任务</h4><button disabled={busy} onClick={()=>refresh(v=>v+1)}>刷新</button></header>
      {history.length?<ul>{history.map(t=><li key={t.task_id}><button disabled={busy} onClick={()=>void run(async s=>{const data=await reviewRequest('tasks/'+t.task_id,s);if(!s.aborted)show(data,t.task_id);})}>{modes[t.operation]??'商品复核'} · {t.task_id.slice(-8)}</button></li>)}</ul>:<p>暂无已读取的任务。</p>}</section>}
    {task&&<section className="daily-result"><h4>任务 {task.task_id.slice(-8)}</h4><p>{couponError||reviewStatus(task,clientTask,couponStart)}</p>
      {canWrite&&launchScope&&portableReady!==launchKey&&<p role="status">{portableReady==='unavailable'
        ?'当前暂时无法使用员工客户端采集，请联系管理员核对采集权限和服务状态。'
        :portableReady==='error'?'暂时无法核实员工客户端是否可用，请稍后重新核实原任务。':'正在核实员工客户端是否可用…'}</p>}
      {canWrite&&launchScope&&portableReady===launchKey&&<a href={pilotLaunchUrl(launchScope)}>打开员工客户端采集</a>}
      {canWrite&&['PREPARED','QUEUED'].includes(task.state)&&actions.includes('file.download')&&tool==='rapido'&&task.operation==='listing_before'&&!task.result&&task.standard_files?.some(file=>file.role==='original')&&<>
        <button disabled={busy} onClick={()=>void run(async s=>{
          setGenerated(null);
          const data=await reviewRequest('rapido/tasks/'+task.task_id+'/generate-products',s,{standard_sha256:task.standard_sha256});
          if(data?.task_id!==task.task_id||data.standard_sha256!==task.standard_sha256)throw Error('生成加工表与当前任务或标准不符。');
          const value=data.generated,file=data.processed;
          if(!value||!Number.isInteger(value.count)||value.count<0||typeof value.sizeMode!=='string'||!Array.isArray(value.issues)||!value.issues.every((row:unknown)=>row&&typeof row==='object')||!Array.isArray(value.sheets)||!value.sheets.length||!value.sheets.every((sheet:{name?:unknown;rows?:unknown})=>typeof sheet?.name==='string'&&Array.isArray(sheet.rows)&&sheet.rows.every(Array.isArray))||typeof file?.name!=='string'||!file.name||typeof file.base64!=='string'||!file.base64||file.base64.length>14*1024*1024)throw Error('生成加工表内容未确认，请保留原人工上传路径。');
          const bytes=atob(file.base64);if(!bytes.length||bytes.length>10*1024*1024)throw Error('生成加工表大小未通过校验。');
          if(!s.aborted)setGenerated(data);
        })}>按原三列表生成加工表</button>
        {generated&&generated.task_id===task.task_id&&generated.standard_sha256===task.standard_sha256&&<details open><summary>生成商品信息 · {generated.generated.count} 行 · {generated.generated.issues.length} 项待确认</summary>
          {generated.generated.sheets.map((sheet,index)=><section key={index}><h4>{sheet.name}</h4><PagedRows key={generated.task_id+':'+generated.standard_sha256+':'+index} rows={sheet.rows} skip={1} label={sheet.name}>{(visible,offset)=><table><thead><tr>{sheet.rows[0]?.map((value,j)=><th key={j}>{resultText(value)}</th>)}</tr></thead><tbody>{visible.map((row,i)=><tr key={offset+i}>{row.map((value,j)=><td key={j}>{resultText(value)}</td>)}</tr>)}</tbody></table>}</PagedRows></section>)}
          {!!generated.generated.issues.length&&<details open><summary>待确认明细</summary><PagedRows key={generated.task_id+':'+generated.standard_sha256} rows={generated.generated.issues} label="待确认明细">{(visible,offset)=>visible.map((row,index)=><ResultFields key={offset+index} row={row}/>)}</PagedRows></details>}
          <button disabled={busy} onClick={()=>void run(async()=>{const bytes=Uint8Array.from(atob(generated.processed.base64),character=>character.charCodeAt(0));saveReviewFile(new Blob([bytes],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),generated.processed.name);})}>下载生成加工表</button>
          <button disabled={busy} onClick={()=>void run(async s=>{const data=await reviewRequest('rapido/tasks/'+task.task_id+'/captures',s,{task_id:task.task_id,standard_sha256:task.standard_sha256,operation:'listing_before',collection_complete:true,files:{processed:generated.processed}});if(!s.aborted){show(data,task.task_id);refresh(value=>value+1);}})}>使用生成表并复核</button>
        </details>}
      </>}
      {task.result&&<ResultDetails task={task} busy={busy} onHandling={canChange&&tool==='rapido'&&['listing_before','listing_after'].includes(task.operation)?(row,handled)=>void run(async s=>{
        const data=await reviewRequest('rapido/tasks/'+task.task_id+'/issue-handling',s,{standard_sha256:task.standard_sha256,result_sha256:task.review_result?.result_sha256,expected_revision:task.issue_handling_revision??0,issue_id:String(row.id),handled});
        if(!s.aborted)show(data,task.task_id);
      }):undefined}/>}
      {actions.includes('file.download')&&task.file_archive?.output?.files?.filter(f=>referenceId(f.file_id)).map(f=><button key={f.file_id} disabled={busy} onClick={()=>void run(async s=>{
        const path='tasks/'+task.task_id+'/files/'+encodeURIComponent(f.file_id);
        const ticket=await reviewRequest(path+'/access-authorizations',s,{});
        if(!referenceId(ticket.authorization_id))throw Error('无法核对文件授权。');
        const response=await fetch('/api/p4/v1/'+path+'?'+new URLSearchParams({authorization_id:ticket.authorization_id}),{credentials:'same-origin',cache:'no-store',redirect:'error',signal:s});
        if(!response.ok)throw Error('文件读取失败，请重新核对权限。');
        const blob=await response.blob();if(!s.aborted)saveReviewFile(blob,f.name);
      })}>下载复核明细</button>)}
      {canChange&&task.state==='PREPARED'&&!flow&&!task.execution_id&&!task.result&&(!col||['web','coupon'].includes(task.operation))&&<button disabled={busy} onClick={()=>void run(async s=>{const data=await reviewRequest('tasks/'+task.task_id+'/dispatch',s,undefined,undefined,'POST');if(!s.aborted)show(data,task.task_id);})}>交给员工客户端采集</button>}
      {canChange&&!task.result&&['PREPARED','AWAITING_ORIGINAL','FAILED','INCOMPLETE'].includes(task.state)&&<button disabled={busy} onClick={()=>resumeWithFiles(task)}>补交原任务资料</button>}
      {canWrite&&!suspended&&!couponError&&couponTask?.chrome_rapido_coupon===true&&
        couponTask.coupon_review_locked===false&&couponTask.state==='ARCHIVE_PENDING'&&
        <button disabled={busy} onClick={()=>void run(signal=>submitCoupon(couponTask,signal,true))}>{couponTask.coupon_review_pending?'继续归档复核意见':'继续归档采集结果'}</button>}
      {canChange&&task.coupon_checks&&<form onSubmit={e=>{e.preventDefault();void run(s=>submitCoupon(task,s));}}>
      <fieldset disabled={busy}><legend>优惠券人工复核</legend><label>优惠券<select required value={coupon} onChange={e=>{setCoupon(e.target.value);setDecision('pending');setNote('');}}><option value="">选择优惠券</option>{Object.entries(task.coupon_checks).map(([k,v])=><option key={k} value={k}>{k} · {statuses[v]??'待核对'}</option>)}</select></label>
      <label>核对意见<select value={decision} onChange={e=>setDecision(e.target.value)}><option value="pending">待核对</option><option value="passed">已核对通过</option><option value="problem">有问题</option></select></label><label>备注<input maxLength={500} value={note} onChange={e=>setNote(e.target.value)}/></label><button>保存意见</button></fieldset></form>}
    </section>}
    {canWrite && packet && <section className="daily-result"><h4>{rapidoModes[packet.operation]} · {packet.task_id.slice(-8)}</h4>
      <button disabled={busy} onClick={()=>void run(async s=>{
        const data=await reviewRequest('rapido/tasks/'+packet.task_id+'/dispatch',s,{},undefined,'POST');
        if(!s.aborted){show(data,packet.task_id);refresh(n=>n+1);}
      })}>交给员工客户端采集</button></section>}
  </section>;
}
