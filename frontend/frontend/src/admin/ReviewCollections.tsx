import {useEffect,useRef,useState} from 'react';
import ReviewRecovery from '../workspace/ReviewRecovery';
import {reviewApplication as afReview} from '../api/reviewCollections';
import {platformTasksChanged} from '../api/platformTasks';
import {coreRequest} from '../api/core';
import type {OutcomeScope} from '../api/businessOutcomes';

import {isRituals,ritualsApp as rituals,stages} from '../workspace/rituals/task';
const applications={'p4-bape-price-verification':'BAPE 商品复查','p4-rapido-review':'Rapido 商品复查','p4-columbia-review':'Columbia 商品复查',[rituals]:'Rituals 上新价格复查'};
type Recovery={device_suffix:string;store_held:boolean;recovery_mode:'AUTO'|'MANUAL'|'NONE';recovery_seconds?:number;state?:string};
type Item={module_id?:string;recovery?:Recovery;execution_id?:string;task_id:string;brand_id:string;application_id:string;employee_id:string;state:string;operation:string;shop_id:string;outcome:'PASS'|'FAIL'|'UNKNOWN'|'INCOMPLETE';file_archive?:{state:string};binding_state:string;collection?:{state?:string};timing?:{executionMs?:number|null;deliveryMs?:number|null}};
type Page={source?:string;source_state:string;items:Item[];next_cursor:string|null};
type Summary={source_state:string;total:number|null;outcomes:{PASS:number;FAIL:number;UNKNOWN:number;INCOMPLETE?:number};exception_count:number|null;archive_verified?:number|null;collection_complete?:number|null;result_count?:number|null};
const labels:Record<string,string>={RUNNING:'采集中',WAITING_LOGIN:'等待登录',FAILED:'采集失败',NOT_STARTED:'未开始',PASS:'一致',FAIL:'发现差异',UNKNOWN:'待核对',NOT_BOUND:'尚未绑定',BOUND:'已绑定',COMPLETED:'已完成',WAITING_FOR_CAPTURE:'等待采集',INCOMPLETE:'不完整',COMPLETE:'完整',NOT_REQUIRED:'无需采集'};
function validCounts(summary:Summary,application:string){
  if(summary.source_state==='NOT_CONNECTED')return true;
  if(!summary.outcomes)return false;
  const {PASS,FAIL,UNKNOWN,INCOMPLETE}=summary.outcomes;
  if(application===rituals&&INCOMPLETE===undefined)return false;
  const counts=application===rituals?[PASS,FAIL,UNKNOWN,INCOMPLETE]:[PASS,FAIL,UNKNOWN];
  return counts.every(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0)&&
    Number.isSafeInteger(summary.total)&&PASS+FAIL+UNKNOWN+(application===rituals?INCOMPLETE??0:0)===summary.total;
}
const label=(value:string|undefined)=>value?labels[value]??'待核对':'待核对';
const ms=(value:number|null|undefined)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value.toLocaleString('zh-CN')+' 毫秒':'—';
const emptyFilters={shop:'',task:'',device:'',held:''};
const needsCheck=new Set(['FAILED','UNKNOWN','INCOMPLETE','OUTCOME_UNKNOWN','CANCEL_REQUESTED','CANCELLED','QUARANTINED','CLEANUP_PENDING']);
const validRecovery=(r:Recovery)=>r && typeof r.device_suffix==='string' && /^(?:[a-zA-Z0-9_.:-]{6})?$/.test(r.device_suffix) &&
  typeof r.store_held==='boolean' && ['AUTO','MANUAL','NONE'].includes(r.recovery_mode) &&
  (r.state===undefined||typeof r.state==='string') && (r.recovery_seconds===undefined ||
    typeof r.recovery_seconds==='number' && Number.isFinite(r.recovery_seconds) && r.recovery_seconds>=0);
