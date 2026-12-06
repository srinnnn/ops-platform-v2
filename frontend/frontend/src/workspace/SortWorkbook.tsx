import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, coreRequest } from '../api/core';
import { csrfValue } from '../api/http.js';
import { dailyBrands } from './dailyReport';
import originalRules from './sort-rules.html?raw';
import './sort-workbook.css';

const app = 'p3-anf-hco-new-product-sort';
const fields = {brand:'品牌',code:'商品编号',category:'辅助分类',listing_date:'上架日期',raw_category:'原始分类',title:'商品名称',image:'商品图片'};
type Field = keyof typeof fields;
type Mapping = {sheet_name:string} & Partial<Record<Field,number|null>>;
type SortResult = {
  brand_id:string; application_id:string; writes_performed:number; source:string; source_sha256:string;
  status:string; sheets?:string[]; sheet_name?:string; columns?:Mapping; headers?:{index:number;letter:string;label:string}[];
  available_dates?:string[]; default_date?:string; collection_task_id?:string; evidence_origin?:string;
  groups?:{category:string;before_order:string[];proposed_order:string[]|null}[];
  issues?:(string|{reason:string;category?:string;code?:string;codes?:string[]})[];
};
type HistoryItem = {task_id:string;status:string;summary:{listing_date:string;source_sha256:string}};
const messages:Record<string,string> = {RULE_NOT_PUBLISHED:'该分类的排序规则尚未发布',IMAGE_GRADE_UNCONFIRMED:'缺少已确认的商品图片分级',OPEN_PIONEER:'请先打开已登录的商家后台，再继续采集。',SELECT_STORE:'请切换到当前品牌的店铺，再继续采集。'};

const receiptLimit = 2 * 1024 * 1024;
const receiptError:Record<string,string> = {
  SORT_IMAGE_BINDING_MISMATCH:'分级回执与原表中的商品或图片不符，请选择本批回执。',
  SORT_IMAGE_RECEIPT_MISMATCH:'回执的图片摘要或分级版本不匹配。',
  SORT_IMAGE_RECEIPT_INVALID:'分级回执内容不完整，请重新导出。',
};

async function loadImageReviews(file:File, options:Record<string,unknown>, brand:string|undefined):Promise<unknown[]> {
  if (!/\.json$/i.test(file.name) || !file.size || file.size > receiptLimit) {
    throw Error('请选择 2 MiB 以内的图片分级回执 JSON 文件。');
  }
  let payload;
  try { payload = JSON.parse(await file.text()); }
  catch { throw Error('无法读取图片分级回执，请检查 JSON 文件。'); }
  let reviews = Array.isArray(payload) ? payload : payload?.image_reviews;
  if (Array.isArray(payload?.images)) {
    if (!brand || payload.source_sha256 !== options.source_sha256 || payload.listing_date !== options.listing_date) {
      throw Error('旧任务明细与当前原表或上架日期不符。');
    }
    reviews = payload.images.flatMap((image: unknown) => {
      if (!image || typeof image !== 'object') return [];
      const row = image as {
        brand:string; code:string; source_row:number; status:string; needs_review:boolean;
        image_id:string; image_sha256:string; candidates?:{image_id:string;sha256:string}[];
        receipt?:{image_sha256:string}; decision_source:string; grade?:string;
      };
      if (row.brand !== brand || row.status !== 'COMPLETE' || row.needs_review !== false ||
          !row.receipt || row.receipt.image_sha256 !== row.image_sha256 ||
          !Array.isArray(row.candidates) ||
          !row.candidates.some(candidate => candidate && candidate.image_id === row.image_id && candidate.sha256 === row.image_sha256)) return [];
      const record = {code:row.code, source_row:row.source_row, image_sha256:row.image_sha256, receipt:row.receipt};
      return [row.decision_source === 'MANUAL' ? {...record, confirmed_grade:row.grade} : record];
    });
  }
  if (!Array.isArray(reviews) || !reviews.length) {
    throw Error('图片分级回执中没有已导出的商品记录。');
  }
  return reviews;
}

