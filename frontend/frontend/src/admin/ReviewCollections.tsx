import {useEffect,useRef,useState} from 'react';
import {coreRequest} from '../api/core';
import type {OutcomeScope} from '../api/businessOutcomes';

import {isRituals,ritualsApp as rituals,stages} from '../workspace/rituals/task';
const applications={
'p4-nespresso-price-review':'雀巢报名价格复查',
'p4-aape-price-verification':'AAPE 价格核验',
'p4-biore-review':'碧柔商品复查',
'p4-bape-price-verification':'BAPE 商品复查','p4-rapido-review':'Rapido 商品复查','p4-columbia-review':'Columbia 商品复查',[rituals]:'Rituals 上新价格复查'};
type Item={task_id:string;brand_id:string;application_id:string;employee_id:string;state:string;operation:string;shop_id:string;outcome:'PASS'|'FAIL'|'UNKNOWN'|'INCOMPLETE';file_archive?:{state:string};binding_state:string;collection?:{state?:string};timing?:{executionMs?:number|null;deliveryMs?:number|null}};
type Page={source_state:string;items:Item[];next_cursor:string|null};
type Summary={source_state:string;total:number|null;outcomes:{PASS:number;FAIL:number;UNKNOWN:number;INCOMPLETE?:number};exception_count:number|null;archive_verified?:number|null;collection_complete?:number|null;result_count?:number|null};
const labels:Record<string,string>={PASS:'一致',FAIL:'发现差异',UNKNOWN:'待核对',NOT_BOUND:'尚未绑定',BOUND:'已绑定',COMPLETED:'已完成',WAITING_FOR_CAPTURE:'等待采集',NOT_STARTED:'尚未采集',RUNNING:'采集中',WAITING_LOGIN:'等待登录',FAILED:'采集失败',INCOMPLETE:'不完整',COMPLETE:'完整',NOT_REQUIRED:'无需采集'};
const tracksArchive=(app:string)=>[rituals,'p4-biore-review','p4-aape-price-verification','p4-nespresso-price-review'].includes(app);
function validCounts(summary:Summary,application:string){
  if(summary.source_state==='NOT_CONNECTED')return true;
  if(!summary.outcomes)return false;
  const {PASS,FAIL,UNKNOWN,INCOMPLETE}=summary.outcomes;
  if(tracksArchive(application)&&INCOMPLETE===undefined)return false;
  const counts=tracksArchive(application)?[PASS,FAIL,UNKNOWN,INCOMPLETE]:[PASS,FAIL,UNKNOWN];
  return counts.every(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0)&&
    Number.isSafeInteger(summary.total)&&PASS+FAIL+UNKNOWN+(tracksArchive(application)?INCOMPLETE??0:0)===summary.total;
}
const label=(value:string|undefined)=>value?labels[value]??'待核对':'待核对';
const ms=(value:number|null|undefined)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value.toLocaleString('zh-CN')+' 毫秒':'—';
export default function ReviewCollections({scope}:{scope?:OutcomeScope}){
  const fallback=isRituals(scope?.brand??'',rituals)?rituals:'p4-bape-price-verification';
  const [application,setApplication]=useState(scope?.application||fallback);
  useEffect(()=>{setApplication(scope?.application||fallback);},[scope?.application,fallback]);
  const [cursor,setCursor]=useState(''),[version,refresh]=useState(0);
  const [result,setResult]=useState<{key:string;page:Page;summary:Summary}>(),[error,setError]=useState('');
  const [selected,setSelected]=useState<Item|null>(null);
  const detailRequest=useRef<AbortController|null>(null);
  const brand=scope?.brand??'',from=scope?.from??'',to=scope?.to??'';
  const query=new URLSearchParams({brand_id:brand,application_id:application,...(from?{from}:{}),...(to?{to}:{})}).toString();
  const key=JSON.stringify([query,cursor,version]);
  useEffect(()=>{setCursor('');setSelected(null);detailRequest.current?.abort();return()=>detailRequest.current?.abort();},[query]);
  useEffect(()=>{
    if(!brand)return;
    const c=new AbortController();setError('');setSelected(null);
    const path='/admin/review-collections';
    const valid=(row:Item)=>row&&row.brand_id===brand&&row.application_id===application&&typeof row.task_id==='string'&&typeof row.employee_id==='string'&&(['PASS','FAIL','UNKNOWN'].includes(row.outcome)||tracksArchive(application)&&row.outcome==='INCOMPLETE');
    Promise.all([coreRequest<Page>(path+'?'+query+'&limit=20'+(cursor?'&cursor='+encodeURIComponent(cursor):''),{signal:c.signal}),coreRequest<Summary>(path+'/summary?'+query,{signal:c.signal})]).then(([page,summary])=>{
      if(!page||!Array.isArray(page.items)||!page.items.every(valid)||(page.next_cursor!==null&&typeof page.next_cursor!=='string')||!summary||!['AVAILABLE','NO_DATA','NOT_CONNECTED'].includes(summary.source_state)||!['AVAILABLE','NO_DATA','NOT_CONNECTED'].includes(page.source_state)||
        !validCounts(summary,application))throw Error('任务监控返回范围或统计不符。');
      if(!c.signal.aborted)setResult({key,page,summary});
    }).catch(()=>{if(!c.signal.aborted)setError('复查监控暂不可用，请刷新重试。');});
    return()=>c.abort();
  },[key,brand,application,query,cursor]);
  const data=result?.key===key?result:undefined;
  async function detail(row:Item){
    detailRequest.current?.abort();const c=new AbortController();detailRequest.current=c;
    setSelected(null);
    try{const item=await coreRequest<Item>('/admin/review-collections/'+encodeURIComponent(row.task_id)+'?'+query,{signal:c.signal});
      if(item.task_id!==row.task_id||item.brand_id!==brand||item.application_id!==application||item.employee_id!==row.employee_id)throw Error();
      if(!c.signal.aborted)setSelected(item);
    }catch{if(!c.signal.aborted)setError('任务详情暂不可用，请重新读取。');}
  }
  return <section aria-label="复查任务监控"><h3>复查任务监控</h3>
    <label>复查应用<select value={application} onChange={e=>{setApplication(e.target.value);setCursor('');}}>{Object.entries(applications).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
    <button disabled={!brand} onClick={()=>{setCursor('');refresh(n=>n+1);}}>刷新复查任务</button>
    {!brand?<p>请先选择一个品牌查看复查任务。</p>:error?<p role="alert">{error}</p>:!data?<p role="status">正在读取复查任务…</p>:data.summary.source_state==='NOT_CONNECTED'?<p>当前范围的复查监控尚未接入。</p>:<>
      <dl><div><dt>任务总量</dt><dd>{data.summary.total??'—'}</dd></div><div><dt>一致</dt><dd>{data.summary.outcomes.PASS}</dd></div><div><dt>发现差异</dt><dd>{data.summary.outcomes.FAIL}</dd></div>{tracksArchive(application)&&<div><dt>核验不完整</dt><dd>{data.summary.outcomes.INCOMPLETE}</dd></div>}<div><dt>待核对</dt><dd>{data.summary.outcomes.UNKNOWN}</dd></div><div><dt>异常任务</dt><dd>{data.summary.exception_count??'—'}</dd></div>
        {tracksArchive(application)&&<><div><dt>采集完整</dt><dd>{data.summary.collection_complete??'—'}</dd></div><div><dt>已有核验结论</dt><dd>{data.summary.result_count??'—'}</dd></div><div><dt>归档已核实</dt><dd>{data.summary.archive_verified??'—'}</dd></div></>}
      </dl>
      {data.page.items.length?<div className="station-table"><table aria-label="复查任务列表"><thead><tr>{['任务','员工',application===rituals?'渠道':'店铺','复查结论','采集','计算耗时','回传耗时','操作'].map(h=><th key={h}>{h}</th>)}</tr></thead><tbody>{data.page.items.map(row=><tr key={row.task_id}><th scope="row">{row.task_id}</th><td>{row.employee_id}</td><td>{application===rituals?(row.shop_id?'小程序、微信小店':'待确认'):row.shop_id}</td><td>{label(row.outcome)}</td><td>{label(row.collection?.state)}</td><td>{ms(row.timing?.executionMs)}</td><td>{ms(row.timing?.deliveryMs)}</td><td><button onClick={()=>void detail(row)}>查看任务 {row.task_id.slice(-8)}</button></td></tr>)}</tbody></table></div>:<p>当前范围没有复查任务。</p>}
      {cursor&&<button onClick={()=>setCursor('')}>返回首页</button>}{data.page.next_cursor&&<button onClick={()=>setCursor(data.page.next_cursor!)}>下一页</button>}
      {selected&&<section aria-label="复查任务详情"><h4>任务 {selected.task_id}</h4><p>{application===rituals?(selected.shop_id?'渠道：小程序、微信小店':'渠道待确认'):'店铺：'+selected.shop_id} · 结论：{label(selected.outcome)} · {label(selected.binding_state)}</p>{application===rituals&&<p>进度：{stages[selected.state]??'待确认'} · 采集：{label(selected.collection?.state)} · 归档：{selected.file_archive?.state==='VERIFIED'?'已核实':selected.file_archive?.state==='PENDING'?'待核实':'待确认'}</p>}<p>计算耗时：{ms(selected.timing?.executionMs)} · 回传耗时：{ms(selected.timing?.deliveryMs)}</p></section>}
    </>}
  </section>;
}