function recoveryLabel(item:Item){
  const r=item.recovery;
  if(!r)return '未知';
  if(r.store_held)return needsCheck.has(r.state||item.state)?'待核实':'占用中';
  if(r.recovery_mode==='MANUAL' && (r.state||item.state)==='CANCELLED')return '人工取消';
  return r.recovery_mode==='AUTO'?'自动释放':r.recovery_mode==='MANUAL'?'人工解锁':'未占用';
}
const seconds=(value:number)=>value.toLocaleString('zh-CN',{maximumFractionDigits:3})+' 秒';
function recoveryTime(r?:Recovery){
  return r && !r.store_held && r.state!=='CANCELLED' && r.recovery_mode!=='NONE'?r.recovery_seconds:undefined;
}
function pageRecovery(rows:Item[]){
  const durations=rows.flatMap(item=>recoveryTime(item.recovery)??[]);
  const known=rows.filter(item=>item.recovery).length;
  const count=(name:string)=>known?rows.filter(item=>recoveryLabel(item)===name).length:'未知';
  return <>自动释放 {count('自动释放')}，人工解锁 {count('人工解锁')}，待核实 {count('待核实')}。
    {rows.some(item=>recoveryLabel(item)==='人工取消')&&<>人工取消 {count('人工取消')}。</>}
    {known<rows.length&&<>{rows.length-known} 条缺少占用记录，未计入统计。</>}
    {durations.length?<>从确认停止到解锁平均用时 {seconds(durations.reduce((sum,n)=>sum+n,0)/durations.length)}（仅含有记录的 {durations.length} 条）。</>:'暂无可核实的解锁耗时。'}</>;
}
function normalize(row:Item&{review_outcome?:Item['outcome']},af:boolean):Item{
  if(!af)return row;
  if(row.module_id!=='P4'||!row.review_outcome||!['PASS','FAIL','UNKNOWN'].includes(row.review_outcome))throw Error();
  return {...row,outcome:row.review_outcome};
}
export default function ReviewCollections({scope}:{scope?:OutcomeScope}){
  const afBrand=['e4df136a99874a164cf5910e8f8921c9','ac21743329a6a4f80f7be4438c19c5ef'].includes(scope?.brand??'');
  const fallback=afBrand?afReview:isRituals(scope?.brand??'',rituals)?rituals:'p4-bape-price-verification';
  const [application,setApplication]=useState(scope?.application||fallback);
  useEffect(()=>{setApplication(scope?.application||fallback);},[scope?.application,fallback]);
  const [cursor,setCursor]=useState(''),[version,refresh]=useState(0);
  const af=application===afReview;
  const recoveryApp=af||application==='p4-bape-price-verification';
  const [sync,resync]=useState(0);
  const [filters,setFilters]=useState(emptyFilters);
  const [result,setResult]=useState<{key:string;page:Page;summary?:Summary}>(),[error,setError]=useState('');
  const [selected,setSelected]=useState<Item|null>(null);
  const detailRequest=useRef<AbortController|null>(null);
  const brand=scope?.brand??'',from=scope?.from??'',to=scope?.to??'';
  const query=new URLSearchParams({brand_id:brand,application_id:application,...(from?{from}:{}),...(to?{to}:{})}).toString();
  const key=JSON.stringify([query,cursor,version]);
  useEffect(()=>{
    if(!brand||!recoveryApp)return;
    function changed(){setResult(undefined);resync(n=>n+1);}
    window.addEventListener(platformTasksChanged,changed);
    return ()=>window.removeEventListener(platformTasksChanged,changed);
  },[brand,recoveryApp]);
  useEffect(()=>{setCursor('');setFilters(emptyFilters);},[query]);
  useEffect(()=>{setSelected(null);return()=>detailRequest.current?.abort();},[key]);
  function filter(next:typeof emptyFilters){
    detailRequest.current?.abort();setSelected(null);setFilters(next);
  }
  useEffect(()=>{
    if(!brand)return;
    const c=new AbortController();setError('');
    const path='/admin/review-collections';
    const valid=(row:Item)=>row && (row.recovery===undefined||validRecovery(row.recovery)) &&
      (row.shop_id===undefined||typeof row.shop_id==='string') && row.brand_id===brand&&row.application_id===application&&typeof row.task_id==='string'&&typeof row.employee_id==='string'&&(['PASS','FAIL','UNKNOWN'].includes(row.outcome)||application===rituals&&row.outcome==='INCOMPLETE');
    Promise.all([coreRequest<Page>(path+'?'+query+'&limit=20'+(cursor?'&cursor='+encodeURIComponent(cursor):''),{signal:c.signal}),
      af?undefined:coreRequest<Summary>(path+'/summary?'+query,{signal:c.signal})]).then(([page,summary])=>{
      const states=['AVAILABLE','NO_DATA','NOT_CONNECTED'];
      if(!page||!Array.isArray(page.items)||(page.next_cursor!==null&&typeof page.next_cursor!=='string')||
        (af?page.source!=='core_service_task_workspaces':
          !summary||!states.includes(summary.source_state)||!states.includes(page.source_state)||!validCounts(summary,application)))throw Error();
      const items=page.items.map(row=>normalize(row,af));
      if(!items.every(valid)||new Set(items.map(row=>row.task_id)).size!==items.length)throw Error();
      if(!c.signal.aborted)setResult({key,page:{...page,items},summary});
    }).catch(()=>{if(!c.signal.aborted)setError('复查监控暂不可用，请刷新重试。');});
    return()=>c.abort();
  },[key,brand,application,query,cursor,sync]);
  const data=result?.key===key?result:undefined;
  const items=data?.page.items??[];
  const hasRecovery=items.length>0 && recoveryApp;
  const rows=!hasRecovery?items:items.filter(item=>
    (item.shop_id??'').toLowerCase().includes(filters.shop.trim().toLowerCase()) &&
    item.task_id.toLowerCase().includes(filters.task.trim().toLowerCase()) &&
    (item.recovery?.device_suffix??'').toLowerCase().endsWith(filters.device.trim().toLowerCase()) &&
    (!filters.held||filters.held===(item.recovery?.store_held===true?'held':item.recovery?'free':'unknown')));
  const selectedRecovery=items.find(row=>row.task_id===selected?.task_id)?.recovery??selected?.recovery;
  async function detail(row:Item){
    detailRequest.current?.abort();const c=new AbortController();detailRequest.current=c;
    setSelected(null);
    const detailQuery=af?new URLSearchParams({brand_id:brand,application_id:application}).toString():query;
    try{const item=normalize(await coreRequest<Item>('/admin/review-collections/'+encodeURIComponent(row.task_id)+'?'+detailQuery,{signal:c.signal}),af);
      if(item.task_id!==row.task_id||item.brand_id!==brand||item.application_id!==application||item.employee_id!==row.employee_id||item.shop_id!==row.shop_id||row.execution_id&&item.execution_id!==row.execution_id)throw Error();
      if(!c.signal.aborted)setSelected({...item,recovery:row.recovery});
    }catch{if(!c.signal.aborted)setError('任务详情暂不可用，请重新读取。');}
  }
  return <section aria-label="复查任务监控"><h3>复查任务监控</h3>
    <label>复查应用<select value={application} onChange={e=>{setApplication(e.target.value);setCursor('');}}>{(afBrand||af)&&<option value={afReview}>AF / HCO 活动复查</option>}{Object.entries(applications).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
    <button disabled={!brand} onClick={()=>{setCursor('');refresh(n=>n+1);}}>刷新复查任务</button>
    {!brand?<p>请先选择一个品牌查看复查任务。</p>:error?<p role="alert">{error}</p>:!data?<p role="status">正在读取复查任务…</p>:data.summary?.source_state==='NOT_CONNECTED'||data.page.source_state==='NOT_CONNECTED'?<p>当前范围的复查监控尚未接入。</p>:<>
      {data.summary?<dl><div><dt>任务总量</dt><dd>{data.summary.total??'—'}</dd></div><div><dt>一致</dt><dd>{data.summary.outcomes.PASS}</dd></div><div><dt>发现差异</dt><dd>{data.summary.outcomes.FAIL}</dd></div>{application===rituals&&<div><dt>核验不完整</dt><dd>{data.summary.outcomes.INCOMPLETE}</dd></div>}<div><dt>待核对</dt><dd>{data.summary.outcomes.UNKNOWN}</dd></div><div><dt>异常任务</dt><dd>{data.summary.exception_count??'—'}</dd></div>
        {application===rituals&&<><div><dt>采集完整</dt><dd>{data.summary.collection_complete??'—'}</dd></div><div><dt>已有核验结论</dt><dd>{data.summary.result_count??'—'}</dd></div><div><dt>归档已核实</dt><dd>{data.summary.archive_verified??'—'}</dd></div></>}
      </dl>:<p>按采集更新时间查看 AF / HCO 任务。</p>}
      {hasRecovery&&<>
        <div className="area-demo-filters" role="group" aria-label="仅筛选本页任务">
          <label>店铺编号<input value={filters.shop} onChange={e=>filter({...filters,shop:e.target.value})}/></label>
          <label>任务编号<input value={filters.task} onChange={e=>filter({...filters,task:e.target.value})}/></label>
          <label>电脑尾号<input value={filters.device} maxLength={6} onChange={e=>filter({...filters,device:e.target.value})}/></label>
          <label>占用状态<select value={filters.held} onChange={e=>filter({...filters,held:e.target.value})}>
            <option value="">全部</option><option value="held">占用中</option><option value="free">未占用</option><option value="unknown">未知</option>
          </select></label>
          <button type="button" onClick={()=>filter(emptyFilters)}>清空本页筛选</button>
        </div>
        <p className="business-operations-note" role="status">筛选和恢复统计仅限当前页，显示 {rows.length} / {items.length} 条。
          {rows.length>0&&pageRecovery(rows)}</p>
      </>}
      {rows.length?<div className="station-table"><table aria-label="复查任务列表">
        <thead><tr>{['任务','员工',application===rituals?'渠道':'店铺',...(hasRecovery?['电脑尾号','占用与恢复','停止确认至解锁']:[]),
          '复查结论','采集','计算耗时','回传耗时','操作'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map(row=>{
          const time=recoveryTime(row.recovery);
          return <tr key={row.task_id}>
            <th scope="row">{row.task_id}</th><td>{row.employee_id}</td>
            <td>{application===rituals?(row.shop_id?'小程序、微信小店':'待确认'):row.shop_id||'待确认'}</td>
            {hasRecovery&&<><td>{row.recovery?.device_suffix||'—'}</td><td>{recoveryLabel(row)}</td><td>{time===undefined?'—':seconds(time)}</td></>}
            <td>{label(row.outcome)}</td><td>{label(row.collection?.state)}</td>
            <td>{ms(row.timing?.executionMs)}</td><td>{ms(row.timing?.deliveryMs)}</td>
            <td><button onClick={()=>void detail(row)}>查看任务 {row.task_id.slice(-8)}</button></td>
          </tr>;
        })}</tbody></table></div>:<p>{items.length?'当前页没有符合筛选条件的任务。':'当前范围没有复查任务。'}</p>}
      {cursor&&<button onClick={()=>setCursor('')}>返回首页</button>}{data.page.next_cursor&&<button onClick={()=>setCursor(data.page.next_cursor!)}>下一页</button>}
    </>}
    {!error&&selected&&selected.brand_id===brand&&selected.application_id===application&&
      data?.summary?.source_state!=='NOT_CONNECTED'&&data?.page.source_state!=='NOT_CONNECTED'&&
      <section aria-label="复查任务详情"><h4>任务 {selected.task_id}</h4><p>{application===rituals?(selected.shop_id?'渠道：小程序、微信小店':'渠道待确认'):'店铺：'+(selected.shop_id||'待核实')} · 结论：{label(selected.outcome)}{!af&&' · '+label(selected.binding_state)}</p>{application===rituals&&<p>进度：{stages[selected.state]??'待确认'} · 采集：{label(selected.collection?.state)} · 归档：{selected.file_archive?.state==='VERIFIED'?'已核实':selected.file_archive?.state==='PENDING'?'待核实':'待确认'}</p>}<p>计算耗时：{ms(selected.timing?.executionMs)} · 回传耗时：{ms(selected.timing?.deliveryMs)}</p>{recoveryApp&&
        <ReviewRecovery task={{...selected,state:selectedRecovery?.state??selected.state}} storeHeld={selectedRecovery?.store_held}/>}</section>}
  </section>;
}