export function SortWorkbook({brandId,canCollect,onDenied}:{brandId:string;canCollect:boolean;onDenied:(e:unknown)=>void}) {
  const [file,setFile]=useState<File|null>(null), [inspection,setInspection]=useState<SortResult|null>(null);
  const [reviewFile,setReviewFile]=useState<File|null>(null);
  const [day,setDay]=useState(''), [result,setResult]=useState<SortResult|null>(null);
  const [notice,setNotice]=useState(''), [problem,setProblem]=useState(''), [busy,setBusy]=useState(false);
  const [history,setHistory]=useState<HistoryItem[]>([]), [historyError,setHistoryError]=useState(''), [revision,refresh]=useState(0);
  const active=useRef<AbortController|null>(null), onDeniedRef=useRef(onDenied);
  onDeniedRef.current=onDenied;
  const root='/api/p3/v1/brands/'+encodeURIComponent(brandId)+'/anf-hco-sort-';
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    const c=new AbortController();
    coreRequest<{items:HistoryItem[]}>('/p3-sort-collections/'+brandId,{signal:c.signal}).then(page=>{
      if(!c.signal.aborted){setHistory(page.items);setHistoryError('');}
    }).catch(error=>{if(!c.signal.aborted){onDeniedRef.current(error);setHistoryError('历史任务未能读取。');}});
    return ()=>c.abort();
  },[brandId,revision]);
  function changed(){active.current?.abort();active.current=null;setBusy(false);setResult(null);setReviewFile(null);setNotice('');setProblem('');}
  function changeReview(file:File|null) {
    setReviewFile(file);
    setResult(current=>current?.status==='COLLECTION_REQUIRED'?current:null);
    setNotice('');
    setProblem('');
  }
  async function request(original:File, options:Record<string,unknown>, mode:'inspect'|'result'|'start', reviews?:File|null){
    active.current?.abort();
    const c=new AbortController();active.current=c;setBusy(true);setProblem('');setNotice('');
    try{
      const token=csrfValue();if(!token)throw new ApiError(403,'CSRF_FAILED');
      const payload = reviews ? {...options, image_reviews: await loadImageReviews(reviews, options, dailyBrands[brandId])} : options;
      if (c.signal.aborted) return;
      const encoded = JSON.stringify(payload);
      if (new TextEncoder().encode(encoded).length > receiptLimit) {
        throw Error('提交内容超过 2 MiB，请缩小图片分级回执。');
      }
      const body=new FormData();body.set('file',original);body.set('options',encoded);
      const response=await fetch(root+'source',{method:'POST',body,credentials:'same-origin',cache:'no-store',redirect:'error',signal:c.signal,headers:{'X-CSRF-Token':token}});
      if(response.status===401)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
      if([401,403].includes(response.status))throw new ApiError(response.status,response.status===401?'UNAUTHENTICATED':'PERMISSION_DENIED');
      if(!response.ok){
        const failure=await response.json().catch(()=>null);
        const message=receiptError[failure?.error?.code];
        if(message)throw Error(message);
        if(response.status===413)throw Error(reviews?'上传资料超过限制，请缩小原表或分级回执。':'原表太大，请选择 20 MiB 以内的 XLSX。');
        throw Error(response.status===404?'尚未找到这次采集记录。':'中台未能处理原表，请核对文件或稍后重试。');
      }
      const data:SortResult=await response.json();
      if(data.brand_id!==brandId||data.application_id!==app||data.writes_performed!==0||data.source!=='SUPPLIED_WORKBOOK'||
          !/^[a-f0-9]{64}$/.test(data.source_sha256)||options.source_sha256&&data.source_sha256!==options.source_sha256)
        throw Error('返回资料与当前品牌或原表不一致。');
      if(c.signal.aborted)return;
      if(mode==='inspect'){
        if(!['DATE_REQUIRED','MAPPING_REQUIRED'].includes(data.status)||!Array.isArray(data.sheets)||!Array.isArray(data.headers)||!Array.isArray(data.available_dates))throw Error('中台没有返回完整的工作表信息。');
        setInspection(data);setDay(data.default_date||data.available_dates[0]||'');setResult(null);
      }else{
        if(!['COLLECTION_REQUIRED','NEEDS_INPUT','PREVIEW_READY'].includes(data.status)||
           !data.collection_task_id||!/^[a-f0-9]{64}$/.test(data.collection_task_id)||
           data.status!=='COLLECTION_REQUIRED'&&(data.evidence_origin!=='CORE_EMPLOYEE_COLLECTION'||!Array.isArray(data.groups)))throw Error('中台未确认本次采集任务。');
        setResult(data);refresh(n=>n+1);
        if(data.status==='COLLECTION_REQUIRED'&&mode==='start')collect(data.collection_task_id);
      }
    }catch(e){if(!c.signal.aborted){onDeniedRef.current(e);setProblem(e instanceof Error?e.message:'原表处理失败。');}}
    finally{if(active.current===c){active.current=null;setBusy(false);}}
  }
  function collect(taskId:string){
    if(!canCollect)return;
    if(document.documentElement.dataset.opsP3SortCollector!=='1'){setNotice('请先启用新品排序采集插件，再继续这次采集。');return;}
    setNotice('正在采集店铺资料，回传后由中台生成排序预览。');
    window.dispatchEvent(new CustomEvent('ops-p3-sort-collect',{detail:{brand_id:brandId,task_id:taskId}}));
  }
  function run(action:'read'|'start'){
    if(file&&inspection?.columns&&day)void request(file,{source_sha256:inspection.source_sha256,columns:inspection.columns,listing_date:day,collection_action:action},action==='start'?'start':'result',reviewFile);
  }
  async function downloadCollector(){
    const token=csrfValue();
    if(!token){onDenied(new ApiError(403,'CSRF_FAILED'));setProblem('员工登录已过期，请重新登录。');return;}
    try{
      const r=await fetch(root+'collector.zip',{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'X-CSRF-Token':token}});
      if(r.status===401)window.dispatchEvent(new CustomEvent('portal-auth-expired'));
      if([401,403].includes(r.status))throw new ApiError(r.status,r.status===401?'UNAUTHENTICATED':'PERMISSION_DENIED');
      if(!r.ok||!r.headers.get('content-type')?.includes('application/zip'))throw Error('未能取得当前品牌的采集插件。');
      const url=URL.createObjectURL(await r.blob());
      const link=document.createElement('a');link.href=url;link.download='ANF-HCO-sort-collector.zip';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),30_000);
    }catch(e){onDenied(e);setProblem(e instanceof Error?e.message:'下载失败。');}
  }
  useEffect(()=>{
    function returned(e:Event){
      const d=(e as CustomEvent).detail;
      if(!result?.collection_task_id||d?.brand_id!==brandId||d?.task_id!==result.collection_task_id)return;
      if(d.state==='COLLECTED')run('read');
      else setNotice(messages[d.state]||'采集尚未完成，可从同一任务继续。');
    }
    window.addEventListener('ops-p3-sort-returned',returned);
    return()=>window.removeEventListener('ops-p3-sort-returned',returned);
  });
  function mapColumns(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!file||!inspection?.sheet_name)return;
    const f=new FormData(e.currentTarget);const columns:Mapping={sheet_name:inspection.sheet_name};
    for(const k of Object.keys(fields) as Field[]){const value=f.get(k);if(typeof value==='string'&&value!=='')columns[k]=Number(value);}
    void request(file,{source_sha256:inspection.source_sha256,columns},'inspect');
  }
  return <section className="daily-workspace sort-workbook" aria-label="新品排序">
    <h3>把本批新品排到前面</h3>
    <fieldset className="daily-inputs" disabled={busy}><legend>导入本批商品</legend>
      <label htmlFor="sort-file">上新清单（XLSX，最大 20 MiB）</label>
      <input id="sort-file" type="file" accept=".xlsx" onChange={e=>{
        const f=e.target.files?.[0]||null;changed();setFile(f);setInspection(null);setDay('');
        if(f){if(!/\.xlsx$/i.test(f.name)||!f.size||f.size>20*1024*1024){setProblem('请选择 20 MiB 以内的有效 XLSX 上新清单。');return;}void request(f,{},'inspect');}
      }}/>
      {file&&inspection&&<label>主工作表<select value={inspection.sheet_name||''} onChange={e=>{changed();void request(file,{source_sha256:inspection.source_sha256,sheet_name:e.target.value},'inspect');}}>
        <option value="" disabled>请选择工作表</option>{inspection.sheets?.map(s=><option key={s}>{s}</option>)}</select></label>}
      {inspection?.columns&&<label htmlFor="sort-date">上架日期<select id="sort-date" value={day} onChange={e=>{changed();setDay(e.target.value);}}>
        {!day&&<option value="">当前品牌没有可选日期</option>}{inspection.available_dates?.map(d=><option key={d}>{d}</option>)}</select></label>}
    </fieldset>
    {inspection?.status==='MAPPING_REQUIRED'&&!!inspection.headers?.length&&<form id="sort-mapping" onSubmit={mapColumns}>
      <h4>确认清单列映射</h4><div className="sort-map-fields">{(Object.keys(fields) as Field[]).map((k,i)=><label key={k}>{fields[k]}
        <select name={k} key={inspection.sheet_name} required={i<4} disabled={busy} defaultValue=""><option value="">{i<4?'请选择':'可不选'}</option>
          {inspection.headers?.map(h=><option key={h.index} value={h.index}>{h.letter} · {h.label}</option>)}</select></label>)}</div>
      <button type="submit" disabled={busy}>确认映射</button></form>}
    {day&&inspection&&<label>图片分级回执或旧任务明细（JSON）
      <input key={JSON.stringify([inspection.source_sha256,inspection.sheet_name,day])} type="file" accept=".json,application/json"
        disabled={busy} onChange={event=>changeReview(event.target.files?.[0]||null)}/>
    </label>}
    {day&&<div className="sort-actions">
      {canCollect&&<button className="daily-primary" disabled={busy} onClick={()=>run('start')}>{result?.status==='COLLECTION_REQUIRED'?'继续本次采集':'采集并预览'}</button>}
      <button disabled={busy} onClick={()=>run('read')}>读取已有结果</button></div>}
    {canCollect&&notice.includes('启用新品排序采集插件')&&<button onClick={()=>void downloadCollector()}>下载采集插件</button>}
    {busy&&<p role="status">中台正在读取原表…</p>}{notice&&<p role="status">{notice}</p>}{problem&&<p role="alert">{problem}</p>}
    <details><summary>查看排序规则</summary><div dangerouslySetInnerHTML={{__html:originalRules}}/></details>
    {result&&result.status!=='COLLECTION_REQUIRED'&&<section className="daily-result"><h4>本批排序方案</h4>
      {result.issues?.map((v,i)=><p key={i}>{typeof v==='string'?v:[v.category||v.code,messages[v.reason]||'资料需要核对',Array.isArray(v.codes)?v.codes.join('、'):''].filter(Boolean).join(' · ')}</p>)}
      {result.groups?.map(g=><details key={g.category}><summary>{g.category}</summary><p>原始顺序　{g.before_order.join(' → ')}</p>
        <p>建议顺序　{g.proposed_order?.join(' → ')??'等待资料核对'}</p></details>)}</section>}
    <section><h4>已保存的排序任务</h4>{historyError?<button onClick={()=>refresh(n=>n+1)}>{historyError} 重新读取</button>:history.length?
      <ul>{history.map(t=><li key={t.task_id}>{t.summary.listing_date}　{t.status==='COLLECTED'?'店铺资料已回传':'等待采集'}</li>)}</ul>:<p>暂无本人任务</p>}</section>
  </section>;
}
